import "reflect-metadata";
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import { Repository } from "@sc/nest-common";
import { sealDecision } from "./decision-fixture.mjs";
import { actor, sandbox, serve, stored } from "./helpers.mjs";
import sourceModule from "../dist/payment-orders/payable-milestone-source.js";

const { ReadOnlyPayableMilestoneSource } = sourceModule;
const key = "s4-payment-key-00000000000000000000000001";
const digest = "a".repeat(64);

function scenario(id, options = {}) {
  const evaluationId = randomUUID();
  const decision = options.decision ?? "RELEASE";
  const payableVnd =
    decision === "RELEASE" ? "101" : decision === "PENALTY" ? "91" : "0";
  const penaltyVnd = decision === "PENALTY" ? "10" : "0";
  const result = sealDecision({
    milestoneId: id,
    contractId: `contract-${id}`,
    evaluationId,
    decision,
    paysOut: decision === "RELEASE" || decision === "PENALTY",
    reasonCode: "PAYMENT_READY",
    ruleId: "release",
    milestoneStatus: "ELIGIBLE_FOR_PAYMENT",
    facts: { evidence: ["proof-1"] },
    persisted: true,
    dryRun: false,
    amounts: { plannedVnd: "101", payableVnd, penaltyVnd },
    reproducibility: {
      decisionSha256: digest,
      factsSha256: "c".repeat(64),
      ruleSet: { id: "rs-1", version: "1", sha256: "b".repeat(64) },
    },
  });
  const milestone = {
    id,
    contractId: result.contractId,
    sequence: 1,
    type: "DELIVERY",
    name: "Delivery",
    dueDate: "2026-12-03",
    plannedVnd: "101",
    status: "ELIGIBLE_FOR_PAYMENT",
    pending: [
      {
        key: "PAYMENT",
        kind: "PAYMENT",
        state: "BLOCKING",
        side: "BUYER",
        subject: null,
      },
    ],
    evaluation: {
      evaluationId,
      decisionSha256: result.reproducibility.decisionSha256,
      persisted: true,
      amounts: { payableVnd },
    },
  };
  if (options.pin === "id") milestone.evaluation.evaluationId = randomUUID();
  if (options.pin === "hash")
    milestone.evaluation.decisionSha256 = "d".repeat(64);
  if (options.pin === "amount") milestone.evaluation.amounts.payableVnd = "100";
  return { id, milestone, result, options, reservations: new Map(), calls: [] };
}

test("S4 reservation saga over Execution and Decision HTTP stand-ins", async (t) => {
  const box = await sandbox();
  const cases = new Map();
  const calls = [];
  const send = (res, status, data, delay = 0) =>
    setTimeout(() => {
      if (!res.destroyed) {
        res.writeHead(status, { "content-type": "application/json" });
        res.end(
          JSON.stringify(
            status < 400 ? { success: true, data } : { code: data },
          ),
        );
      }
    }, delay);
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, "http://localhost");
    const path = decodeURIComponent(url.pathname);
    const parts = path.split("/").filter(Boolean);
    let text = "";
    for await (const chunk of req) text += chunk;
    const body = text ? JSON.parse(text) : undefined;
    calls.push({ method: req.method, path, headers: req.headers, body });
    const id = parts[3];
    const current = cases.get(id);
    if (parts[2] === "evaluations") {
      const found = [...cases.values()].find(
        (row) =>
          row.result.evaluationId === id ||
          row.milestone.evaluation.evaluationId === id,
      );
      return send(
        res,
        found ? 200 : 404,
        found?.result ?? "DECISION_NOT_FOUND",
      );
    }
    if (parts[2] === "milestones" && parts[4] === "payment-eligibility")
      return send(
        res,
        current ? 200 : 404,
        current
          ? {
              milestoneId: id,
              contractId: current.result.contractId,
              status: current.milestone.status,
              eligible: true,
            }
          : "MILESTONE_NOT_FOUND",
      );
    if (parts[2] === "milestones" && parts[4] === "payment-reservations") {
      if (!current || req.headers["x-payment-key"] !== key)
        return send(res, 403, "PAYMENT_SERVICE_REQUIRED");
      const reservationId = parts[5];
      current.calls.push({
        method: req.method,
        path,
        headers: req.headers,
        body,
      });
      let row = current.reservations.get(reservationId);
      if (req.method === "GET")
        return send(
          res,
          row ? 200 : 404,
          row ?? "PAYMENT_RESERVATION_NOT_FOUND",
        );
      if (parts[6] === "confirmation") {
        if (!row) return send(res, 404, "PAYMENT_RESERVATION_NOT_FOUND");
        if (current.options.confirmTimeoutMissing && !current.confirmTimedOut) {
          current.confirmTimedOut = true;
          return send(res, 200, {}, 150);
        }
        row.state = "CONFIRMED";
        row.orderId = body.orderId;
        return send(
          res,
          200,
          row,
          current.options.confirmTimeout && !current.confirmTimedOut
            ? ((current.confirmTimedOut = true), 150)
            : 0,
        );
      }
      if (parts[6] === "cancellation") {
        if (!row) return send(res, 404, "PAYMENT_RESERVATION_NOT_FOUND");
        if (current.options.cancelFail && !current.cancelFailed) {
          current.cancelFailed = true;
          return send(res, 503, "EXECUTION_UNAVAILABLE");
        }
        row.state = "CANCELLED";
        return send(res, 200, row);
      }
      if (!req.headers.authorization?.startsWith("Bearer "))
        return send(res, 401, "AUTHENTICATION_REQUIRED");
      if (current.options.reserveFail)
        return send(res, 409, "MILESTONE_LOCKED");
      if (
        !row &&
        current.options.reserveTimeoutMissing &&
        !current.reserveTimedOut
      ) {
        current.reserveTimedOut = true;
        return send(res, 201, {}, 150);
      }
      if (!row) {
        row = {
          reservationId,
          milestoneId: id,
          contractId: current.result.contractId,
          ...body,
          state: "RESERVED",
          milestoneStatus: "PAYMENT_REQUESTED",
        };
        current.reservations.set(reservationId, row);
      }
      return send(
        res,
        201,
        row,
        current.options.reserveTimeoutFound && !current.reserveTimedOut
          ? ((current.reserveTimedOut = true), 150)
          : 0,
      );
    }
    if (parts[2] === "milestones" && current)
      return send(res, 200, current.milestone);
    if (parts[2] === "executions" && parts[4] === "members") {
      const found = [...cases.values()].find(
        (row) => row.result.contractId === id,
      );
      return send(
        res,
        found ? 200 : 404,
        found
          ? {
              contractId: id,
              members: [
                {
                  userId: "u-finance",
                  side: "BUYER",
                  duty: "APPROVER",
                  milestones: [1],
                },
              ],
            }
          : "CONTRACT_NOT_FOUND",
      );
    }
    if (parts[2] === "executions") {
      const found = [...cases.values()].find(
        (row) => row.result.contractId === id,
      );
      return send(
        res,
        found ? 200 : 404,
        found
          ? {
              contract: { id, buyer: { id: "org-buyer" }, lifecycle: "ACTIVE" },
              milestones: [found.milestone],
            }
          : "CONTRACT_NOT_FOUND",
      );
    }
    send(res, 404, "NOT_FOUND");
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const url = `http://127.0.0.1:${server.address().port}`;
  Object.assign(process.env, {
    EXECUTION_URL: url,
    DECISION_URL: url,
    EXECUTION_PAYMENT_KEY: key,
    EXECUTION_RESERVATION_TIMEOUT_MS: "60",
  });
  const service = await serve(new ReadOnlyPayableMilestoneSource());
  t.after(async () => {
    await service.close();
    server.closeAllConnections();
    await new Promise((done) => server.close(done));
    await box.drop();
    for (const name of [
      "EXECUTION_URL",
      "DECISION_URL",
      "EXECUTION_PAYMENT_KEY",
      "EXECUTION_RESERVATION_TIMEOUT_MS",
    ])
      delete process.env[name];
  });
  const add = (name, options) => {
    const row = scenario(name, options);
    cases.set(name, row);
    return row;
  };
  const orders = () => stored("payments");
  const outbox = () => stored("outbox");
  const intents = () => stored("payment-reservation-intents");

  await t.test("RELEASE, replay and no duplicate outbox", async () => {
    const row = add("s4-release");
    const first = await service.create(row.id, "s4-release-key", {
      headers: { "x-request-id": "s4-release-trace" },
    });
    assert.equal(first.status, 201, JSON.stringify(first.body));
    assert.equal(first.body.data.amountVnd, "101");
    assert.equal(
      (await intents()).find((item) => item.milestoneId === row.id).state,
      "CONFIRMED",
    );
    assert.ok(
      row.calls.find(
        (call) => call.method === "PUT" && call.path.endsWith("confirmation"),
      ),
    );
    assert.ok(
      row.calls.every(
        (call) => call.headers["x-request-id"] === "s4-release-trace",
      ),
    );
    assert.ok(
      row.calls
        .find(
          (call) =>
            call.method === "PUT" && !call.path.endsWith("confirmation"),
        )
        .headers.authorization?.startsWith("Bearer "),
    );
    assert.equal(
      row.calls.find((call) => call.path.endsWith("confirmation")).headers
        .authorization,
      undefined,
    );
    const replay = await service.create(row.id, "s4-release-key");
    assert.equal(replay.status, 201);
    assert.equal(replay.headers.get("Idempotent-Replayed"), "true");
    assert.equal(
      (await outbox()).filter((item) => item.event.data.milestoneId === row.id)
        .length,
      1,
    );
    assert.equal(
      (await orders()).filter((item) => item.milestoneId === row.id).length,
      1,
    );
  });

  await t.test("PENALTY uses the pinned amount", async () => {
    const row = add("s4-penalty", { decision: "PENALTY" });
    const res = await service.create(row.id, "s4-penalty-key");
    assert.equal(res.status, 201, JSON.stringify(res.body));
    assert.equal(res.body.data.amountVnd, "91");
  });

  for (const decision of ["HOLD", "REJECT"])
    await t.test(`${decision} cannot create an order`, async () => {
      const row = add(`s4-${decision.toLowerCase()}`, { decision });
      const res = await service.create(
        row.id,
        `s4-${decision.toLowerCase()}-key`,
      );
      assert.equal(res.status, 409);
      assert.equal(res.body.code, "DECISION_NOT_PAYABLE");
      assert.equal(
        (await orders()).some((item) => item.milestoneId === row.id),
        false,
      );
    });

  for (const pin of ["id", "hash", "amount"])
    await t.test(`${pin} pin mismatch blocks reserve`, async () => {
      const row = add(`s4-mismatch-${pin}`, { pin });
      const res = await service.create(row.id, `s4-mismatch-${pin}-key`);
      assert.ok([409, 502].includes(res.status), JSON.stringify(res.body));
      assert.equal(row.reservations.size, 0);
      assert.equal(
        (await orders()).some((item) => item.milestoneId === row.id),
        false,
      );
    });

  await t.test("reserve business failure leaves no order", async () => {
    const row = add("s4-reserve-fail", { reserveFail: true });
    const res = await service.create(row.id, "s4-reserve-fail-key");
    assert.equal(res.status, 409);
    assert.equal(res.body.code, "MILESTONE_LOCKED");
    assert.equal(
      (await orders()).some((item) => item.milestoneId === row.id),
      false,
    );
  });

  for (const mode of ["reserveTimeoutFound", "reserveTimeoutMissing"])
    await t.test(`${mode} reconciles with the same ID`, async () => {
      const row = add(`s4-${mode}`, { [mode]: true });
      const first = await service.create(row.id, `s4-${mode}-key`);
      assert.equal(first.status, 504, JSON.stringify(first.body));
      const saved = (await intents()).find(
        (item) => item.milestoneId === row.id,
      );
      assert.equal(saved.state, "RESERVING");
      const second = await service.create(row.id, `s4-${mode}-key`);
      assert.equal(second.status, 201, JSON.stringify(second.body));
      assert.equal(
        new Set(row.calls.map((call) => call.path.split("/")[5])).size,
        1,
      );
      assert.equal(
        (await orders()).filter((item) => item.milestoneId === row.id).length,
        1,
      );
    });

  await t.test("order rollback cancels the exact reservation", async () => {
    const row = add("s4-rollback");
    const repo = service.app.get(Repository);
    const original = repo.transact.bind(repo);
    let fail = true;
    repo.transact = (resources, ...rest) => {
      if (fail && resources.includes("payments")) {
        fail = false;
        throw new Error("ORDER_WRITE_FAILED");
      }
      return original(resources, ...rest);
    };
    try {
      const res = await service.create(row.id, "s4-rollback-key");
      assert.equal(res.status, 500);
      assert.equal(
        (await orders()).some((item) => item.milestoneId === row.id),
        false,
      );
      assert.equal(
        (await intents()).find((item) => item.milestoneId === row.id).state,
        "CANCELLED",
      );
      assert.equal([...row.reservations.values()][0].state, "CANCELLED");
    } finally {
      repo.transact = original;
    }
  });

  await t.test(
    "failed cancellation remains pending and retries safely",
    async () => {
      const row = add("s4-cancel-retry", { cancelFail: true });
      const repo = service.app.get(Repository);
      const original = repo.transact.bind(repo);
      let fail = true;
      repo.transact = (resources, ...rest) => {
        if (fail && resources.includes("payments")) {
          fail = false;
          throw new Error("ORDER_WRITE_FAILED");
        }
        return original(resources, ...rest);
      };
      try {
        const first = await service.create(row.id, "s4-cancel-retry-key");
        assert.equal(first.status, 500);
        assert.equal(
          (await intents()).find((item) => item.milestoneId === row.id).state,
          "CANCELLATION_PENDING",
        );
        const retry = await service.create(row.id, "s4-cancel-retry-key");
        assert.equal(retry.status, 409);
        assert.equal(
          (await intents()).find((item) => item.milestoneId === row.id).state,
          "CANCELLED",
        );
        assert.equal([...row.reservations.values()][0].state, "CANCELLED");
        assert.equal(
          (await orders()).some((item) => item.milestoneId === row.id),
          false,
        );
      } finally {
        repo.transact = original;
      }
    },
  );

  await t.test(
    "confirmation timeout keeps one order and reconciles safely",
    async () => {
      const row = add("s4-confirm-timeout", { confirmTimeout: true });
      const first = await service.create(row.id, "s4-confirm-timeout-key");
      assert.equal(first.status, 504, JSON.stringify(first.body));
      const order = (await orders()).find(
        (item) => item.milestoneId === row.id,
      );
      assert.ok(order);
      assert.equal(
        (await intents()).find((item) => item.milestoneId === row.id).state,
        "CONFIRMATION_PENDING",
      );
      const retry = await service.create(row.id, "s4-confirm-timeout-key");
      assert.equal(retry.status, 201, JSON.stringify(retry.body));
      assert.equal(retry.body.data.id, order.id);
      assert.equal(
        (await orders()).filter((item) => item.milestoneId === row.id).length,
        1,
      );
      assert.equal(
        (await outbox()).filter(
          (item) => item.event.data.milestoneId === row.id,
        ).length,
        1,
      );
      const reconciled = await service.call(
        `/payment-orders/${order.id}/reconcile`,
        { method: "POST" },
      );
      assert.equal(reconciled.status, 200);
    },
  );

  await t.test(
    "confirmation timeout before remote commit retries same order",
    async () => {
      const row = add("s4-confirm-retry", { confirmTimeoutMissing: true });
      const first = await service.create(row.id, "s4-confirm-retry-key");
      assert.equal(first.status, 504);
      const order = (await orders()).find(
        (item) => item.milestoneId === row.id,
      );
      assert.ok(order);
      assert.equal([...row.reservations.values()][0].state, "RESERVED");
      const retry = await service.call(
        `/payment-orders/${order.id}/reconcile`,
        {
          method: "POST",
        },
      );
      assert.equal(retry.status, 200, JSON.stringify(retry.body));
      assert.equal([...row.reservations.values()][0].orderId, order.id);
      assert.equal(
        row.calls.filter((call) => call.path.endsWith("confirmation")).length,
        2,
      );
      assert.equal(
        (await outbox()).filter(
          (item) => item.event.data.milestoneId === row.id,
        ).length,
        1,
      );
    },
  );

  await t.test("concurrent requests and organization isolation", async () => {
    const row = add("s4-concurrent");
    const [a, b] = await Promise.all([
      service.create(row.id, "s4-concurrent-a"),
      service.create(row.id, "s4-concurrent-b"),
    ]);
    assert.deepEqual([a.status, b.status].sort(), [201, 409]);
    assert.equal(
      (await orders()).filter((item) => item.milestoneId === row.id).length,
      1,
    );
    const outsider = await service.create(row.id, "s4-outsider-key", {
      as: actor("FINANCE_APPROVER", "org-other", "u-other"),
    });
    assert.equal(outsider.status, 403);
  });
});
