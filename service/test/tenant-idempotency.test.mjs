// Idempotency-Key and tenant isolation: a stored answer reaches only a caller who may read it now.
import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { IdempotencyStore } from "@sc/nest-common";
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

const inA = actor("FINANCE_APPROVER", "org-a", "u-moving");
// The same person with a token issued after moving to another organization.
const inB = actor("FINANCE_APPROVER", "org-b", "u-moving");
const AMOUNT = "777000111";

/** Milestones named `b-…` belong to org-b, all others to org-a, whoever asks. */
const owned = () =>
  new FakeSource((id) =>
    payable(id, {
      organizationId: id.startsWith("b-") ? "org-b" : "org-a",
      contractId: `contract-of-${id}`,
      decision: { payableVnd: AMOUNT },
    }),
  );

let box, service, source;
beforeEach(async () => {
  box = await sandbox();
  source = owned();
  service = await serve(source);
});
afterEach(async () => {
  await service.close();
  await box.drop();
});
const restart = async (change) => {
  await service.close();
  if (change) {
    const repo = await storage();
    await change(repo);
    await repo.onModuleDestroy();
  }
  source = owned();
  service = await serve(source);
};
const snapshot = async () => ({
  payments: await stored("payments"),
  outbox: await stored("outbox"),
});

/** The refusal carries nothing of the order, in the body or as a replay. */
function assertNothingLeaked(res, order) {
  assert.equal(res.headers.get("idempotent-replayed"), null);
  assert.equal(res.body.data, undefined);
  // `instance` only echoes the URL the caller asked for.
  const text = JSON.stringify({ ...res.body, instance: undefined });
  for (const secret of [order.id, order.contractId, order.amountVnd, "org-a"])
    assert.ok(!text.includes(secret), `leaked ${secret}: ${text}`);
}

test("the same organization replays; another body is IDEMPOTENCY_KEY_REUSED", async () => {
  const first = await service.create("a-1", "key-tenant-0001", { as: inA });
  assert.equal(first.status, 201);
  const before = await snapshot();
  const replay = await service.create("a-1", "key-tenant-0001", { as: inA });
  assert.equal(replay.status, 201);
  assert.equal(replay.headers.get("idempotent-replayed"), "true");
  assert.deepEqual(replay.body.data, first.body.data);
  const reused = await service.create("a-2", "key-tenant-0001", { as: inA });
  assert.equal(reused.status, 422);
  assert.equal(reused.body.code, "IDEMPOTENCY_KEY_REUSED");
  assert.deepEqual(await snapshot(), before);
});

test("after moving to another organization the old key gives nothing away", async () => {
  const order = (await service.create("a-1", "key-moved-0001", { as: inA }))
    .body.data;
  const before = await snapshot();
  for (let i = 0; i < 2; i++) {
    const res = await service.create("a-1", "key-moved-0001", { as: inB });
    assert.equal(res.status, 403, JSON.stringify(res.body));
    assert.equal(res.body.code, "PERMISSION_DENIED");
    assertNothingLeaked(res, order);
  }
  // The same answer as for a milestone of that organization that has no order.
  const none = await service.create("a-none", "key-moved-0002", { as: inB });
  assert.equal(none.status, 403);
  assert.equal(none.body.code, "PERMISSION_DENIED");
  const read = await service.call(`/payment-orders/${order.id}`, { as: inB });
  assert.equal(read.status, 404);
  assert.deepEqual(await snapshot(), before);

  // Back in organization A, with the permission, the order and the replay are still there.
  assert.equal(
    (await service.call(`/payment-orders/${order.id}`, { as: inA })).status,
    200,
  );
  const again = await service.create("a-1", "key-moved-0001", { as: inA });
  assert.equal(again.headers.get("idempotent-replayed"), "true");
  assert.deepEqual(again.body.data, order);
});

test("each organization has its own keys", async () => {
  const a = await service.create("a-1", "key-shared-0001", { as: inA });
  const b = await service.create("b-1", "key-shared-0001", { as: inB });
  assert.equal(b.status, 201, JSON.stringify(b.body));
  assert.equal(b.headers.get("idempotent-replayed"), null);
  assert.equal(b.body.data.organizationId, "org-b");
  for (const [as, own] of [
    [inA, a],
    [inB, b],
  ]) {
    const replay = await service.create(
      own.body.data.milestoneId,
      "key-shared-0001",
      { as },
    );
    assert.equal(replay.headers.get("idempotent-replayed"), "true");
    assert.deepEqual(replay.body.data, own.body.data);
  }
  assert.equal((await stored("payments")).length, 2);
  assert.equal((await stored("outbox")).length, 2);
});

test("a caller who lost the permission cannot replay", async () => {
  const order = (await service.create("a-1", "key-role-00001", { as: inA }))
    .body.data;
  const before = await snapshot();
  for (const role of ["CONTRACT_OWNER", "SUPPLIER", "SYSTEM_ADMIN"]) {
    const res = await service.create("a-1", "key-role-00001", {
      as: actor(role, "org-a", "u-moving"),
    });
    assert.equal(res.status, 403, role);
    assert.equal(res.body.code, "PERMISSION_DENIED");
    assertNothingLeaked(res, order);
  }
  assert.deepEqual(await snapshot(), before);
});

test("a record the caller may no longer read is not replayed", async () => {
  const order = (await service.create("a-1", "key-gone-00001", { as: inA }))
    .body.data;
  // The record now belongs elsewhere; the token and the stored answer are unchanged.
  await restart((repo) =>
    repo.mutate("payments", (rows) => {
      rows[0].organizationId = "org-c";
    }),
  );
  const before = await snapshot();
  const read = await service.call(`/payment-orders/${order.id}`, { as: inA });
  const replay = await service.create("a-1", "key-gone-00001", { as: inA });
  for (const res of [read, replay]) {
    assert.equal(res.status, 404, JSON.stringify(res.body));
    assert.equal(res.body.code, "RECORD_NOT_FOUND");
    assertNothingLeaked(res, order);
  }
  // The refused replay wrote no order and no event.
  assert.deepEqual(await snapshot(), before);
  assert.equal((await stored("payments")).length, 1);
  assert.equal(source.calls.length, 0);
});

test("isolation and replay survive a restart", async () => {
  const order = (await service.create("a-1", "key-boot-00001", { as: inA }))
    .body.data;
  await restart();
  const other = await service.create("a-1", "key-boot-00001", { as: inB });
  assert.equal(other.status, 403);
  assertNothingLeaked(other, order);
  const replay = await service.create("a-1", "key-boot-00001", { as: inA });
  assert.equal(replay.headers.get("idempotent-replayed"), "true");
  assert.deepEqual(replay.body.data, order);
  assert.equal((await stored("payments")).length, 1);
  assert.equal((await stored("outbox")).length, 1);
});

test("a key stored without the organization is never replayed and never duplicates", async () => {
  const order = (await service.create("a-1", "key-seed-00001", { as: inA }))
    .body.data;
  // An answer stored under the earlier scope (user and route only).
  await restart((repo) =>
    new IdempotencyStore(repo).run(
      "u-moving POST /api/v1/payment-orders",
      "key-old-000001",
      { milestoneId: "a-1" },
      async () => ({ value: order, statusCode: 201 }),
    ),
  );
  const other = await service.create("a-1", "key-old-000001", { as: inB });
  assert.equal(other.status, 403, JSON.stringify(other.body));
  assertNothingLeaked(other, order);
  const same = await service.create("a-1", "key-old-000001", { as: inA });
  assert.equal(same.status, 409);
  assert.equal(same.body.code, "ORDER_EXISTS");
  assert.equal((await stored("payments")).length, 1);
  // Nothing stored earlier was deleted.
  assert.ok((await stored("idempotency-keys")).length >= 2);
});

test(
  "two instances: one order per milestone, and no answer crosses organizations",
  { skip: databaseUrl ? false : "DATABASE_URL is not set" },
  async () => {
    const second = await serve(owned());
    try {
      for (let round = 0; round < 5; round++) {
        const key = `key-pair-000${round}`;
        const [x, y, z] = await Promise.all([
          service.create(`a-r${round}`, key, { as: inA }),
          second.create(`a-r${round}`, key, { as: inA }),
          second.create(`a-r${round}`, key, { as: inB }),
        ]);
        assert.equal([x, y].filter((r) => r.status === 201).length >= 1, true);
        for (const r of [x, y].filter((r) => r.status !== 201))
          assert.ok(
            ["IDEMPOTENCY_IN_PROGRESS", "ORDER_EXISTS"].includes(r.body.code),
          );
        assert.equal(z.status, 403);
        const order = [x, y].find((r) => r.status === 201).body.data;
        assertNothingLeaked(z, order);
        // Either instance replays to A and refuses B.
        const replay = await second.create(`a-r${round}`, key, { as: inA });
        assert.deepEqual(replay.body.data, order);
        assert.equal(
          (await service.create(`a-r${round}`, key, { as: inB })).status,
          403,
        );
      }
      assert.equal((await stored("payments")).length, 5);
      assert.equal((await stored("outbox")).length, 5);
    } finally {
      await second.close();
    }
  },
);
