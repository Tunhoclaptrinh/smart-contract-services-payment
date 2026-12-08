import "reflect-metadata";
import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { randomBytes, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, writeFile, symlink, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import ts from "typescript";
import {
  createBus,
  enqueue,
  newEvent,
  notifyData,
  OutboxRelay,
  Repository,
} from "@sc/nest-common";
import { actor } from "./helpers.mjs";
import { settlementHarness } from "./settlement-helpers.mjs";

const require = createRequire(import.meta.url);
const auditSource = fileURLToPath(
  new URL("../../../../btl-backend-audit/service/src/", import.meta.url),
);
const rabbitUrl = process.env.BUS_URL;
const dbUrl = process.env.DATABASE_URL;
const needsPg = { skip: dbUrl ? false : "DATABASE_URL is not set" };
const needsPgAndRabbit = {
  skip:
    dbUrl && rabbitUrl && existsSync(join(auditSource, "audit-service.ts"))
      ? false
      : "DATABASE_URL, BUS_URL or sibling Audit source is unavailable",
};

async function loadReadOnlyAudit(t) {
  const dir = await mkdtemp(join(tmpdir(), "payment-audit-recovery-"));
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
  "PostgreSQL rollback leaves both transfer intent and outbox untouched",
  needsPg,
  async (t) => {
    const schema = `pay_rb_${randomBytes(6).toString("hex")}`;
    const prevDriver = process.env.STORAGE_DRIVER;
    const prevSchema = process.env.PG_SCHEMA;
    process.env.STORAGE_DRIVER = "postgres";
    process.env.PG_SCHEMA = schema;
    const repo = new Repository();
    await repo.init();
    t.after(async () => {
      await repo.onModuleDestroy();
      process.env.STORAGE_DRIVER = prevDriver;
      process.env.PG_SCHEMA = prevSchema;
      const client = new pg.Client({ connectionString: dbUrl });
      await client.connect();
      await client.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      await client.end();
    });

    await assert.rejects(() =>
      repo.transact(["bank-transfer-intents", "outbox"], (tables) => {
        tables["bank-transfer-intents"].push({
          id: randomUUID(),
          version: 1,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
          organizationId: actor.organizationId,
          orderId: randomUUID(),
          status: "SETTLED",
        });
        enqueue(
          tables,
          newEvent({
            type: "payment.settled",
            source: "payment",
            subject: { resource: "payments", id: randomUUID() },
            organizationId: actor.organizationId,
            actor,
            data: notifyData(["u-finance"], {
              orderId: randomUUID(),
              milestoneId: "m-rb",
              amountVnd: "1000",
            }),
          }),
        );
        throw new Error("SIMULATED_DB_FAILURE");
      }),
    );

    assert.deepEqual(await repo.list("bank-transfer-intents"), []);
    assert.deepEqual(await repo.list("outbox"), []);
  },
);

test(
  "RabbitMQ disconnect, OutboxRelay restart, and notification deduplication across real Audit consumer",
  needsPgAndRabbit,
  async (t) => {
    const AuditService = await loadReadOnlyAudit(t);
    const h = await settlementHarness(t);
    const paymentSchema = process.env.PG_SCHEMA;
    const auditSchema = `audit_rec_${randomBytes(6).toString("hex")}`;
    process.env.PG_SCHEMA = auditSchema;
    const auditRepo = new Repository();
    await auditRepo.init();
    process.env.PG_SCHEMA = paymentSchema;

    const auditBus = createBus(rabbitUrl);
    const audit = new AuditService(auditRepo);
    await audit.start(auditBus, async () => []);
    t.after(async () => {
      await audit.onApplicationShutdown();
      await auditRepo.onModuleDestroy();
      const client = new pg.Client({ connectionString: dbUrl });
      await client.connect();
      await client.query(`DROP SCHEMA IF EXISTS "${auditSchema}" CASCADE`);
      await client.end();
    });

    const order = await h.createOrder("rabbit-disconnect-recovery");
    const sent = await h.call(order.id);
    assert.equal(sent.status, 200);
    assert.equal(sent.body.data.status, "SETTLED");

    const paymentRepo = h.payment.app.get(Repository);
    const settledEvent = (await paymentRepo.list("outbox")).find(
      (item) => item.event.type === "payment.settled",
    );
    assert.ok(settledEvent);

    // Simulate RabbitMQ connection loss while OutboxRelay runs
    const disconnectedBus = {
      async publish() {
        throw new Error("RABBITMQ_CONNECTION_LOST");
      },
      async close() {},
    };
    const relayBeforeCrash = new OutboxRelay(
      paymentRepo,
      disconnectedBus,
      "payment",
      {
        relayAudit: false,
      },
    );
    const sentWhileDown = await relayBeforeCrash.tick();
    assert.equal(sentWhileDown, 0);
    const stillQueued = (await paymentRepo.list("outbox")).find(
      (item) => item.id === settledEvent.id,
    );
    assert.ok(stillQueued);

    // Simulate OutboxRelay restart with live RabbitMQ bus
    const liveBus = createBus(rabbitUrl);
    t.after(() => liveBus.close());
    const relayAfterRestart = new OutboxRelay(paymentRepo, liveBus, "payment", {
      relayAudit: false,
    });
    const publishedCount = await relayAfterRestart.tick();
    assert.ok(publishedCount >= 1);
    assert.equal(
      (await paymentRepo.list("outbox")).some(
        (item) => item.id === settledEvent.id,
      ),
      false,
    );

    await waitFor(
      async () =>
        (await auditRepo.list("notifications")).some(
          (n) => n.id === `${settledEvent.event.id}:u-finance`,
        ),
      "Audit notification from recovered OutboxRelay",
    );

    // Replay the same terminal event UUID over RabbitMQ -> Audit deduplicates
    await liveBus.publish(settledEvent.event);
    await new Promise((r) => setTimeout(r, 150));

    const notifications = (await auditRepo.list("notifications")).filter(
      (n) => n.id === `${settledEvent.event.id}:u-finance`,
    );
    assert.equal(notifications.length, 1);
    assert.equal(notifications[0].id, `${settledEvent.event.id}:u-finance`);
  },
);
