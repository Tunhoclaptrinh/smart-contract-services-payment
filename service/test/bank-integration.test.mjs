import { test } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { ServiceClient, verifyChain, Repository } from "@sc/nest-common";
import { actor, FakeSource, sandbox, serve, stored } from "./helpers.mjs";
import bankModule from "../dist/bank-simulator/bank-client.js";
import simulatorModule from "../dist/bank-simulator/bank-simulator.js";

const { BankClient } = bankModule;
const { createBankSimulator } = simulatorModule;

async function harness(
  t,
  { failureRate = 0, delayMs = 0, timeoutMs = 500, bankUrl } = {},
) {
  const box = await sandbox();
  const simulator = createBankSimulator({
    port: 0,
    delayMs,
    failureRate,
    seed: "bank-integration",
  });
  simulator.server.listen(0, "127.0.0.1");
  await once(simulator.server, "listening");
  const url = `http://127.0.0.1:${simulator.server.address().port}`;
  const bank = new BankClient(
    new ServiceClient("bank-integration", bankUrl ?? url, {
      timeoutMs,
      retries: 0,
      breaker: { failures: 5, windowMs: 1000, openMs: 100 },
      maxConcurrent: 5,
    }),
  );
  const source = new FakeSource();
  let payment = await serve(source, bank);
  t.after(async () => {
    await payment.close();
    simulator.server.closeAllConnections();
    await new Promise((done) => simulator.server.close(done));
    await box.drop();
  });
  const call = (id, path = "", method = "GET", as = actor()) =>
    payment.call(`/payment-orders/${id}/bank-transfers${path}`, { method, as });
  const createOrder = async (name, confirmed = true) => {
    const response = await payment.create(name, `key-${name}-000001`);
    assert.equal(response.status, 201, JSON.stringify(response.body));
    const order = response.body.data;
    if (confirmed) {
      const repo = payment.app.get(Repository);
      await repo.transact(["payment-reservation-intents"], (tables) => {
        tables["payment-reservation-intents"].push({
          id: randomUUID(),
          version: 1,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
          orderId: order.id,
          milestoneId: name,
          organizationId: order.organizationId,
          state: "CONFIRMED",
        });
      });
    }
    return order;
  };
  return {
    bank,
    simulator,
    call,
    createOrder,
    async restart() {
      await payment.close();
      payment = await serve(source, bank);
    },
  };
}

test("explicit dispatch settles once with durable audit and outbox", async (t) => {
  const h = await harness(t);
  const order = await h.createOrder("bank-settled");
  assert.equal((await stored("bank-transfer-intents")).length, 0);
  const sent = await h.call(order.id, "", "POST");
  assert.equal(sent.status, 200, JSON.stringify(sent.body));
  assert.equal(sent.body.data.status, "SETTLED");
  assert.equal(sent.body.data.amountVnd, order.amountVnd);
  const row = (await stored("bank-transfer-intents"))[0];
  assert.equal(row.idempotencyKey, `payment:${order.id}`);
  assert.equal(row.attempts, 1);
  assert.equal(row.transferId, sent.body.data.transferId);
  assert.equal(sent.body.data.idempotencyKey, undefined);
  assert.equal((await h.call(order.id)).body.data.status, "SETTLED");
  assert.equal(
    (await h.call(order.id, "/history")).body.data.attempts.length,
    1,
  );
  const duplicate = await h.call(order.id, "", "POST");
  assert.equal(duplicate.status, 409);
  assert.equal(duplicate.body.code, "TRANSFER_EXISTS");
  assert.equal(h.simulator.snapshot().uniqueTransfers, 1);
  const events = (await stored("outbox"))
    .map((item) => item.event)
    .filter((event) => event.type === "payment.settled");
  assert.equal(events.length, 1);
  assert.equal(events[0].data.orderId, order.id);
  assert.deepEqual(events[0].data.recipientIds, ["u-finance"]);
  assert.deepEqual(row.recipientIds, ["u-finance"]);
  const audit = await stored("audit");
  assert.equal(verifyChain(audit).ok, true);
  const changes = audit.flatMap((entry) => entry.changes ?? []);
  assert.ok(
    changes.some((change) => change.fields.orderId?.after === order.id),
  );
  assert.ok(
    changes.some(
      (change) => change.fields.amountVnd?.after === order.amountVnd,
    ),
  );
  assert.ok(changes.some((change) => change.fields.attempts?.after === 1));
  assert.ok(
    changes.some((change) => change.fields.status?.after === "SETTLED"),
  );
  for (const action of [
    "PAYMENT_TRANSFER_INTENT",
    "PAYMENT_TRANSFER_DISPATCH",
    "PAYMENT_TRANSFER_RESULT",
  ])
    assert.ok(
      audit.some((entry) => entry.action === action),
      action,
    );
  await assert.rejects(
    h.bank.transfer({
      idempotencyKey: `payment:${order.id}`,
      orderId: order.id,
      amountVnd: "1",
    }),
    (error) =>
      error.getStatus() === 409 && error.message === "IDEMPOTENCY_KEY_REUSED",
  );
});

test("bank failure is terminal and emits one failed event", async (t) => {
  const h = await harness(t, { failureRate: 1 });
  const order = await h.createOrder("bank-failed");
  const sent = await h.call(order.id, "", "POST");
  assert.equal(sent.status, 200, JSON.stringify(sent.body));
  assert.equal(sent.body.data.status, "FAILED");
  assert.equal(sent.body.data.error, "BANK_FAILED");
  const retry = await h.call(order.id, "/retry", "POST");
  assert.equal(retry.status, 409);
  assert.equal(retry.body.code, "TRANSFER_FINAL");
  const events = (await stored("outbox"))
    .map((item) => item.event)
    .filter((event) => event.type === "payment.failed");
  assert.equal(events.length, 1);
  assert.equal(events[0].data.reason, "BANK_FAILED");
  assert.equal(h.simulator.snapshot().uniqueTransfers, 1);
});

test("timeout, processing and reconciliation survive Payment restart", async (t) => {
  const h = await harness(t, { delayMs: 1000, timeoutMs: 20 });
  const order = await h.createOrder("bank-timeout");
  const first = await h.call(order.id, "", "POST");
  assert.equal(first.status, 504, JSON.stringify(first.body));
  const persisted = (await stored("bank-transfer-intents"))[0];
  assert.equal(persisted.status, "PENDING");
  assert.equal(persisted.attempts, 1);
  await h.restart();
  const processing = await h.call(order.id, "/reconcile", "POST");
  assert.equal(processing.status, 200, JSON.stringify(processing.body));
  assert.equal(processing.body.data.status, "PROCESSING");
  await new Promise((resolve) => setTimeout(resolve, 1050));
  const settled = await h.call(order.id, "/retry", "POST");
  assert.equal(settled.status, 200, JSON.stringify(settled.body));
  assert.equal(settled.body.data.status, "SETTLED");
  assert.equal(settled.body.data.attempts, 1);
  assert.equal(h.simulator.snapshot().uniqueTransfers, 1);
  assert.equal(
    (await stored("outbox")).filter(
      (item) => item.event.type === "payment.settled",
    ).length,
    1,
  );
});

test("concurrent dispatch, permissions, organization and S4 confirmation gate", async (t) => {
  const h = await harness(t, { delayMs: 50, timeoutMs: 500 });
  const order = await h.createOrder("bank-concurrent");
  const unconfirmed = await h.createOrder("bank-unconfirmed", false);
  assert.equal(
    (await h.call(unconfirmed.id, "", "POST")).body.code,
    "ORDER_NOT_CONFIRMED",
  );
  assert.equal(
    (
      await h.call(
        order.id,
        "",
        "POST",
        actor("SUPPLIER", "org-buyer", "u-supplier"),
      )
    ).status,
    403,
  );
  assert.equal(
    (
      await h.call(
        order.id,
        "",
        "POST",
        actor("FINANCE_APPROVER", "org-other", "u-other"),
      )
    ).status,
    404,
  );
  const [a, b] = await Promise.all([
    h.call(order.id, "", "POST"),
    h.call(order.id, "", "POST"),
  ]);
  assert.deepEqual([a.status, b.status].sort(), [200, 409]);
  assert.equal(h.simulator.snapshot().uniqueTransfers, 1);
  assert.equal(
    (await stored("bank-transfer-intents")).filter(
      (item) => item.orderId === order.id,
    ).length,
    1,
  );
});

test("unknown timeout is looked up before retrying the identical bank instruction", async (t) => {
  const requests = [];
  const server = createServer(async (request, response) => {
    let raw = "";
    for await (const chunk of request) raw += chunk;
    requests.push({
      method: request.method,
      path: request.url,
      key: request.headers["idempotency-key"],
      body: raw,
    });
    const send = (status, data) => {
      if (response.destroyed) return;
      response.writeHead(status, { "content-type": "application/json" });
      response.end(
        JSON.stringify(status < 400 ? { success: true, data } : { code: data }),
      );
    };
    if (request.method === "GET") return send(404, "TRANSFER_NOT_FOUND");
    if (requests.filter((item) => item.method === "POST").length === 1)
      return setTimeout(() => send(200, {}), 120);
    const body = JSON.parse(raw);
    send(200, {
      transferId: "bank-standin-transfer",
      orderId: body.orderId,
      amountVnd: body.amountVnd,
      status: "SETTLED",
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((done) => server.close(done));
  });
  const h = await harness(t, {
    timeoutMs: 20,
    bankUrl: `http://127.0.0.1:${server.address().port}`,
  });
  const order = await h.createOrder("bank-unknown-timeout");
  assert.equal((await h.call(order.id, "", "POST")).status, 504);
  const retry = await h.call(order.id, "/retry", "POST");
  assert.equal(retry.status, 200, JSON.stringify(retry.body));
  assert.equal(retry.body.data.status, "SETTLED");
  const [first, lookup, second] = requests;
  assert.deepEqual(
    [first.method, lookup.method, second.method],
    ["POST", "GET", "POST"],
  );
  assert.equal(first.key, second.key);
  assert.equal(first.body, second.body);
  assert.equal((await stored("bank-transfer-intents"))[0].attempts, 2);
  assert.equal(
    (await stored("outbox")).filter(
      (item) => item.event.type === "payment.settled",
    ).length,
    1,
  );
});
