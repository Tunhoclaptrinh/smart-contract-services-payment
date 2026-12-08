import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import {
  Repository,
  hasRecipientIds,
  isEventEnvelope,
  verifyChain,
} from "@sc/nest-common";
import { stored } from "./helpers.mjs";
import { settlementHarness } from "./settlement-helpers.mjs";

const terminalEvents = async () =>
  (await stored("outbox"))
    .map((row) => row.event)
    .filter((event) =>
      ["payment.settled", "payment.failed"].includes(event.type),
    );

test("settlement recipients are frozen from the authenticated sender", async (t) => {
  const h = await settlementHarness(t);
  const order = await h.createOrder("settlement-recipient");
  const sent = await h.call(order.id);
  assert.equal(sent.status, 200, JSON.stringify(sent.body));
  assert.equal(sent.body.data.status, "SETTLED");
  const row = (await stored("bank-transfer-intents"))[0];
  assert.deepEqual(row.recipientIds, ["u-finance"]);
  assert.equal(sent.body.data.recipientIds, undefined);
  const [event] = await terminalEvents();
  assert.equal(isEventEnvelope(event), true);
  assert.equal(hasRecipientIds(event.data), true);
  assert.match(event.id, /^[0-9a-f-]{36}$/);
  assert.equal(event.version, 1);
  assert.equal(event.source, "payment");
  assert.equal(event.organizationId, "org-buyer");
  assert.deepEqual(event.subject, { resource: "payments", id: order.id });
  assert.deepEqual(event.data, {
    orderId: order.id,
    milestoneId: order.milestoneId,
    amountVnd: order.amountVnd,
    recipientIds: ["u-finance"],
  });
  assert.equal(
    (await stored("audit")).some(
      (entry) => entry.action === "PAYMENT_TRANSFER_RESULT",
    ),
    true,
  );
  assert.equal(verifyChain(await stored("audit")).ok, true);
  await Promise.all([
    h.call(order.id, "/reconcile"),
    h.call(order.id, "/reconcile"),
  ]);
  assert.deepEqual(
    (await terminalEvents()).map((item) => item.id),
    [event.id],
  );
});

test("failed event has catalogue payload and no replay duplicate", async (t) => {
  const h = await settlementHarness(t, { failureRate: 1 });
  const order = await h.createOrder("settlement-failed");
  const sent = await h.call(order.id);
  assert.equal(sent.status, 200, JSON.stringify(sent.body));
  assert.equal(sent.body.data.status, "FAILED");
  const [event] = await terminalEvents();
  assert.equal(event.type, "payment.failed");
  assert.deepEqual(event.data, {
    orderId: order.id,
    milestoneId: order.milestoneId,
    reason: "BANK_FAILED",
    recipientIds: ["u-finance"],
  });
  await h.call(order.id, "/reconcile");
  assert.deepEqual(
    (await terminalEvents()).map((item) => item.id),
    [event.id],
  );
});

test("PROCESSING emits no terminal event; concurrent settlement emits one", async (t) => {
  const h = await settlementHarness(t, { delayMs: 700, timeoutMs: 20 });
  const order = await h.createOrder("settlement-concurrent");
  assert.equal((await h.call(order.id)).status, 504);
  const processing = await h.call(order.id, "/reconcile");
  assert.equal(processing.status, 200, JSON.stringify(processing.body));
  assert.equal(processing.body.data.status, "PROCESSING");
  assert.equal((await terminalEvents()).length, 0);
  await new Promise((resolve) => setTimeout(resolve, 750));
  const [a, b] = await Promise.all([
    h.call(order.id, "/reconcile"),
    h.call(order.id, "/reconcile"),
  ]);
  assert.equal(a.status, 200);
  assert.equal(b.status, 200);
  assert.equal((await terminalEvents()).length, 1);
});

test("failed terminal transaction leaves no event and reconciliation commits it once", async (t) => {
  const h = await settlementHarness(t);
  const order = await h.createOrder("settlement-rollback");
  const repo = h.payment.app.get(Repository);
  const original = repo.transact.bind(repo);
  let fail = true;
  repo.transact = (resources, ...rest) => {
    if (
      fail &&
      resources.includes("bank-transfer-intents") &&
      resources.includes("outbox")
    ) {
      fail = false;
      throw new Error("TERMINAL_COMMIT_FAILED");
    }
    return original(resources, ...rest);
  };
  try {
    const first = await h.call(order.id);
    assert.equal(first.status, 500);
    assert.equal((await terminalEvents()).length, 0);
    const row = (await stored("bank-transfer-intents")).find(
      (item) => item.orderId === order.id,
    );
    assert.equal(row.status, "PENDING");
    assert.equal(
      (await stored("audit")).some(
        (item) => item.action === "PAYMENT_TRANSFER_RESULT",
      ),
      false,
    );
  } finally {
    repo.transact = original;
  }
  const reconciled = await h.call(order.id, "/reconcile");
  assert.equal(reconciled.status, 200, JSON.stringify(reconciled.body));
  assert.equal(reconciled.body.data.status, "SETTLED");
  assert.equal((await terminalEvents()).length, 1);
});

for (const [name, value, status, code] of [
  ["empty", [], 409, "NO_NOTIFICATION_RECIPIENTS"],
  ["missing", undefined, 503, "RECIPIENT_METADATA_MISSING"],
])
  test(`${name} recipient adapter fails before bank dispatch`, async (t) => {
    // Deterministic test-only adapter; production uses the authenticated JWT actor.
    const h = await settlementHarness(t, {
      recipients: { resolve: () => value },
    });
    const order = await h.createOrder(`settlement-${name}`);
    const response = await h.call(order.id);
    assert.equal(response.status, status);
    assert.equal(response.body.code, code);
    assert.equal((await stored("bank-transfer-intents")).length, 0);
    assert.equal((await terminalEvents()).length, 0);
    assert.equal(h.simulator.snapshot().transferAttempts, 0);
  });

test("legacy transfer actor is backfilled; truly missing metadata never emits", async (t) => {
  const h = await settlementHarness(t);
  const repo = h.payment.app.get(Repository);
  for (const [name, actorId] of [
    ["legacy-known", "u-finance"],
    ["legacy-missing", undefined],
  ]) {
    const order = await h.createOrder(name);
    const key = `payment:${order.id}`;
    const bankResponse = await fetch(`${h.url}/api/v1/transfers`, {
      method: "POST",
      headers: { "content-type": "application/json", "idempotency-key": key },
      body: JSON.stringify({ orderId: order.id, amountVnd: order.amountVnd }),
    });
    assert.equal(bankResponse.status, 200);
    const now = new Date().toISOString();
    await repo.transact(["bank-transfer-intents"], (tables) => {
      tables["bank-transfer-intents"].push({
        id: randomUUID(),
        version: 1,
        createdAt: now,
        updatedAt: now,
        organizationId: order.organizationId,
        orderId: order.id,
        transferId: null,
        idempotencyKey: key,
        amountVnd: order.amountVnd,
        status: "PROCESSING",
        attempts: actorId ? 1 : 0,
        reference: null,
        error: null,
        history: actorId
          ? [{ number: 1, actorId, at: now, outcome: "PROCESSING" }]
          : [],
      });
    });
    const response = await h.call(order.id, "/reconcile");
    if (actorId) {
      assert.equal(response.status, 200, JSON.stringify(response.body));
      const intent = (await stored("bank-transfer-intents")).find(
        (item) => item.orderId === order.id,
      );
      assert.deepEqual(intent.recipientIds, [actorId]);
      assert.equal(
        (await terminalEvents()).filter(
          (event) => event.data.orderId === order.id,
        ).length,
        1,
      );
    } else {
      assert.equal(response.status, 503);
      assert.equal(response.body.code, "RECIPIENT_METADATA_MISSING");
      assert.equal(
        (await terminalEvents()).filter(
          (event) => event.data.orderId === order.id,
        ).length,
        0,
      );
    }
  }
});
