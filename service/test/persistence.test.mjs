// What must hold in the database and across restarts. PostgreSQL cases need DATABASE_URL.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  actor,
  databaseUrl,
  FakeSource,
  payable,
  sandbox,
  serve,
  storage,
  stored,
} from "./helpers.mjs";
import sourceModule from "../dist/payment-orders/payable-milestone-source.js";
import storageModule from "../dist/storage.js";

const needsDb = { skip: databaseUrl ? false : "DATABASE_URL is not set" };

test("without an agreed source the service refuses to create and stores nothing", async () => {
  const box = await sandbox();
  const service = await serve(
    new sourceModule.UnavailablePayableMilestoneSource(),
  );
  try {
    for (let i = 0; i < 2; i++) {
      const res = await service.create("m-none", "key-none-000001");
      assert.equal(res.status, 503);
      assert.equal(res.body.code, "UPSTREAM_UNAVAILABLE");
    }
    assert.deepEqual(await stored("payments"), []);
    assert.deepEqual(await stored("outbox"), []);
  } finally {
    await service.close();
    await box.drop();
  }
});

test("only file (development) and PostgreSQL storage are accepted", async () => {
  await storageModule.ensurePaymentStorage({ STORAGE_DRIVER: "file" });
  await assert.rejects(
    storageModule.ensurePaymentStorage({ STORAGE_DRIVER: "mongo" }),
    /requires STORAGE_DRIVER=postgres/,
  );
});

test("a restart keeps the order, the stored answer and the one-per-milestone rule", async () => {
  const box = await sandbox();
  let service = await serve(new FakeSource());
  try {
    const first = await service.create("m-restart", "key-restart-0001");
    assert.equal(first.status, 201);
    await service.close();
    const source = new FakeSource();
    service = await serve(source);
    const replay = await service.create("m-restart", "key-restart-0001");
    assert.equal(replay.headers.get("idempotent-replayed"), "true");
    assert.deepEqual(replay.body.data, first.body.data);
    assert.equal(
      (await service.create("m-other", "key-restart-0001")).status,
      422,
    );
    const second = await service.create("m-restart", "key-restart-0002");
    assert.equal(second.body.code, "ORDER_EXISTS");
    assert.equal(source.calls.length, 0);
    const found = await service.call("/payment-orders?milestoneId=m-restart");
    assert.equal(found.body.data.items[0].id, first.body.data.id);
  } finally {
    await service.close();
    await box.drop();
  }
});

test("after a crash mid-request the state is readable and a new key is safe", async () => {
  const box = await sandbox();
  const child = spawn(
    process.execPath,
    [fileURLToPath(new URL("./fixtures/hanging-service.mjs", import.meta.url))],
    { env: process.env, stdio: ["ignore", "pipe", "inherit"] },
  );
  let service;
  try {
    let output = "";
    const waitFor = (pattern) =>
      new Promise((done, fail) => {
        const check = () => {
          const match = pattern.exec(output);
          if (match) done(match);
        };
        child.stdout.on("data", (chunk) => {
          output += chunk;
          check();
        });
        child.once("exit", () => fail(new Error(`child exited:\n${output}`)));
        check();
      });
    const [, base] = await waitFor(/LISTENING (\S+)/);
    const { signActorToken } = await import("@sc/nest-common");
    const pending = fetch(`${base}/api/v1/payment-orders`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${signActorToken(actor())}`,
        "content-type": "application/json",
        "idempotency-key": "key-crash-00001",
      },
      body: JSON.stringify({ milestoneId: "m-crash" }),
    }).catch(() => "connection lost");
    await waitFor(/CONFIRMING/);
    const exited = new Promise((done) => child.once("exit", done));
    child.kill("SIGKILL");
    await exited;
    assert.equal(await pending, "connection lost");

    service = await serve(new FakeSource((id) => payable(id)));
    const found = await service.call("/payment-orders?milestoneId=m-crash");
    assert.equal(
      found.body.data.total,
      0,
      "the outcome is known: nothing was created",
    );
    // Known limit of the chassis: the interrupted key stays reserved until it expires (24 h).
    const sameKey = await service.create("m-crash", "key-crash-00001");
    assert.equal(sameKey.status, 409);
    assert.equal(sameKey.body.code, "IDEMPOTENCY_IN_PROGRESS");
    assert.equal(
      (await service.create("m-crash", "key-crash-00002")).status,
      201,
    );
    assert.equal(
      (await service.call("/payment-orders?milestoneId=m-crash")).body.data
        .total,
      1,
    );
  } finally {
    child.kill("SIGKILL");
    await service?.close();
    await box.drop();
  }
});

test(
  "PostgreSQL itself refuses a second order for a milestone",
  needsDb,
  async () => {
    const box = await sandbox();
    const service = await serve(new FakeSource());
    const repo = await storage();
    try {
      await service.create("m-unique", "key-unique-00001");
      const [order] = await repo.list("payments");
      // A write that skips the service's own check.
      await assert.rejects(
        repo.mutate("payments", (items) => {
          items.push({ ...order, id: "second-order" });
        }),
        (e) => e.getStatus() === 409 && e.message === "DUPLICATE_RECORD",
      );
      assert.equal((await repo.list("payments")).length, 1);
      // Other collections may carry the same milestone id.
      await repo.mutate("saga-log", (items) => {
        items.push(
          { id: "s1", version: 1, milestoneId: "m-unique" },
          { id: "s2", version: 1, milestoneId: "m-unique" },
        );
      });
    } finally {
      await service.close();
      await repo.onModuleDestroy();
      await box.drop();
    }
  },
);

test(
  "two instances on one database create one order per milestone",
  needsDb,
  async () => {
    const box = await sandbox();
    const slow = () =>
      new FakeSource(async (id) => {
        await new Promise((done) => setTimeout(done, 100));
        return payable(id);
      });
    const a = await serve(slow());
    const b = await serve(slow());
    const repo = await storage();
    try {
      for (let round = 0; round < 5; round++) {
        const milestone = `m-two-${round}`;
        const results = await Promise.all([
          a.create(milestone, `key-two-a-${round}00`),
          b.create(milestone, `key-two-b-${round}00`),
        ]);
        assert.deepEqual(results.map((r) => r.status).sort(), [201, 409]);
        assert.equal(
          results.find((r) => r.status === 409).body.code,
          "ORDER_EXISTS",
        );
      }
      assert.equal((await repo.list("payments")).length, 5);
      assert.equal((await repo.list("outbox")).length, 5);
    } finally {
      await a.close();
      await b.close();
      await repo.onModuleDestroy();
      await box.drop();
    }
  },
);
