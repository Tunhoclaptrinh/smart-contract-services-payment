// POST and GET /payment-orders through the real HTTP pipeline.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  consume,
  isEventEnvelope,
  MemoryBus,
  OutboxRelay,
  verifyChain,
} from "@sc/nest-common";
import {
  UnprocessableEntityException,
  ConflictException,
} from "@nestjs/common";
import {
  actor,
  DIGEST,
  FakeSource,
  payable,
  sandbox,
  serve,
  storage,
  stored,
} from "./helpers.mjs";
import orderModule from "../dist/payment-orders/payment-order.js";

const { isPayableDecision } = orderModule;
let box, service;
let answer = (id) => payable(id);
const source = new FakeSource((id, request) => answer(id, request));

before(async () => {
  box = await sandbox();
  service = await serve(source);
});
after(async () => {
  await service.close();
  await box.drop();
});

const orders = () => stored("payments");
const ordersFor = async (m) =>
  (await orders()).filter((o) => o.milestoneId === m);
const eventsFor = async (m) =>
  (await stored("outbox"))
    .map((r) => r.event)
    .filter((e) => e.data.milestoneId === m);

test("an order is built from the confirmed decision and stored with its owners", async () => {
  const res = await service.create("m-create", "key-create-0001");
  assert.equal(res.status, 201, JSON.stringify(res.body));
  const order = res.body.data;
  assert.equal(order.organizationId, "org-buyer");
  assert.equal(order.createdBy, "u-finance");
  assert.deepEqual(
    order.members.map((m) => m.userId),
    ["u-finance", "u-owner"],
  );
  assert.equal(order.contractId, "contract-1");
  assert.equal(order.amountVnd, "891900000");
  assert.equal(order.status, "APPROVED");
  assert.deepEqual(order.decision, {
    evaluationId: "eval-m-create",
    decision: "RELEASE",
    decisionSha256: DIGEST,
  });
  assert.ok(order.createdAt && order.updatedAt && order.version === 1);
  assert.equal(order.idempotency, undefined);

  const [row] = await ordersFor("m-create");
  assert.equal(typeof row.amountVnd, "string");
  assert.match(row.idempotency.keySha256, /^[a-f0-9]{64}$/);
  assert.ok(!JSON.stringify(row).includes("key-create-0001"));

  // The caller's token reaches the source, so execution and decision check the same actor.
  assert.equal(source.calls.at(-1).actor.id, "u-finance");
  assert.ok(source.calls.at(-1).token.split(".").length === 3);

  const audit = await stored("audit");
  assert.ok(
    audit.some(
      (e) => e.action === "PAYMENT_ORDER_CREATE" && e.recordId === order.id,
    ),
  );
  assert.equal(verifyChain(audit).ok, true);
});

test("PENALTY pays; HOLD, REJECT and unknown decisions never create an order", async () => {
  assert.deepEqual(
    ["RELEASE", "PENALTY", "HOLD", "REJECT", "release", undefined].map(
      isPayableDecision,
    ),
    [true, true, false, false, false, false],
  );
  answer = (id) => payable(id, { decision: { decision: "PENALTY" } });
  assert.equal(
    (await service.create("m-penalty", "key-penalty-001")).status,
    201,
  );
  for (const [i, decision] of ["HOLD", "REJECT", "SOMETHING"].entries()) {
    const milestone = `m-nopay-${i}`;
    // Even with an amount attached, a decision that does not pay creates nothing.
    answer = (id) =>
      payable(id, { decision: { decision, payableVnd: "1000" } });
    const res = await service.create(milestone, `key-nopay-000${i}`);
    assert.equal(res.status, 409);
    assert.equal(res.body.code, "DECISION_NOT_PAYABLE");
    assert.equal((await ordersFor(milestone)).length, 0);
    assert.equal((await eventsFor(milestone)).length, 0);
  }
  answer = (id) => payable(id);
  // The refusal freed the key: the same request succeeds once the decision pays.
  assert.equal(
    (await service.create("m-nopay-0", "key-nopay-0000")).status,
    201,
  );
});

test("amounts survive exactly, beyond what a floating-point number can hold", async () => {
  for (const [i, amount] of [
    "9007199254740993",
    "1",
    "999999999999999999999",
  ].entries()) {
    answer = (id) => payable(id, { decision: { payableVnd: amount } });
    const res = await service.create(`m-money-${i}`, `key-money-000${i}`);
    assert.equal(res.status, 201);
    assert.equal(res.body.data.amountVnd, amount);
    assert.equal((await ordersFor(`m-money-${i}`))[0].amountVnd, amount);
    const read = await service.call(`/payment-orders/${res.body.data.id}`);
    assert.equal(read.body.data.amountVnd, amount);
    assert.equal((await eventsFor(`m-money-${i}`))[0].data.amountVnd, amount);
  }
  answer = (id) => payable(id);
});

test("an amount that is not a canonical VND string is refused, never rounded or converted", async () => {
  const bad = [
    891900000,
    "891900000.5",
    "891.9",
    "0100",
    "-1",
    " 100 ",
    "1e9",
    "",
    null,
  ];
  for (const [i, amount] of bad.entries()) {
    answer = (id) => payable(id, { decision: { payableVnd: amount } });
    const res = await service.create(`m-bad-${i}`, `key-bad-money-${i}`);
    assert.equal(res.status, 502, `${JSON.stringify(amount)} → ${res.status}`);
    assert.equal(res.body.code, "UPSTREAM_ERROR");
    assert.equal((await ordersFor(`m-bad-${i}`)).length, 0);
  }
  answer = (id) => payable(id);
});

test("an incomplete or mismatched confirmation creates nothing", async () => {
  const cases = [
    (id) => payable("another-milestone"),
    (id) => payable(id, { contractId: "" }),
    (id) => payable(id, { organizationId: undefined }),
    (id) => payable(id, { members: [{ side: "BUYER" }] }),
    (id) => payable(id, { decision: { evaluationId: "" } }),
    (id) => payable(id, { decision: { decisionSha256: "abc" } }),
  ];
  for (const [i, make] of cases.entries()) {
    answer = make;
    const res = await service.create(`m-shape-${i}`, `key-shape-000${i}`);
    assert.equal(res.status, 502, `case ${i}`);
    assert.equal((await ordersFor(`m-shape-${i}`)).length, 0);
  }
  answer = (id) => payable(id);
});

test("the client cannot supply the amount or anything else", async () => {
  const res = await service.call("/payment-orders", {
    method: "POST",
    key: "key-extra-00001",
    body: { milestoneId: "m-extra", amountVnd: "1" },
  });
  assert.equal(res.status, 400);
  assert.equal(res.body.errors[0].field, "amountVnd");
  assert.equal(res.body.errors[0].code, "UNKNOWN_FIELD");
  const missing = await service.call("/payment-orders", {
    method: "POST",
    key: "key-extra-00002",
    body: {},
  });
  assert.equal(missing.status, 400);
  assert.equal((await ordersFor("m-extra")).length, 0);
});

test("only a role with payments:transfer may create or read, member or not", async () => {
  const before = source.calls.length;
  assert.equal(
    (await service.create("m-auth", "key-auth-000001", { as: null })).status,
    401,
  );
  assert.equal(
    (await service.call("/payment-orders", { as: null })).status,
    401,
  );
  for (const [role, id] of [
    ["CONTRACT_OWNER", "u-owner"], // a member of the contract
    ["SECONDARY_APPROVER", "u-second"],
    ["SYSTEM_ADMIN", "u-admin"],
    ["ADMIN_AUDITOR", "u-auditor"],
    ["SUPPLIER", "u-supplier"],
  ]) {
    const as = actor(role, "org-buyer", id);
    const res = await service.create("m-auth", `key-auth-${id}`, { as });
    assert.equal(res.status, 403, role);
    assert.equal(res.body.code, "PERMISSION_DENIED");
    assert.equal(
      (await service.call("/payment-orders", { as })).status,
      403,
      role,
    );
  }
  assert.equal(
    source.calls.length,
    before,
    "a refused caller never reaches execution",
  );
  assert.equal((await ordersFor("m-auth")).length, 0);
});

test("another organization can neither create, see nor probe an order", async () => {
  const mine = (await service.create("m-tenant", "key-tenant-00001")).body.data;
  const outsider = actor("FINANCE_APPROVER", "org-other", "u-other");
  for (const milestone of ["m-tenant", "m-tenant-new"]) {
    const res = await service.create(milestone, `key-other-${milestone}`, {
      as: outsider,
    });
    // Same answer whether or not an order exists, so existence is not revealed.
    assert.equal(res.status, 403);
    assert.equal(res.body.code, "PERMISSION_DENIED");
  }
  answer = (id) => payable(id, { decision: { decision: "HOLD" } });
  const held = await service.create("m-tenant-hold", "key-other-hold1", {
    as: outsider,
  });
  assert.equal(
    held.body.code,
    "PERMISSION_DENIED",
    "the decision is not revealed either",
  );
  answer = (id) => payable(id);

  const read = await service.call(`/payment-orders/${mine.id}`, {
    as: outsider,
  });
  assert.equal(read.status, 404);
  assert.equal(read.body.code, "RECORD_NOT_FOUND");
  const list = await service.call("/payment-orders", { as: outsider });
  assert.deepEqual(list.body.data.items, []);
  assert.equal(list.body.data.total, 0);
  assert.equal((await ordersFor("m-tenant-new")).length, 0);

  // A second finance approver of the buyer sees it.
  const colleague = actor("FINANCE_APPROVER", "org-buyer", "u-finance-2");
  assert.equal(
    (await service.call(`/payment-orders/${mine.id}`, { as: colleague }))
      .status,
    200,
  );
});

test("lists filter by milestone and status and page with a limit of at most 100", async () => {
  const res = await service.call(
    "/payment-orders?milestoneId=m-create&status=APPROVED&limit=1",
  );
  assert.equal(res.status, 200);
  assert.equal(res.body.data.total, 1);
  assert.equal(res.body.data.items[0].milestoneId, "m-create");
  assert.equal(res.body.data.items[0].idempotency, undefined);
  assert.equal(
    (await service.call("/payment-orders?status=SENT")).body.data.total,
    0,
  );
  for (const query of ["limit=101", "page=0", "status=PAID", "amountVnd=1"])
    assert.equal(
      (await service.call(`/payment-orders?${query}`)).status,
      400,
      query,
    );
  assert.equal((await service.call("/payment-orders/no-such-id")).status, 404);
});

test("the Idempotency-Key replays, refuses another body and is required", async () => {
  const first = await service.create("m-idem", "key-idem-000001");
  const calls = source.calls.length;
  const again = await service.create("m-idem", "key-idem-000001");
  assert.equal(again.status, 201);
  assert.equal(again.headers.get("idempotent-replayed"), "true");
  assert.deepEqual(again.body.data, first.body.data);
  assert.equal(
    source.calls.length,
    calls,
    "a replay does not touch execution again",
  );
  assert.equal((await ordersFor("m-idem")).length, 1);
  assert.equal((await eventsFor("m-idem")).length, 1);

  const reused = await service.create("m-idem-other", "key-idem-000001");
  assert.equal(reused.status, 422);
  assert.equal(reused.body.code, "IDEMPOTENCY_KEY_REUSED");
  assert.equal((await ordersFor("m-idem-other")).length, 0);

  const none = await service.create("m-idem-none", undefined);
  assert.equal(none.status, 400);
  assert.equal(none.body.code, "IDEMPOTENCY_KEY_REQUIRED");
  const short = await service.create("m-idem-none", "abc");
  assert.equal(short.body.code, "INVALID_IDEMPOTENCY_KEY");
});

test("another key for the same milestone is ORDER_EXISTS and does not touch execution", async () => {
  await service.create("m-once", "key-once-000001");
  const calls = source.calls.length;
  const second = await service.create("m-once", "key-once-000002");
  assert.equal(second.status, 409);
  assert.equal(second.body.code, "ORDER_EXISTS");
  assert.equal(source.calls.length, calls);
  const other = actor("FINANCE_APPROVER", "org-buyer", "u-finance-2");
  assert.equal(
    (await service.create("m-once", "key-once-000001", { as: other })).body
      .code,
    "ORDER_EXISTS",
  );
  assert.equal((await ordersFor("m-once")).length, 1);
});

for (const [name, keys] of [
  ["the same key", (i) => "key-race-same-01"],
  ["different keys", (i) => `key-race-diff-${i}`],
]) {
  test(`concurrent requests with ${name} create one order`, async () => {
    const milestone = `m-race-${name.replace(/ /g, "-")}`;
    answer = async (id) => {
      await new Promise((done) => setTimeout(done, 100));
      return payable(id);
    };
    const results = await Promise.all(
      Array.from({ length: 8 }, (_, i) => service.create(milestone, keys(i))),
    );
    answer = (id) => payable(id);
    const created = results.filter((r) => r.status === 201);
    assert.equal(new Set(created.map((r) => r.body.data.id)).size, 1);
    for (const r of results.filter((x) => x.status !== 201)) {
      assert.equal(r.status, 409);
      assert.ok(
        ["ORDER_EXISTS", "IDEMPOTENCY_IN_PROGRESS"].includes(r.body.code),
        r.body.code,
      );
    }
    assert.equal((await ordersFor(milestone)).length, 1);
    assert.equal((await eventsFor(milestone)).length, 1);
  });
}

test("a client that gave up can retry: in progress first, then the stored answer", async () => {
  let release;
  const gate = new Promise((done) => (release = done));
  answer = async (id) => {
    await gate;
    return payable(id);
  };
  const first = service.create("m-timeout", "key-timeout-0001");
  await new Promise((done) => setTimeout(done, 150));
  const during = await service.create("m-timeout", "key-timeout-0001");
  assert.equal(during.status, 409);
  assert.equal(during.body.code, "IDEMPOTENCY_IN_PROGRESS");
  release();
  const done = await first;
  answer = (id) => payable(id);
  const retry = await service.create("m-timeout", "key-timeout-0001");
  assert.equal(retry.headers.get("idempotent-replayed"), "true");
  assert.equal(retry.body.data.id, done.body.data.id);
  assert.equal((await ordersFor("m-timeout")).length, 1);
});

test("a failed confirmation frees the key, and upstream business codes pass unchanged", async () => {
  for (const [Problem, status, code] of [
    [UnprocessableEntityException, 422, "PENALTY_CAP_EXCEEDS_LEGAL_LIMIT"],
    [ConflictException, 409, "MILESTONE_NOT_LOCKABLE"],
  ]) {
    answer = () => {
      throw new Problem(code);
    };
    const res = await service.create(
      `m-up-${status}`,
      `key-upstream-${status}`,
    );
    assert.equal(res.status, status);
    assert.equal(res.body.code, code);
    assert.match(res.headers.get("content-type"), /application\/problem\+json/);
    assert.equal((await ordersFor(`m-up-${status}`)).length, 0);
    answer = (id) => payable(id);
    assert.equal(
      (await service.create(`m-up-${status}`, `key-upstream-${status}`)).status,
      201,
    );
  }
});

test("payment.order_created is an envelope v1 event with the request id", async () => {
  const res = await service.create("m-event", "key-event-000001", {
    headers: { "x-request-id": "req-event-1" },
  });
  const events = await eventsFor("m-event");
  assert.equal(events.length, 1);
  const [event] = events;
  assert.equal(isEventEnvelope(event), true);
  const schema = JSON.parse(
    readFileSync(
      new URL(
        "../../packages/contracts/schemas/event-envelope.v1.json",
        import.meta.url,
      ),
    ),
  );
  for (const key of schema.required) assert.ok(key in event, key);
  for (const key of Object.keys(event))
    assert.ok(key in schema.properties, key);
  assert.match(event.id, /^[0-9a-f-]{36}$/);
  assert.equal(event.type, "payment.order_created");
  assert.equal(event.version, 1);
  assert.equal(event.source, "payment");
  assert.equal(event.organizationId, "org-buyer");
  assert.equal(event.requestId, "req-event-1");
  assert.deepEqual(event.subject, {
    resource: "payments",
    id: res.body.data.id,
  });
  // The catalogue gives this type no recipients.
  assert.deepEqual(event.data, {
    orderId: res.body.data.id,
    milestoneId: "m-event",
    amountVnd: "891900000",
  });
});

test("the relay delivers each event and a consumer handles a repeat once", async () => {
  const repo = await storage();
  const bus = new MemoryBus();
  const handled = [];
  await consume(bus, repo, {
    queue: "audit.all",
    types: ["#"],
    handle: async (event) => handled.push(event),
  });
  const pending = (await stored("outbox")).map((r) => r.event);
  const relay = new OutboxRelay(repo, bus, "payment", {
    relayAudit: false,
    batch: 1000,
  });
  assert.equal(await relay.tick(), pending.length);
  assert.equal((await repo.list("outbox")).length, 0);
  assert.equal(handled.length, pending.length);
  await bus.publish(pending[0]);
  assert.equal(handled.length, pending.length);
  assert.ok(handled.every((e) => e.type === "payment.order_created"));
  await repo.onModuleDestroy();
});
