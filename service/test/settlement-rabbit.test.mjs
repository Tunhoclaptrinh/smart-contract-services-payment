import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, writeFile, symlink, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import ts from "typescript";
import { createBus, OutboxRelay, Repository } from "@sc/nest-common";
import { actor } from "./helpers.mjs";
import { settlementHarness } from "./settlement-helpers.mjs";

const require = createRequire(import.meta.url);
const auditSource = fileURLToPath(
  new URL("../../../../btl-backend-audit/service/src/", import.meta.url),
);
const rabbitUrl = process.env.BUS_URL;
const available = Boolean(
  process.env.DATABASE_URL &&
  rabbitUrl &&
  existsSync(join(auditSource, "audit-service.ts")),
);

async function loadReadOnlyAudit(t) {
  const dir = await mkdtemp(join(tmpdir(), "payment-audit-source-"));
  const serviceModules = fileURLToPath(
    new URL("../node_modules/", import.meta.url),
  );
  await symlink(serviceModules, join(dir, "node_modules"), "dir");
  for (const name of ["audit-service", "broker-queues"]) {
    const source = await readFile(join(auditSource, `${name}.ts`), "utf8");
    const js = ts.transpileModule(source, {
      compilerOptions: {
        module: ts.ModuleKind.CommonJS,
        target: ts.ScriptTarget.ES2022,
        experimentalDecorators: true,
        emitDecoratorMetadata: true,
        esModuleInterop: true,
      },
    }).outputText;
    await writeFile(join(dir, `${name}.js`), js);
  }
  t.after(() => rm(dir, { recursive: true, force: true }));
  return require(join(dir, "audit-service.js")).AuditService;
}

async function waitFor(check, label) {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

test(
  "RabbitMQ carries Payment events to real Audit notification consumer with UUID dedup",
  {
    skip: available
      ? false
      : "DATABASE_URL, BUS_URL or sibling Audit source is unavailable",
  },
  async (t) => {
    const AuditService = await loadReadOnlyAudit(t);
    const success = await settlementHarness(t);
    const failure = await settlementHarness(t, { failureRate: 1 });
    const paymentSchema = process.env.PG_SCHEMA;
    const auditSchema = `audit_notify_${randomBytes(6).toString("hex")}`;
    process.env.PG_SCHEMA = auditSchema;
    const auditRepo = new Repository();
    await auditRepo.init();
    process.env.PG_SCHEMA = paymentSchema;
    const auditBus = createBus(rabbitUrl);
    const publisher = createBus(rabbitUrl);
    const audit = new AuditService(auditRepo);
    await audit.start(auditBus, async () => []);
    t.after(async () => {
      await audit.onApplicationShutdown();
      await publisher.close();
      await auditRepo.onModuleDestroy();
      const client = new pg.Client({
        connectionString: process.env.DATABASE_URL,
      });
      await client.connect();
      await client.query(`DROP SCHEMA IF EXISTS "${auditSchema}" CASCADE`);
      await client.end();
    });

    const cases = [
      [success, "rabbit-settled", "payment.settled"],
      [failure, "rabbit-failed", "payment.failed"],
    ];
    const eventIds = [];
    for (const [h, name, type] of cases) {
      const order = await h.createOrder(name);
      const sent = await h.call(order.id);
      assert.equal(sent.status, 200, JSON.stringify(sent.body));
      const repo = h.payment.app.get(Repository);
      const [event] = (await repo.list("outbox"))
        .map((row) => row.event)
        .filter((e) => e.type === type);
      assert.ok(event);
      assert.deepEqual(event.data.recipientIds, ["u-finance"]);
      eventIds.push(event);
      const relay = new OutboxRelay(repo, publisher, "payment", {
        relayAudit: false,
      });
      assert.ok((await relay.tick()) > 0);
      await waitFor(
        async () =>
          (await auditRepo.list("notifications")).some(
            (row) => row.id === `${event.id}:u-finance`,
          ),
        type,
      );
      // A fresh relay sees no pending business event; terminal reconciliation creates none.
      const restartedRelay = new OutboxRelay(repo, publisher, "payment", {
        relayAudit: false,
      });
      assert.equal(await restartedRelay.tick(), 0);
      await h.restart();
      assert.equal((await h.call(order.id, "/reconcile")).status, 200);
      assert.equal(
        (await h.payment.app.get(Repository).list("outbox")).filter(
          (row) => row.event.type === type,
        ).length,
        0,
      );
    }

    const A = actor("FINANCE_APPROVER", "org-buyer", "u-finance");
    const B = actor("FINANCE_APPROVER", "org-buyer", "u-owner");
    assert.deepEqual(
      (await audit.listNotifications(A, {})).items
        .map((item) => item.type)
        .sort(),
      ["payment.failed", "payment.settled"],
    );
    assert.equal((await audit.listNotifications(B, {})).total, 0);
    assert.equal((await auditRepo.list("notifications")).length, 2);

    // Replay the exact envelope UUID after restarting the consumer. Its persisted processed-message
    // key and notification ID prevent a second notification for either event.
    await audit.onApplicationShutdown();
    const restartedBus = createBus(rabbitUrl);
    const restartedAudit = new AuditService(auditRepo);
    await restartedAudit.start(restartedBus, async () => []);
    t.after(() => restartedAudit.onApplicationShutdown());
    for (const event of eventIds) await publisher.publish(event);
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.equal((await restartedAudit.listNotifications(A, {})).total, 2);
    assert.equal((await restartedAudit.listNotifications(B, {})).total, 0);
    assert.equal((await auditRepo.list("notifications")).length, 2);
    assert.equal(
      (await auditRepo.list("processed-messages")).filter((row) =>
        eventIds.some((event) => `audit.all:${event.id}` === row.id),
      ).length,
      2,
    );
  },
);
