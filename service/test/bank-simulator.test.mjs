import "reflect-metadata";
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { ServiceClient, auditContext } from "@sc/nest-common";
import simulatorModule from "../dist/bank-simulator/bank-simulator.js";
import clientModule from "../dist/bank-simulator/bank-client.js";

const { createBankSimulator, bankSimulatorConfigFromEnv } = simulatorModule;
const { BankClient, BANK_CLIENT_DEFAULTS } = clientModule;

async function bankServer(t, options = {}) {
  const simulator = createBankSimulator({
    port: 0,
    delayMs: 0,
    failureRate: 0,
    seed: "test-seed",
    ...options,
  });
  simulator.server.listen(0, "127.0.0.1");
  await once(simulator.server, "listening");
  t.after(async () => {
    simulator.server.closeAllConnections();
    await new Promise((resolve) => simulator.server.close(resolve));
  });
  return {
    ...simulator,
    url: `http://127.0.0.1:${simulator.server.address().port}`,
  };
}

async function postTransfer(url, key, orderId = "order-1", amountVnd = "100") {
  return fetch(`${url}/api/v1/transfers`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "idempotency-key": key,
    },
    body: JSON.stringify({ orderId, amountVnd }),
  });
}

async function responseData(response) {
  return (await response.json()).data;
}

async function mockClientServer(t, handler) {
  const server = createServer(handler);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });
  return `http://127.0.0.1:${server.address().port}`;
}

const transferData = {
  transferId: "transfer-1",
  orderId: "order-1",
  amountVnd: "100",
  status: "PROCESSING",
  createdAt: "2026-12-04T00:00:00.000Z",
  completedAt: null,
};

test("simulator configuration has the F2 defaults and validates its inputs", () => {
  assert.deepEqual(bankSimulatorConfigFromEnv({}), {
    port: 3999,
    delayMs: 5000,
    failureRate: 0.3,
    seed: "tv5-f2-seed-2026-12-04",
  });
  assert.throws(
    () => bankSimulatorConfigFromEnv({ BANK_SIMULATOR_FAILURE_RATE: "1.1" }),
    /INVALID_BANK_SIMULATOR_CONFIG/,
  );
  assert.deepEqual(BANK_CLIENT_DEFAULTS, {
    timeoutMs: 3000,
    retries: 2,
    breaker: { failures: 5, windowMs: 10000, openMs: 10000 },
    maxConcurrent: 5,
  });
});

test("health is local and transfer input requires a key and canonical whole VND", async (t) => {
  const { url, snapshot } = await bankServer(t);
  const health = await fetch(url + "/health");
  assert.equal(health.status, 200);
  assert.equal((await health.json()).data.service, "bank-simulator");

  const missingKey = await fetch(url + "/api/v1/transfers", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ orderId: "order-1", amountVnd: "100" }),
  });
  assert.equal(missingKey.status, 400);
  assert.equal((await missingKey.json()).code, "IDEMPOTENCY_KEY_REQUIRED");

  const fractional = await postTransfer(url, "whole-vnd", "order-1", "100.5");
  assert.equal(fractional.status, 400);
  assert.equal((await fractional.json()).code, "INVALID_TRANSFER");
  assert.equal(snapshot().uniqueTransfers, 0);
});

test("same key and same payload return one stored transfer", async (t) => {
  const { url, snapshot } = await bankServer(t, { delayMs: 10 });
  const first = await postTransfer(url, "same:key");
  const firstData = await responseData(first);
  const replay = await postTransfer(url, "same:key");
  const replayData = await responseData(replay);
  const status = await fetch(
    `${url}/api/v1/transfers/by-idempotency-key/${encodeURIComponent("same:key")}`,
  );

  assert.equal(first.status, 200);
  assert.equal(firstData.status, "SETTLED");
  assert.equal(replay.status, 200);
  assert.equal(replayData.transferId, firstData.transferId);
  assert.equal(replayData.replayed, true);
  assert.equal((await responseData(status)).status, "SETTLED");
  assert.deepEqual(
    {
      uniqueTransfers: snapshot().uniqueTransfers,
      duplicateAttempts: snapshot().duplicateAttempts,
      duplicateSettlements: snapshot().duplicateSettlements,
    },
    { uniqueTransfers: 1, duplicateAttempts: 1, duplicateSettlements: 0 },
  );
});

test("same key with a different payload is refused with 409", async (t) => {
  const { url, snapshot } = await bankServer(t);
  await postTransfer(url, "payload-key");
  const conflict = await postTransfer(url, "payload-key", "order-other", "200");
  const body = await conflict.json();
  assert.equal(conflict.status, 409);
  assert.equal(body.code, "IDEMPOTENCY_KEY_REUSED");
  assert.equal(snapshot().uniqueTransfers, 1);
  assert.equal(snapshot().duplicateSettlements, 0);
});

test("concurrent same-key requests settle only one transfer", async (t) => {
  const { url, snapshot } = await bankServer(t, { delayMs: 40 });
  const responses = await Promise.all(
    Array.from({ length: 6 }, () => postTransfer(url, "parallel-key")),
  );
  const bodies = await Promise.all(responses.map(responseData));
  assert.equal(
    responses.filter((response) => response.status === 202).length,
    5,
  );
  assert.equal(
    responses.filter((response) => response.status === 200).length,
    1,
  );
  assert.equal(new Set(bodies.map((body) => body.transferId)).size, 1);
  assert.equal(snapshot().uniqueTransfers, 1);
  assert.equal(snapshot().duplicateAttempts, 5);
  assert.equal(snapshot().duplicateSettlements, 0);
});

test("client timeout does not stop bank processing and final state is reconcilable", async (t) => {
  const { url, snapshot } = await bankServer(t, { delayMs: 70 });
  const client = new BankClient(
    new ServiceClient("bank-simulator-test", url, {
      timeoutMs: 20,
      retries: 0,
    }),
  );
  await assert.rejects(
    client.transfer({
      idempotencyKey: "slow-key",
      orderId: "slow-order",
      amountVnd: "100",
    }),
    (error) =>
      error.getStatus() === 504 && /UPSTREAM_TIMEOUT/.test(error.message),
  );
  await new Promise((resolve) => setTimeout(resolve, 100));
  const reconciled = await client.byIdempotencyKey("slow-key");
  assert.equal(reconciled.status, "SETTLED");
  assert.equal(snapshot().uniqueTransfers, 1);
  assert.equal(snapshot().pendingTransfers, 0);
  assert.equal(snapshot().clientDisconnects, 1);
});

test("seeded failure outcomes repeat across simulator processes", async (t) => {
  const first = await bankServer(t, {
    delayMs: 0,
    failureRate: 0.3,
    seed: "repeatable-30-percent",
  });
  const second = await bankServer(t, {
    delayMs: 0,
    failureRate: 0.3,
    seed: "repeatable-30-percent",
  });
  const sample = async (url, prefix) => {
    const outcomes = [];
    for (let i = 0; i < 40; i++) {
      const response = await postTransfer(
        url,
        `${prefix}-${i}`,
        `${prefix}-order-${i}`,
      );
      outcomes.push((await responseData(response)).status);
    }
    return outcomes;
  };
  const outcomesA = await sample(first.url, "sample");
  const outcomesB = await sample(second.url, "sample");
  assert.deepEqual(outcomesA, outcomesB);
  assert.ok(outcomesA.some((outcome) => outcome === "SETTLED"));
  assert.ok(outcomesA.some((outcome) => outcome === "FAILED"));
});

test("BankClient forwards a stable idempotency key and request ID", async (t) => {
  let requestHeaders;
  const url = await mockClientServer(t, (request, response) => {
    requestHeaders = request.headers;
    response.writeHead(202, { "content-type": "application/json" });
    response.end(
      JSON.stringify({
        success: true,
        data: { ...transferData, status: "PENDING", replayed: false },
      }),
    );
  });
  const client = new BankClient(
    new ServiceClient("bank-test", url, { retries: 0 }),
  );
  const result = await auditContext.run(
    { requestId: "f2-request-1", method: "POST", path: "/transfers" },
    () =>
      client.transfer({
        idempotencyKey: "stable-key",
        orderId: "order-1",
        amountVnd: "100",
      }),
  );
  assert.equal(result.status, "PENDING");
  assert.equal(requestHeaders["idempotency-key"], "stable-key");
  assert.equal(requestHeaders["x-request-id"], "f2-request-1");
});

test("ServiceClient breaker cycles CLOSED to OPEN to HALF_OPEN to CLOSED", async (t) => {
  let fail = true;
  let requests = 0;
  const url = await mockClientServer(t, (_request, response) => {
    requests++;
    if (fail) {
      response.writeHead(503, { "content-type": "application/json" });
      response.end(JSON.stringify({ code: "BANK_UNAVAILABLE" }));
      return;
    }
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ success: true, data: transferData }));
  });
  const client = new BankClient(
    new ServiceClient("bank-breaker-test", url, {
      timeoutMs: 100,
      retries: 0,
      breaker: { failures: 2, windowMs: 1000, openMs: 40 },
    }),
  );
  assert.equal(client.circuitState, "closed");
  for (let i = 0; i < 2; i++) {
    await assert.rejects(
      client.byIdempotencyKey("probe"),
      (error) => error.getStatus() === 503,
    );
  }
  assert.equal(client.circuitState, "open");
  const attemptsBeforeOpenReject = requests;
  await assert.rejects(
    client.byIdempotencyKey("probe"),
    /UPSTREAM_CIRCUIT_OPEN/,
  );
  assert.equal(requests, attemptsBeforeOpenReject);
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(client.circuitState, "half-open");
  fail = false;
  await client.byIdempotencyKey("probe");
  assert.equal(client.circuitState, "closed");
});

test("ServiceClient bulkhead rejects calls beyond configured concurrency", async (t) => {
  let requests = 0;
  const url = await mockClientServer(t, (_request, response) => {
    requests++;
    setTimeout(() => {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ success: true, data: transferData }));
    }, 50);
  });
  const client = new BankClient(
    new ServiceClient("bank-bulkhead-test", url, {
      timeoutMs: 500,
      retries: 0,
      maxConcurrent: 2,
    }),
  );
  const results = await Promise.allSettled(
    Array.from({ length: 3 }, (_, index) =>
      client.byIdempotencyKey(`key-${index}`),
    ),
  );
  assert.equal(
    results.filter((result) => result.status === "fulfilled").length,
    2,
  );
  assert.equal(
    results.filter((result) => result.status === "rejected").length,
    1,
  );
  const rejection = results.find((result) => result.status === "rejected");
  assert.match(rejection.reason.message, /UPSTREAM_BUSY/);
  assert.equal(requests, 2);
});
