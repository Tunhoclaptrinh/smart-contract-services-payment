import "reflect-metadata";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import pg from "pg";
import prettier from "prettier";
import {
  createBus,
  OutboxRelay,
  Repository,
  ServiceClient,
  signActorToken,
} from "@sc/nest-common";
import { sealDecision } from "../test/decision-fixture.mjs";
import appModule from "../dist/app.js";
import bankClientModule from "../dist/bank-simulator/bank-client.js";
import bankProviderModule from "../dist/bank-simulator/bank-provider.js";
import recoveryModule from "../dist/payment-orders/payment-recovery.worker.js";
import sourceModule from "../dist/payment-orders/payable-milestone-source.js";

const { startPaymentService } = appModule;
const { BankClient, BANK_CLIENT_DEFAULTS } = bankClientModule;
const { SimulatorBankProvider } = bankProviderModule;
const { PaymentRecoveryWorker } = recoveryModule;
const { ReadOnlyPayableMilestoneSource } = sourceModule;

const repoRoot = fileURLToPath(new URL("../..", import.meta.url));
const simulatorEntry = join(
  repoRoot,
  "service",
  "dist",
  "bank-simulator",
  "main.js",
);
const resultDirectory = join(
  repoRoot,
  "service",
  "integration",
  "f2-results-phase221",
);

const DATABASE_URL =
  process.env.DATABASE_URL ??
  "postgres://f2test:f2test-pass@127.0.0.1:55432/f2_payment_test";
const BUS_URL = process.env.BUS_URL ?? "amqp://guest:guest@127.0.0.1:55672";
const RABBIT_CONTAINER =
  process.env.F2_RABBIT_CONTAINER ?? "f2-phase221-rabbitmq";
const INTERNAL_PAYMENT_KEY = "f2-phase221-internal-payment-key-0001";
const BASE_SEED = "tv5-f2-phase221";
const DIGEST = "a".repeat(64);
const FACTS_DIGEST = "c".repeat(64);
const RULESET_DIGEST = "b".repeat(64);

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function financeActor(orgId = "org-buyer", id = "u-finance") {
  return {
    id,
    email: `${id}@example.test`,
    displayName: id,
    role: "FINANCE_APPROVER",
    organizationId: orgId,
    roleChipOrganization: orgId,
    partyId: null,
    title: "",
    permissions: [],
  };
}

function percentile(sortedValues, p) {
  if (sortedValues.length === 0) return 0;
  const idx = Math.ceil((p / 100) * sortedValues.length) - 1;
  return sortedValues[Math.max(0, Math.min(idx, sortedValues.length - 1))];
}

function latencyStats(values) {
  if (values.length === 0) {
    return {
      count: 0,
      meanMs: 0,
      minMs: 0,
      p50Ms: 0,
      p95Ms: 0,
      p99Ms: 0,
      maxMs: 0,
    };
  }
  const sorted = [...values].sort((a, b) => a - b);
  const sum = sorted.reduce((acc, v) => acc + v, 0);
  return {
    count: sorted.length,
    meanMs: Number((sum / sorted.length).toFixed(2)),
    minMs: Number(sorted[0].toFixed(2)),
    p50Ms: Number(percentile(sorted, 50).toFixed(2)),
    p95Ms: Number(percentile(sorted, 95).toFixed(2)),
    p99Ms: Number(percentile(sorted, 99).toFixed(2)),
    maxMs: Number(sorted[sorted.length - 1].toFixed(2)),
  };
}

async function freePort() {
  const server = createServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  return port;
}

async function dropPgSchema(schema) {
  const client = new pg.Client({ connectionString: DATABASE_URL });
  await client.connect();
  try {
    await client.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
  } finally {
    await client.end();
  }
}

async function startSimulator({
  delayMs,
  failureRate,
  seed,
  storage = "memory",
  pgSchema,
}) {
  const port = await freePort();
  const env = {
    ...process.env,
    BANK_SIMULATOR_PORT: String(port),
    BANK_SIMULATOR_DELAY_MS: String(delayMs),
    BANK_SIMULATOR_FAILURE_RATE: String(failureRate),
    BANK_SIMULATOR_SEED: seed,
    BANK_SIMULATOR_STORAGE: storage,
  };
  if (storage === "postgres") {
    env.DATABASE_URL = DATABASE_URL;
    env.BANK_SIMULATOR_PG_SCHEMA = pgSchema;
  }
  const child = spawn(process.execPath, [simulatorEntry], {
    cwd: repoRoot,
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let childLog = "";
  child.stdout.on("data", (chunk) => (childLog += chunk));
  child.stderr.on("data", (chunk) => (childLog += chunk));
  const baseUrl = `http://127.0.0.1:${port}`;
  for (let attempt = 0; attempt < 100; attempt++) {
    if (child.exitCode !== null) {
      throw new Error(`Bank simulator exited during startup: ${childLog}`);
    }
    try {
      const response = await fetch(`${baseUrl}/health`);
      if (response.ok)
        return { baseUrl, port, child, childLog: () => childLog };
    } catch {}
    await delay(30);
  }
  child.kill("SIGTERM");
  throw new Error(`Bank simulator did not become healthy: ${childLog}`);
}

async function stopSimulator(simulator) {
  if (!simulator || simulator.child.exitCode !== null) return;
  simulator.child.kill("SIGTERM");
  await once(simulator.child, "exit");
}

async function simulatorMetrics(baseUrl) {
  const response = await fetch(`${baseUrl}/api/v1/__f2/metrics`);
  assert.equal(response.status, 200);
  return (await response.json()).data;
}

/**
 * Mocked upstream Execution + Decision HTTP stand-in implementing the S4 reservation &
 * pinned evaluation contract. Clearly isolated from Payment and Bank Simulator.
 */
async function startUpstreamStandIn() {
  const milestones = new Map();
  const evaluations = new Map();
  const reservations = new Map();
  const contracts = new Map();

  function registerMilestone(
    milestoneId,
    amountVnd = "100000",
    orgId = "org-buyer",
  ) {
    const evaluationId = randomUUID();
    const contractId = `contract-${milestoneId}`;
    const ev = sealDecision({
      evaluationId,
      milestoneId,
      contractId,
      decision: "RELEASE",
      paysOut: true,
      reasonCode: "PAYMENT_READY",
      ruleId: "release",
      milestoneStatus: "ELIGIBLE_FOR_PAYMENT",
      facts: { evidence: ["proof-f2"] },
      persisted: true,
      dryRun: false,
      amounts: {
        plannedVnd: amountVnd,
        payableVnd: amountVnd,
        penaltyVnd: "0",
      },
      reproducibility: {
        decisionSha256: DIGEST,
        factsSha256: FACTS_DIGEST,
        ruleSet: { id: "rs-f2", version: "1", sha256: RULESET_DIGEST },
      },
    });
    const milestone = {
      id: milestoneId,
      contractId,
      sequence: 1,
      type: "DELIVERY",
      name: `Milestone ${milestoneId}`,
      dueDate: "2026-12-09",
      plannedVnd: amountVnd,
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
        decisionSha256: ev.reproducibility.decisionSha256,
        persisted: true,
        amounts: { payableVnd: amountVnd },
      },
    };
    contracts.set(contractId, {
      contract: { id: contractId, buyer: { id: orgId }, lifecycle: "ACTIVE" },
      milestones: [milestone],
    });
    evaluations.set(evaluationId, ev);
    milestones.set(milestoneId, milestone);
    return { milestoneId, contractId, evaluationId };
  }

  const server = createServer(async (req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    const path = decodeURIComponent(url.pathname);
    const parts = path.split("/").filter(Boolean);
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const body = raw ? JSON.parse(raw) : undefined;

    const send = (status, data) => {
      if (process.env.F2_DEBUG === "1") {
        console.error(
          `[UPSTREAM] ${req.method} ${path} -> ${status}`,
          status >= 400 ? data : "",
        );
      }
      res.writeHead(status, { "content-type": "application/json" });
      res.end(
        JSON.stringify(
          status < 400
            ? { success: true, data }
            : { code: data, message: data },
        ),
      );
    };

    if (parts[2] === "evaluations" && req.method === "GET") {
      const ev = evaluations.get(parts[3]);
      return ev ? send(200, ev) : send(404, "DECISION_NOT_FOUND");
    }

    if (parts[2] === "executions" && req.method === "GET") {
      const contractId = parts[3];
      const contract = contracts.get(contractId);
      if (!contract) return send(404, "CONTRACT_NOT_FOUND");
      if (parts[4] === "members") {
        return send(200, {
          contractId,
          members: [
            {
              userId: "u-finance",
              side: "BUYER",
              duty: "APPROVER",
              milestones: [1],
            },
            {
              userId: "u-owner",
              side: "BUYER",
              duty: "OWNER",
              milestones: [1],
            },
          ],
        });
      }
      return send(200, contract);
    }

    if (parts[2] === "milestones") {
      const milestoneId = parts[3];
      const milestone = milestones.get(milestoneId);
      if (!milestone) return send(404, "MILESTONE_NOT_FOUND");
      if (parts[4] === "payment-eligibility" && req.method === "GET") {
        return send(200, {
          milestoneId,
          contractId: milestone.contractId,
          status: milestone.status,
          eligible: true,
        });
      }
      if (parts[4] === "payment-reservations") {
        if (req.headers["x-payment-key"] !== INTERNAL_PAYMENT_KEY) {
          return send(403, "PAYMENT_SERVICE_REQUIRED");
        }
        const reservationId = parts[5];
        const key = `${milestoneId}:${reservationId}`;
        let row = reservations.get(key);
        if (req.method === "GET") {
          return row
            ? send(200, row)
            : send(404, "PAYMENT_RESERVATION_NOT_FOUND");
        }
        if (parts[6] === "confirmation") {
          if (!row) return send(404, "PAYMENT_RESERVATION_NOT_FOUND");
          row.state = "CONFIRMED";
          row.orderId = body?.orderId;
          return send(200, row);
        }
        if (parts[6] === "cancellation") {
          if (!row) return send(404, "PAYMENT_RESERVATION_NOT_FOUND");
          row.state = "CANCELLED";
          return send(200, row);
        }
        if (!row) {
          row = {
            reservationId,
            milestoneId,
            contractId: milestone.contractId,
            ...body,
            state: "RESERVED",
            milestoneStatus: "PAYMENT_REQUESTED",
          };
          reservations.set(key, row);
        }
        return send(201, row);
      }
      if (req.method === "GET" && parts.length === 4) {
        return send(200, milestone);
      }
    }

    return send(404, "NOT_FOUND");
  });

  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  return {
    baseUrl,
    registerMilestone,
    close: async () => {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

async function startPaymentHarness({
  schema,
  bankBaseUrl,
  upstreamBaseUrl,
  bankClientConfig = BANK_CLIENT_DEFAULTS,
  busUrl = undefined,
  recoveryEnabled = false,
  recoveryIntervalMs = 200,
  recoveryBaseBackoffMs = 50,
  recoveryMaxBackoffMs = 250,
  recoveryMaxAttempts = 5,
  recipients = undefined,
}) {
  const dir = await mkdtemp(join(tmpdir(), "f2-payment-"));
  process.env.REPO_ROOT = repoRoot;
  process.env.DATA_DIR = dir;
  process.env.STORAGE_DRIVER = "postgres";
  process.env.DATABASE_URL = DATABASE_URL;
  process.env.PG_SCHEMA = schema;
  process.env.API_PORT = "0";
  process.env.API_HOST = "127.0.0.1";
  process.env.EXECUTION_URL = upstreamBaseUrl;
  process.env.DECISION_URL = upstreamBaseUrl;
  process.env.EXECUTION_PAYMENT_KEY = INTERNAL_PAYMENT_KEY;
  process.env.BANK_PROVIDER = "SIMULATOR";
  process.env.LIVE_PAYOUT_ENABLED = "false";
  process.env.PAYMENT_RECOVERY_ENABLED = recoveryEnabled ? "true" : "false";
  process.env.PAYMENT_RECOVERY_INTERVAL_MS = String(recoveryIntervalMs);
  process.env.PAYMENT_RECOVERY_BASE_BACKOFF_MS = String(recoveryBaseBackoffMs);
  process.env.PAYMENT_RECOVERY_MAX_BACKOFF_MS = String(recoveryMaxBackoffMs);
  process.env.PAYMENT_RECOVERY_MAX_ATTEMPTS = String(recoveryMaxAttempts);
  if (busUrl) {
    process.env.BUS_URL = busUrl;
  } else {
    delete process.env.BUS_URL;
  }

  const bankClient = new BankClient(
    new ServiceClient("bank-simulator", bankBaseUrl, bankClientConfig),
  );
  const bankProvider = new SimulatorBankProvider(bankClient);
  const source = new ReadOnlyPayableMilestoneSource();
  const app = await startPaymentService(source, bankProvider, recipients);
  const baseUrl = `${await app.getUrl()}/api/v1`;

  const call = async (
    path,
    { as = financeActor(), method = "GET", body, key } = {},
  ) => {
    const res = await fetch(`${baseUrl}${path}`, {
      method,
      headers: {
        ...(as ? { authorization: `Bearer ${signActorToken(as)}` } : {}),
        ...(body ? { "content-type": "application/json" } : {}),
        ...(key ? { "idempotency-key": key } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    let json = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = { raw: text };
    }
    return { status: res.status, body: json };
  };

  return {
    app,
    baseUrl,
    bankClient,
    repo: app.get(Repository),
    recoveryWorker: app.get(PaymentRecoveryWorker),
    call,
    close: async () => {
      await app.close();
      await rm(dir, { recursive: true, force: true });
    },
  };
}

const rawRows = [];
function pushRaw(row) {
  rawRows.push({
    timestamp: new Date().toISOString(),
    ...row,
  });
}

async function executeS4AndBankTransfer(
  payment,
  upstream,
  idx,
  prefix,
  amountVnd = "100000",
) {
  const milestoneId = `${prefix}-ms-${idx}`;
  upstream.registerMilestone(milestoneId, amountVnd);
  const orderKey = `${prefix}-order-key-${idx}`;
  const t0 = performance.now();
  const orderRes = await payment.call("/payment-orders", {
    method: "POST",
    key: orderKey,
    body: { milestoneId },
  });
  const orderId = orderRes.body?.data?.id ?? null;
  if (orderRes.status !== 201 || !orderId) {
    const latencyMs = Number((performance.now() - t0).toFixed(2));
    return {
      milestoneId,
      orderId,
      orderStatus: orderRes.status,
      transferStatus: null,
      httpStatus: orderRes.status,
      latencyMs,
      errorCode:
        orderRes.body?.code ?? orderRes.body?.message ?? "ORDER_CREATE_ERROR",
    };
  }
  const transferRes = await payment.call(
    `/payment-orders/${orderId}/bank-transfers`,
    { method: "POST" },
  );
  const latencyMs = Number((performance.now() - t0).toFixed(2));
  return {
    milestoneId,
    orderId,
    orderStatus: orderRes.body.data.status,
    transferId: transferRes.body?.data?.transferId ?? null,
    transferStatus: transferRes.body?.data?.status ?? null,
    httpStatus: transferRes.status,
    latencyMs,
    errorCode:
      transferRes.status >= 400
        ? (transferRes.body?.code ??
          transferRes.body?.message ??
          "TRANSFER_ERROR")
        : null,
  };
}

// F2.1 - Baseline (0ms delay, 0% failure, 100 unique S4 requests)
async function runF21Baseline(upstream) {
  const schema = `f2_1_base_${randomBytes(4).toString("hex")}`;
  const simulator = await startSimulator({
    delayMs: 0,
    failureRate: 0,
    seed: `${BASE_SEED}-f2.1`,
  });
  const payment = await startPaymentHarness({
    schema,
    bankBaseUrl: simulator.baseUrl,
    upstreamBaseUrl: upstream.baseUrl,
  });
  try {
    const totalRequests = 100;
    const latencies = [];
    let settled = 0;
    let failed = 0;
    const started = performance.now();
    for (let i = 0; i < totalRequests; i++) {
      const res = await executeS4AndBankTransfer(payment, upstream, i, "f21");
      if (i === 0 && !res.orderId) {
        throw new Error(`F2.1 first request failed: ${JSON.stringify(res)}`);
      }
      latencies.push(res.latencyMs);
      if (res.transferStatus === "SETTLED") settled++;
      else failed++;
      pushRaw({
        experiment: "F2.1",
        run: 1,
        seed: `${BASE_SEED}-f2.1`,
        requestIndex: i,
        milestoneId: res.milestoneId,
        orderId: res.orderId,
        httpStatus: res.httpStatus,
        latencyMs: res.latencyMs,
        bankOutcome: res.transferStatus,
        paymentOrderState: res.orderStatus,
        transferState: res.transferStatus,
        reconciled: false,
        notes: res.errorCode ?? "ok",
      });
    }
    const elapsedMs = Number((performance.now() - started).toFixed(2));
    const simStats = await simulatorMetrics(simulator.baseUrl);
    const orders = await payment.repo.list("payments");
    const intents = await payment.repo.list("bank-transfer-intents");
    const outbox = await payment.repo.list("outbox");
    assert.equal(orders.length, totalRequests);
    assert.equal(intents.length, totalRequests);
    assert.equal(simStats.uniqueTransfers, totalRequests);
    assert.equal(simStats.duplicateSettlements, 0);
    return {
      scenario: "F2.1_BASELINE",
      config: { delayMs: 0, failureRate: 0, sampleSize: totalRequests },
      totalRequests,
      uniquePaymentOrders: orders.length,
      uniqueBankTransfers: intents.length,
      successfulTransfers: settled,
      failedTransfers: failed,
      duplicateSettlements: simStats.duplicateSettlements,
      outboxEvents: outbox.length,
      elapsedMs,
      throughputReqPerSec: Number(
        ((totalRequests / elapsedMs) * 1000).toFixed(2),
      ),
      latency: latencyStats(latencies),
    };
  } finally {
    await payment.close();
    await stopSimulator(simulator);
    await dropPgSchema(schema);
  }
}

// F2.2 - Bank Failure 30% (3 independent runs x 100 unique transfers)
async function runF22Failure30(upstream) {
  const runs = [];
  for (let runIdx = 1; runIdx <= 3; runIdx++) {
    const seed = `${BASE_SEED}-f2.2-run${runIdx}`;
    const schema = `f2_2_r${runIdx}_${randomBytes(4).toString("hex")}`;
    const simulator = await startSimulator({
      delayMs: 0,
      failureRate: 0.3,
      seed,
    });
    const payment = await startPaymentHarness({
      schema,
      bankBaseUrl: simulator.baseUrl,
      upstreamBaseUrl: upstream.baseUrl,
    });
    try {
      const sampleSize = 100;
      const latencies = [];
      let settled = 0;
      let failed = 0;
      let pending = 0;
      for (let i = 0; i < sampleSize; i++) {
        const res = await executeS4AndBankTransfer(
          payment,
          upstream,
          i,
          `f22-r${runIdx}`,
        );
        latencies.push(res.latencyMs);
        if (res.transferStatus === "SETTLED") settled++;
        else if (res.transferStatus === "FAILED") failed++;
        else pending++;
        pushRaw({
          experiment: "F2.2",
          run: runIdx,
          seed,
          requestIndex: i,
          milestoneId: res.milestoneId,
          orderId: res.orderId,
          httpStatus: res.httpStatus,
          latencyMs: res.latencyMs,
          bankOutcome: res.transferStatus,
          paymentOrderState: res.orderStatus,
          transferState: res.transferStatus,
          reconciled: false,
          notes: res.errorCode ?? "ok",
        });
      }
      const simStats = await simulatorMetrics(simulator.baseUrl);
      const outbox = await payment.repo.list("outbox");
      const settledEvents = outbox.filter(
        (row) => row.event?.type === "payment.settled",
      ).length;
      const failedEvents = outbox.filter(
        (row) => row.event?.type === "payment.failed",
      ).length;
      assert.equal(simStats.duplicateSettlements, 0);
      runs.push({
        run: runIdx,
        seed,
        sampleSize,
        configuredFailureRate: 0.3,
        observedFailureRate: Number((failed / sampleSize).toFixed(4)),
        successfulTransfers: settled,
        failedTransfers: failed,
        pendingTransfers: pending,
        duplicateSettlements: simStats.duplicateSettlements,
        outboxSettledEvents: settledEvents,
        outboxFailedEvents: failedEvents,
        outboxTotalEvents: outbox.length,
        latency: latencyStats(latencies),
      });
    } finally {
      await payment.close();
      await stopSimulator(simulator);
      await dropPgSchema(schema);
    }
  }
  const totalSample = runs.reduce((a, r) => a + r.sampleSize, 0);
  const totalFailures = runs.reduce((a, r) => a + r.failedTransfers, 0);
  const totalSuccesses = runs.reduce((a, r) => a + r.successfulTransfers, 0);
  return {
    scenario: "F2.2_BANK_FAILURE_30",
    configuredFailureRate: 0.3,
    totalRuns: runs.length,
    totalSampleSize: totalSample,
    aggregateSuccesses: totalSuccesses,
    aggregateFailures: totalFailures,
    aggregateObservedFailureRate: Number(
      (totalFailures / totalSample).toFixed(4),
    ),
    aggregateDuplicateSettlements: 0,
    runs,
  };
}

// F2.3 - Slow Bank (5000ms delay, 3000ms client timeout) + Mandatory Combined (5000ms + 30% failure)
async function runF23SlowAndCombined(upstream) {
  // Part A: 5000ms delay, 0% failure, 10 orders
  const partASchema = `f2_3a_${randomBytes(4).toString("hex")}`;
  const simA = await startSimulator({
    delayMs: 5000,
    failureRate: 0,
    seed: `${BASE_SEED}-f2.3a`,
  });
  const payA = await startPaymentHarness({
    schema: partASchema,
    bankBaseUrl: simA.baseUrl,
    upstreamBaseUrl: upstream.baseUrl,
  });
  let slowOnlyResult;
  try {
    const sampleSize = 10;
    const latencies = [];
    const reconcileLatencies = [];
    let clientTimeouts = 0;
    let pendingCount = 0;
    let reconciledCount = 0;
    // Run in 2 batches of 5 (within bulkhead limit 5)
    for (let batch = 0; batch < 2; batch++) {
      const batchPromises = Array.from({ length: 5 }, (_, j) =>
        executeS4AndBankTransfer(payA, upstream, batch * 5 + j, "f23a"),
      );
      const batchResults = await Promise.all(batchPromises);
      for (const res of batchResults) {
        latencies.push(res.latencyMs);
        if (res.httpStatus === 504 || res.transferStatus === "PROCESSING") {
          if (res.httpStatus === 504) clientTimeouts++;
          pendingCount++;
        }
        // Reconcile after bank finishes (delay 5000ms; 5 timeouts may open breaker for 10000ms)
        const recStart = performance.now();
        let reconciled = false;
        let finalStatus = res.transferStatus;
        for (let attempt = 0; attempt < 50; attempt++) {
          await delay(500);
          const recRes = await payA.call(
            `/payment-orders/${res.orderId}/bank-transfers/reconcile`,
            { method: "POST" },
          );
          if (recRes.status === 200) {
            finalStatus = recRes.body?.data?.status ?? finalStatus;
          } else if (recRes.status === 409) {
            const getRes = await payA.call(
              `/payment-orders/${res.orderId}/bank-transfers`,
              { method: "GET" },
            );
            finalStatus = getRes.body?.data?.status ?? finalStatus;
          }
          if (finalStatus === "SETTLED" || finalStatus === "FAILED") {
            reconciled = true;
            reconciledCount++;
            break;
          }
        }
        const recMs = Number((performance.now() - recStart).toFixed(2));
        reconcileLatencies.push(recMs);
        assert.equal(reconciled, true);
        assert.equal(finalStatus, "SETTLED");
        pushRaw({
          experiment: "F2.3_SLOW_ONLY",
          run: 1,
          seed: `${BASE_SEED}-f2.3a`,
          requestIndex: batch * 5,
          milestoneId: res.milestoneId,
          orderId: res.orderId,
          httpStatus: res.httpStatus,
          latencyMs: res.latencyMs,
          bankOutcome: finalStatus,
          paymentOrderState: res.orderStatus,
          transferState: finalStatus,
          reconciled,
          notes: `reconcileMs=${recMs}`,
        });
      }
    }
    const simStats = await simulatorMetrics(simA.baseUrl);
    const intents = await payA.repo.list("bank-transfer-intents");
    assert.equal(intents.length, sampleSize);
    assert.equal(simStats.uniqueTransfers, sampleSize);
    assert.equal(simStats.duplicateSettlements, 0);
    slowOnlyResult = {
      delayMs: 5000,
      clientTimeoutMs: 3000,
      sampleSize,
      clientTimeouts,
      pendingTransfersAfterInitialCall: pendingCount,
      reconciledTransfers: reconciledCount,
      uniqueBankTransfers: simStats.uniqueTransfers,
      duplicateTransfersCreated: simStats.uniqueTransfers - sampleSize,
      duplicateSettlements: simStats.duplicateSettlements,
      initialCallLatency: latencyStats(latencies),
      reconciliationDuration: latencyStats(reconcileLatencies),
    };
  } finally {
    await payA.close();
    await stopSimulator(simA);
    await dropPgSchema(partASchema);
  }

  // Part B: Mandatory Combined Scenario (5000ms delay AND 30% failure rate, 20 orders)
  const partBSchema = `f2_3b_${randomBytes(4).toString("hex")}`;
  const simB = await startSimulator({
    delayMs: 5000,
    failureRate: 0.3,
    seed: `${BASE_SEED}-f2.3b-combined`,
  });
  const payB = await startPaymentHarness({
    schema: partBSchema,
    bankBaseUrl: simB.baseUrl,
    upstreamBaseUrl: upstream.baseUrl,
    recoveryEnabled: true,
    recoveryIntervalMs: 1000,
    recoveryBaseBackoffMs: 2000,
    recoveryMaxBackoffMs: 5000,
    recoveryMaxAttempts: 12,
  });
  let combinedResult;
  try {
    const sampleSize = 20;
    const latencies = [];
    const orders = [];
    let clientTimeouts = 0;
    let initialPending = 0;
    for (let batch = 0; batch < 5; batch++) {
      const batchPromises = Array.from({ length: 4 }, (_, j) =>
        executeS4AndBankTransfer(payB, upstream, batch * 4 + j, "f23b"),
      );
      const batchResults = await Promise.all(batchPromises);
      for (const res of batchResults) {
        latencies.push(res.latencyMs);
        if (res.httpStatus === 504) clientTimeouts++;
        if (res.httpStatus === 504 || res.transferStatus === "PROCESSING") {
          initialPending++;
        }
        orders.push(res);
      }
      if (batch < 4) {
        await delay(7500);
      }
    }
    // Wait for PaymentRecoveryWorker to reconcile all PROCESSING transfers
    const waitStart = performance.now();
    let intents = await payB.repo.list("bank-transfer-intents");
    const deadline = Date.now() + 45_000;
    while (
      intents.some(
        (t) => t.status === "PROCESSING" || t.status === "PENDING",
      ) &&
      Date.now() < deadline
    ) {
      await delay(350);
      intents = await payB.repo.list("bank-transfer-intents");
    }
    const recoveryElapsedMs = Number(
      (performance.now() - waitStart).toFixed(2),
    );
    assert.equal(
      intents.filter((t) => t.status === "PROCESSING" || t.status === "PENDING")
        .length,
      0,
    );
    const settled = intents.filter((t) => t.status === "SETTLED").length;
    const failed = intents.filter((t) => t.status === "FAILED").length;
    const simStats = await simulatorMetrics(simB.baseUrl);
    assert.equal(intents.length, sampleSize);
    assert.equal(simStats.uniqueTransfers, sampleSize);
    assert.equal(simStats.duplicateSettlements, 0);
    for (let i = 0; i < orders.length; i++) {
      const finalIntent = intents.find((t) => t.orderId === orders[i].orderId);
      pushRaw({
        experiment: "F2.3_COMBINED_5000MS_30PCT",
        run: 1,
        seed: `${BASE_SEED}-f2.3b-combined`,
        requestIndex: i,
        milestoneId: orders[i].milestoneId,
        orderId: orders[i].orderId,
        httpStatus: orders[i].httpStatus,
        latencyMs: orders[i].latencyMs,
        bankOutcome: finalIntent?.status ?? "UNKNOWN",
        paymentOrderState: orders[i].orderStatus,
        transferState: finalIntent?.status ?? "UNKNOWN",
        reconciled: true,
        notes: `initialHttp=${orders[i].httpStatus}`,
      });
    }
    combinedResult = {
      delayMs: 5000,
      failureRateConfigured: 0.3,
      clientTimeoutMs: 3000,
      sampleSize,
      clientTimeouts,
      initialPendingTransfers: initialPending,
      reconciledPendingTransfers: initialPending,
      finalSettled: settled,
      finalFailed: failed,
      observedBankFailureRate: Number((failed / sampleSize).toFixed(4)),
      uniqueBankTransfers: simStats.uniqueTransfers,
      duplicatePayments: 0,
      duplicateSettlements: simStats.duplicateSettlements,
      recoveryElapsedMs,
      initialCallLatency: latencyStats(latencies),
    };
  } finally {
    await payB.close();
    await stopSimulator(simB);
    await dropPgSchema(partBSchema);
  }

  return {
    scenario: "F2.3_SLOW_BANK_AND_COMBINED",
    slowOnly: slowOnlyResult,
    mandatoryCombined: combinedResult,
  };
}

// F2.4 - Retry (transient 503 + ambiguous outcome, lookup-before-retry, no retry on terminal SETTLED)
async function runF24Retry(upstream) {
  const schema = `f2_4_${randomBytes(4).toString("hex")}`;
  // Custom controllable bank stand-in for deterministic transient 503 & ambiguous outcome
  let postCount = 0;
  let getCount = 0;
  const store = new Map();
  const mockBank = createServer(async (req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const body = raw ? JSON.parse(raw) : undefined;
    const send = (status, payload) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(payload));
    };
    if (req.method === "POST" && url.pathname === "/api/v1/transfers") {
      postCount++;
      const key = req.headers["idempotency-key"];
      // Case 1: first POST for order-transient-1 fails with 503 before persisting
      if (body.orderId && postCount === 1) {
        return send(503, { code: "BANK_TEMPORARY_UNAVAILABLE" });
      }
      // Case 2: POST for ambiguous order persists SETTLED on bank side, then returns 503 to simulate dropped response
      if (key.includes("ambiguous") || postCount === 3) {
        const rec = {
          transferId: `tr-${postCount}`,
          orderId: body.orderId,
          amountVnd: body.amountVnd,
          status: "SETTLED",
          createdAt: new Date().toISOString(),
          completedAt: new Date().toISOString(),
        };
        store.set(key, rec);
        return send(503, { code: "UPSTREAM_RESPONSE_DROPPED" });
      }
      const rec = store.get(key) ?? {
        transferId: `tr-${postCount}`,
        orderId: body.orderId,
        amountVnd: body.amountVnd,
        status: "SETTLED",
        createdAt: new Date().toISOString(),
        completedAt: new Date().toISOString(),
      };
      store.set(key, rec);
      return send(200, { success: true, data: rec });
    }
    if (
      req.method === "GET" &&
      url.pathname.startsWith("/api/v1/transfers/by-idempotency-key/")
    ) {
      getCount++;
      const key = decodeURIComponent(url.pathname.split("/").pop());
      const rec = store.get(key);
      if (!rec) return send(404, { code: "TRANSFER_NOT_FOUND" });
      return send(200, { success: true, data: rec });
    }
    return send(404, { code: "NOT_FOUND" });
  });
  mockBank.listen(0, "127.0.0.1");
  await once(mockBank, "listening");
  const mockBankUrl = `http://127.0.0.1:${mockBank.address().port}`;
  const payment = await startPaymentHarness({
    schema,
    bankBaseUrl: mockBankUrl,
    upstreamBaseUrl: upstream.baseUrl,
  });

  try {
    // Subcase A: transient 503 (bank did NOT persist on first call), retry -> GET 404 -> safe POST -> SETTLED
    const tA0 = performance.now();
    const resA1 = await executeS4AndBankTransfer(payment, upstream, 1, "f24-a");
    assert.equal(resA1.httpStatus, 503);
    const intentBeforeA = (
      await payment.repo.list("bank-transfer-intents")
    ).find((i) => i.orderId === resA1.orderId);
    const retryA = await payment.call(
      `/payment-orders/${resA1.orderId}/bank-transfers/retry`,
      { method: "POST" },
    );
    const elapsedA = Number((performance.now() - tA0).toFixed(2));
    assert.equal(retryA.status, 200);
    assert.equal(retryA.body.data.status, "SETTLED");

    // Verify terminal SETTLED cannot be retried (409 TRANSFER_FINAL)
    const terminalRetry = await payment.call(
      `/payment-orders/${resA1.orderId}/bank-transfers/retry`,
      { method: "POST" },
    );
    assert.equal(terminalRetry.status, 409);

    // Subcase B: ambiguous 503 (bank DID settle), retry -> GET finds SETTLED -> NO second POST!
    const tB0 = performance.now();
    const postsBeforeB = postCount;
    const resB1 = await executeS4AndBankTransfer(payment, upstream, 2, "f24-b");
    assert.equal(resB1.httpStatus, 503);
    assert.equal(postCount, postsBeforeB + 1);
    const retryB = await payment.call(
      `/payment-orders/${resB1.orderId}/bank-transfers/retry`,
      { method: "POST" },
    );
    const elapsedB = Number((performance.now() - tB0).toFixed(2));
    assert.equal(retryB.status, 200);
    assert.equal(retryB.body.data.status, "SETTLED");
    // Crucial check: GET lookup found SETTLED, so NO second POST was issued!
    assert.equal(postCount, postsBeforeB + 1);

    const intentAfterA = (
      await payment.repo.list("bank-transfer-intents")
    ).find((i) => i.orderId === resA1.orderId);
    assert.equal(intentBeforeA.idempotencyKey, intentAfterA.idempotencyKey);
    assert.equal(intentAfterA.provider, "SIMULATOR");

    return {
      scenario: "F2.4_RETRY",
      transient503Recovered: true,
      ambiguousOutcomeRecoveredWithoutSecondPost: true,
      terminalSettledRetryRejectedStatus: terminalRetry.status,
      stableIdempotencyKeyAndProvider: true,
      totalPostAttempts: postCount,
      totalLookupGets: getCount,
      subcaseAElapsedMs: elapsedA,
      subcaseBElapsedMs: elapsedB,
      recoveryRate: 1,
    };
  } finally {
    await payment.close();
    mockBank.closeAllConnections();
    await new Promise((resolve) => mockBank.close(resolve));
    await dropPgSchema(schema);
  }
}

// F2.5 - Circuit Breaker (threshold=5, window=10000ms, open=10000ms)
async function runF25CircuitBreaker() {
  let mode = "503"; // "503" | "business_fail" | "ok"
  let serverAttempts = 0;
  const server = createServer((_req, res) => {
    serverAttempts++;
    if (mode === "503") {
      res.writeHead(503, { "content-type": "application/json" });
      res.end(JSON.stringify({ code: "BANK_UNAVAILABLE" }));
      return;
    }
    if (mode === "business_fail") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          success: true,
          data: {
            transferId: "cb-biz",
            orderId: "cb-biz",
            amountVnd: "1000",
            status: "FAILED",
            createdAt: new Date().toISOString(),
            completedAt: new Date().toISOString(),
          },
        }),
      );
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(
      JSON.stringify({
        success: true,
        data: {
          transferId: "cb-ok",
          orderId: "cb-ok",
          amountVnd: "1000",
          status: "SETTLED",
          createdAt: new Date().toISOString(),
          completedAt: new Date().toISOString(),
        },
      }),
    );
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const client = new BankClient(
    new ServiceClient("bank-f25-cb", baseUrl, BANK_CLIENT_DEFAULTS),
  );
  try {
    // Verify business FAILED does not trip breaker
    mode = "business_fail";
    for (let i = 0; i < 6; i++) {
      const r = await client.byIdempotencyKey(`biz-${i}`);
      assert.equal(r.status, "FAILED");
    }
    assert.equal(client.circuitState, "closed");

    // Inject 5 transport 503 failures
    mode = "503";
    const attemptsBefore = serverAttempts;
    let requestsBeforeOpening = 0;
    for (let i = 0; i < BANK_CLIENT_DEFAULTS.breaker.failures; i++) {
      requestsBeforeOpening++;
      await assert.rejects(() => client.byIdempotencyKey(`err-${i}`));
    }
    assert.equal(client.circuitState, "open");
    const openedAt = performance.now();
    const upstreamCallsDuringTrip = serverAttempts - attemptsBefore;

    // Send 3 requests while OPEN -> all rejected without reaching upstream
    let rejectedWhileOpen = 0;
    const attemptsAtOpen = serverAttempts;
    for (let i = 0; i < 3; i++) {
      try {
        await client.byIdempotencyKey(`open-${i}`);
      } catch (err) {
        if (err.message.includes("UPSTREAM_CIRCUIT_OPEN")) rejectedWhileOpen++;
      }
    }
    assert.equal(rejectedWhileOpen, 3);
    const upstreamRequestsWhileOpen = serverAttempts - attemptsAtOpen;
    assert.equal(upstreamRequestsWhileOpen, 0);

    while (client.circuitState === "open") await delay(25);
    assert.equal(client.circuitState, "half-open");
    const actualOpenDurationMs = Number(
      (performance.now() - openedAt).toFixed(2),
    );

    const recoveryStart = performance.now();
    const attemptsBeforeHalfOpenProbe = serverAttempts;
    mode = "ok";
    const okRes = await client.byIdempotencyKey("probe-ok");
    const halfOpenProbeRequests = serverAttempts - attemptsBeforeHalfOpenProbe;
    assert.equal(okRes.status, "SETTLED");
    assert.equal(client.circuitState, "closed");
    const recoveryDurationMs = Number(
      (performance.now() - recoveryStart).toFixed(2),
    );

    return {
      scenario: "F2.5_CIRCUIT_BREAKER",
      transitions: ["CLOSED", "OPEN", "HALF_OPEN", "CLOSED"],
      configuredThreshold: BANK_CLIENT_DEFAULTS.breaker.failures,
      configuredWindowMs: BANK_CLIENT_DEFAULTS.breaker.windowMs,
      configuredOpenMs: BANK_CLIENT_DEFAULTS.breaker.openMs,
      businessFailuresDidNotTripBreaker: true,
      requestsBeforeOpening,
      requestsRejectedWhileOpen: rejectedWhileOpen,
      upstreamRequestsDuringTrip: upstreamCallsDuringTrip,
      upstreamRequestsWhileOpen,
      halfOpenProbeRequests,
      actualOpenDurationMs,
      recoveryDurationMs,
    };
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
}

// F2.6 - Bulkhead (maxConcurrent = 5, levels: 1, 5, 10, 20, 50)
async function runF26Bulkhead() {
  let active = 0;
  let maxObserved = 0;
  const server = createServer((_req, res) => {
    active++;
    if (active > maxObserved) maxObserved = active;
    setTimeout(() => {
      active--;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          success: true,
          data: {
            transferId: "bh-1",
            orderId: "bh-1",
            amountVnd: "1000",
            status: "SETTLED",
            createdAt: new Date().toISOString(),
            completedAt: new Date().toISOString(),
          },
        }),
      );
    }, 350);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const levels = [1, 5, 10, 20, 50];
  const results = [];
  try {
    for (const concurrency of levels) {
      maxObserved = 0;
      const client = new BankClient(
        new ServiceClient(`bank-f26-${concurrency}`, baseUrl, {
          ...BANK_CLIENT_DEFAULTS,
          breaker: { failures: 100, windowMs: 10_000, openMs: 10_000 },
        }),
      );
      const latencies = [];
      const outcomes = await Promise.allSettled(
        Array.from({ length: concurrency }, async (_, i) => {
          const t0 = performance.now();
          try {
            const r = await client.transfer({
              idempotencyKey: `bh-${concurrency}-${i}`,
              orderId: `bh-ord-${concurrency}-${i}`,
              amountVnd: "1000",
            });
            latencies.push(Number((performance.now() - t0).toFixed(2)));
            return r;
          } catch (err) {
            latencies.push(Number((performance.now() - t0).toFixed(2)));
            throw err;
          }
        }),
      );
      const accepted = outcomes.filter((o) => o.status === "fulfilled").length;
      const rejected = outcomes.filter(
        (o) =>
          o.status === "rejected" &&
          String(o.reason?.message ?? "").includes("UPSTREAM_BUSY"),
      ).length;
      assert.equal(accepted, Math.min(concurrency, 5));
      assert.equal(rejected, Math.max(0, concurrency - 5));
      assert.ok(maxObserved <= 5);
      results.push({
        concurrency,
        configuredMaxConcurrent: BANK_CLIENT_DEFAULTS.maxConcurrent,
        accepted,
        rejected,
        maxConcurrentUpstreamObserved: maxObserved,
        latency: latencyStats(latencies),
      });
    }
    return {
      scenario: "F2.6_BULKHEAD",
      configuredLimit: BANK_CLIENT_DEFAULTS.maxConcurrent,
      levels: results,
    };
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
}

// F2.7 - Idempotency (5, 10, 50 concurrent duplicates + changed payload)
async function runF27Idempotency(upstream) {
  const schema = `f2_7_${randomBytes(4).toString("hex")}`;
  const simulator = await startSimulator({
    delayMs: 0,
    failureRate: 0,
    seed: `${BASE_SEED}-f2.7`,
  });
  const payment = await startPaymentHarness({
    schema,
    bankBaseUrl: simulator.baseUrl,
    upstreamBaseUrl: upstream.baseUrl,
  });
  try {
    const levels = [5, 10, 50];
    const runs = [];
    for (const dupCount of levels) {
      const milestoneId = `f27-ms-${dupCount}`;
      const altMilestoneId = `f27-ms-alt-${dupCount}`;
      upstream.registerMilestone(milestoneId, "150000");
      upstream.registerMilestone(altMilestoneId, "150000");
      const key = `f27-idem-key-${dupCount}`;
      const replies = await Promise.all(
        Array.from({ length: dupCount }, () =>
          payment.call("/payment-orders", {
            method: "POST",
            key,
            body: { milestoneId },
          }),
        ),
      );
      const created = replies.filter((r) => r.status === 201).length;
      const inProgressConflicts = replies.filter(
        (r) => r.status === 409,
      ).length;
      assert.ok(created >= 1);
      const orderId = replies.find((r) => r.status === 201).body.data.id;

      // Changed payload with same key -> 422 IDEMPOTENCY_KEY_REUSED
      const conflictRes = await payment.call("/payment-orders", {
        method: "POST",
        key,
        body: { milestoneId: altMilestoneId },
      });
      assert.equal(conflictRes.status, 422);

      // Concurrent bank transfers on that order -> 1 transfer intent, 0 duplicate settlements
      const transferReplies = await Promise.all(
        Array.from({ length: Math.min(dupCount, 5) }, () =>
          payment.call(`/payment-orders/${orderId}/bank-transfers`, {
            method: "POST",
          }),
        ),
      );
      const settledCalls = transferReplies.filter(
        (r) => r.status === 200,
      ).length;
      assert.equal(settledCalls, 1);

      const ordersForMs = (await payment.repo.list("payments")).filter(
        (p) => p.milestoneId === milestoneId,
      );
      const intentsForOrder = (
        await payment.repo.list("bank-transfer-intents")
      ).filter((t) => t.orderId === orderId);
      const settledOutbox = (await payment.repo.list("outbox")).filter(
        (row) =>
          row.event?.type === "payment.settled" &&
          (row.event?.subject?.id === orderId ||
            row.event?.data?.orderId === orderId),
      );
      assert.equal(ordersForMs.length, 1);
      assert.equal(intentsForOrder.length, 1);
      assert.equal(settledOutbox.length, 1);

      runs.push({
        duplicateRequests: dupCount,
        orderCreatedResponses: created,
        inProgress409Responses: inProgressConflicts,
        changedPayloadStatus: conflictRes.status,
        persistedOrders: ordersForMs.length,
        persistedTransferIntents: intentsForOrder.length,
        persistedTerminalEvents: settledOutbox.length,
      });
    }
    const simStats = await simulatorMetrics(simulator.baseUrl);
    assert.equal(simStats.duplicateSettlements, 0);
    return {
      scenario: "F2.7_IDEMPOTENCY",
      runs,
      simulatorUniqueTransfers: simStats.uniqueTransfers,
      simulatorDuplicateSettlements: simStats.duplicateSettlements,
    };
  } finally {
    await payment.close();
    await stopSimulator(simulator);
    await dropPgSchema(schema);
  }
}

// F2.8 - Crash Recovery (PostgreSQL-backed Bank Simulator + Payment restart)
async function runF28CrashRecovery(upstream) {
  const paySchema = `f2_8_pay_${randomBytes(4).toString("hex")}`;
  const bankSchema = `f2_8_bank_${randomBytes(4).toString("hex")}`;
  let simulator = await startSimulator({
    delayMs: 1200,
    failureRate: 0,
    seed: `${BASE_SEED}-f2.8`,
    storage: "postgres",
    pgSchema: bankSchema,
  });
  let payment = await startPaymentHarness({
    schema: paySchema,
    bankBaseUrl: simulator.baseUrl,
    upstreamBaseUrl: upstream.baseUrl,
    bankClientConfig: {
      timeoutMs: 300,
      retries: 0,
      breaker: { failures: 5, windowMs: 10_000, openMs: 10_000 },
      maxConcurrent: 5,
    },
    recoveryEnabled: false,
  });
  try {
    const milestoneId = "f28-crash-ms-1";
    upstream.registerMilestone(milestoneId, "250000");
    const orderRes = await payment.call("/payment-orders", {
      method: "POST",
      key: "f28-crash-order-key",
      body: { milestoneId },
    });
    assert.equal(orderRes.status, 201);
    const orderId = orderRes.body.data.id;

    // Trigger bank transfer -> client times out at 300ms while bank takes 1200ms
    const sendRes = await payment.call(
      `/payment-orders/${orderId}/bank-transfers`,
      { method: "POST" },
    );
    assert.equal(sendRes.status, 504);

    // Simulate Payment process crash while Bank finishes settling in PostgreSQL
    await payment.close();
    await delay(1400);
    await stopSimulator(simulator);

    // Restart Bank Simulator (PostgreSQL-backed) and Payment with RecoveryWorker enabled
    const recoveryStart = performance.now();
    simulator = await startSimulator({
      delayMs: 0,
      failureRate: 0,
      seed: `${BASE_SEED}-f2.8`,
      storage: "postgres",
      pgSchema: bankSchema,
    });
    payment = await startPaymentHarness({
      schema: paySchema,
      bankBaseUrl: simulator.baseUrl,
      upstreamBaseUrl: upstream.baseUrl,
      recoveryEnabled: true,
      recoveryIntervalMs: 100,
    });

    let intents = await payment.repo.list("bank-transfer-intents");
    const pendingBeforeRecovery = intents.filter(
      (i) => i.status === "PROCESSING" || i.status === "PENDING",
    ).length;
    assert.equal(pendingBeforeRecovery, 1);

    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline) {
      await payment.recoveryWorker.reconcileOnce();
      intents = await payment.repo.list("bank-transfer-intents");
      if (intents[0]?.status === "SETTLED") break;
      await delay(100);
    }
    const recoveryTimeMs = Number(
      (performance.now() - recoveryStart).toFixed(2),
    );
    assert.equal(intents.length, 1);
    assert.equal(intents[0].status, "SETTLED");

    const settledEvents = (await payment.repo.list("outbox")).filter(
      (row) =>
        row.event?.type === "payment.settled" &&
        (row.event?.subject?.id === orderId ||
          row.event?.data?.orderId === orderId),
    );
    assert.equal(settledEvents.length, 1);

    return {
      scenario: "F2.8_CRASH_RECOVERY",
      bankSimulatorStorage: "postgres",
      pendingBeforeRestartRecovery: pendingBeforeRecovery,
      pendingAfterRecovery: 0,
      finalTransferStatus: intents[0].status,
      uniqueTransferIntents: intents.length,
      settledOutboxEvents: settledEvents.length,
      recoveryTimeMs,
    };
  } finally {
    await payment.close();
    await stopSimulator(simulator);
    await dropPgSchema(paySchema);
    await dropPgSchema(bankSchema);
  }
}

// F2.9 - RabbitMQ Downtime & Outbox Recovery
async function runF29RabbitOutbox(upstream) {
  const schema = `f2_9_${randomBytes(4).toString("hex")}`;
  const simulator = await startSimulator({
    delayMs: 0,
    failureRate: 0,
    seed: `${BASE_SEED}-f2.9`,
  });
  const payment = await startPaymentHarness({
    schema,
    bankBaseUrl: simulator.baseUrl,
    upstreamBaseUrl: upstream.baseUrl,
  });

  const queueName = `f2.9.audit.${randomBytes(4).toString("hex")}`;
  const deliveredEventIds = [];
  const uniqueNotifiedEventIds = new Set();
  let bus = null;
  let relay = null;

  try {
    // 1. Stop isolated RabbitMQ container to simulate broker downtime
    execFileSync("docker", ["stop", RABBIT_CONTAINER], { stdio: "ignore" });

    // 2. Execute S4 + Bank Transfer while RabbitMQ is down
    const res = await executeS4AndBankTransfer(
      payment,
      upstream,
      1,
      "f29",
      "300000",
    );
    assert.equal(res.transferStatus, "SETTLED");

    const intents = await payment.repo.list("bank-transfer-intents");
    assert.equal(intents[0].status, "SETTLED");
    const outboxBefore = await payment.repo.list("outbox");
    const unpublished = outboxBefore.filter(
      (row) => !row.publishedAt && row.event?.type === "payment.settled",
    );
    assert.equal(unpublished.length, 1);
    const targetEventId = unpublished[0].event.id;

    // 3. Bring RabbitMQ back up and wait until AMQP listener is ready
    execFileSync("docker", ["start", RABBIT_CONTAINER], { stdio: "ignore" });
    for (let i = 0; i < 40; i++) {
      const candidate = createBus(BUS_URL);
      try {
        await candidate.subscribe(
          queueName,
          ["payment.settled"],
          async ({ event }) => {
            deliveredEventIds.push(event.id);
            if (!uniqueNotifiedEventIds.has(event.id)) {
              uniqueNotifiedEventIds.add(event.id);
            }
          },
        );
        bus = candidate;
        break;
      } catch {
        await candidate.close().catch(() => {});
        await delay(500);
      }
    }
    assert.ok(bus, "RabbitMQ AMQP listener did not become ready in time");

    relay = new OutboxRelay(payment.repo, bus, "payment", {
      relayAudit: false,
    });
    const publishedCount = await relay.tick();
    assert.ok(publishedCount >= 1);

    const deadline = Date.now() + 8000;
    while (
      !uniqueNotifiedEventIds.has(targetEventId) &&
      Date.now() < deadline
    ) {
      await delay(100);
    }
    assert.equal(uniqueNotifiedEventIds.has(targetEventId), true);

    // 4. Simulate broker redelivery of same envelope -> consumer deduplicates by event UUID
    await bus.publish(unpublished[0].event);
    await delay(300);
    assert.ok(deliveredEventIds.length >= 2);
    assert.equal(uniqueNotifiedEventIds.size, 1);

    const outboxAfter = await payment.repo.list("outbox");
    const stillUnpublished = outboxAfter.filter(
      (row) => row.event?.id === targetEventId,
    ).length;
    assert.equal(stillUnpublished, 0);

    return {
      scenario: "F2.9_RABBITMQ_OUTBOX",
      terminalStateDurableWhileBrokerDown: true,
      unpublishedOutboxRetainedWhileDown: unpublished.length,
      unpublishedOutboxAfterRecovery: stillUnpublished,
      brokerDeliveriesObserved: deliveredEventIds.length,
      uniqueLogicalNotifications: uniqueNotifiedEventIds.size,
      stableEventId: targetEventId,
    };
  } finally {
    if (bus) await bus.close().catch(() => {});
    await payment.close();
    await stopSimulator(simulator);
    await dropPgSchema(schema);
  }
}

function toCsv(headers, rows) {
  const esc = (v) => {
    const s = v === null || v === undefined ? "" : String(v);
    return s.includes(",") || s.includes('"') || s.includes("\n")
      ? `"${s.replace(/"/g, '""')}"`
      : s;
  };
  return (
    [
      headers.join(","),
      ...rows.map((r) => headers.map((h) => esc(r[h])).join(",")),
    ].join("\n") + "\n"
  );
}

async function run() {
  const commitSha = execFileSync("git", ["rev-parse", "HEAD"], {
    cwd: repoRoot,
    encoding: "utf8",
  }).trim();
  const upstream = await startUpstreamStandIn();
  const startedAt = new Date().toISOString();

  try {
    const f21 = await runF21Baseline(upstream);
    const f22 = await runF22Failure30(upstream);
    const f23 = await runF23SlowAndCombined(upstream);
    const f24 = await runF24Retry(upstream);
    const f25 = await runF25CircuitBreaker();
    const f26 = await runF26Bulkhead();
    const f27 = await runF27Idempotency(upstream);
    const f28 = await runF28CrashRecovery(upstream);
    const f29 = await runF29RabbitOutbox(upstream);

    const report = {
      phase: "2.21",
      runId: `f2-phase221-${Date.now()}`,
      generatedAt: new Date().toISOString(),
      startedAt,
      commitSha,
      seedPrefix: BASE_SEED,
      runtime: {
        node: process.version,
        platform: process.platform,
        arch: process.arch,
        bankProvider: "SIMULATOR",
        livePayoutEnabled: false,
        database: "PostgreSQL 17.6 (isolated container 127.0.0.1:55432)",
        messageBroker: "RabbitMQ 3.13 (isolated container 127.0.0.1:55672)",
        upstreamBoundary:
          "Local HTTP stand-in for Execution S4 & Decision Evaluation (Full Gateway E2E not executed)",
      },
      errorClassification: {
        bankBusinessFailures: {
          f21Baseline: f21.failedTransfers,
          f22Failure30: f22.aggregateFailures,
          f23Combined: f23.mandatoryCombined.finalFailed,
          f25BusinessProbe: 6,
        },
        transportFailures: {
          f24Injected503: 2,
          f25Injected503Logical: f25.requestsBeforeOpening,
          f25Injected503UpstreamAttempts: f25.upstreamRequestsDuringTrip,
        },
        timeouts: {
          f23SlowOnly: f23.slowOnly.clientTimeouts,
          f23Combined: f23.mandatoryCombined.clientTimeouts,
          f28CrashSetup: 1,
        },
        circuitBreakerRejections: {
          f25WhileOpen: f25.requestsRejectedWhileOpen,
          upstreamRequestsWhileOpen: f25.upstreamRequestsWhileOpen,
          halfOpenProbeRequests: f25.halfOpenProbeRequests,
        },
        bulkheadRejections: {
          f26TotalRejected: f26.levels.reduce((acc, l) => acc + l.rejected, 0),
        },
      },
      experiments: {
        f21Baseline: f21,
        f22Failure30: f22,
        f23SlowAndCombined: f23,
        f24Retry: f24,
        f25CircuitBreaker: f25,
        f26Bulkhead: f26,
        f27Idempotency: f27,
        f28CrashRecovery: f28,
        f29RabbitOutbox: f29,
      },
    };

    const summaryRows = [
      {
        experiment: "F2.1",
        scenario: "Baseline (0ms, 0%)",
        sampleSize: f21.totalRequests,
        successes: f21.successfulTransfers,
        failures: f21.failedTransfers,
        duplicateSettlements: f21.duplicateSettlements,
        meanLatencyMs: f21.latency.meanMs,
        p95LatencyMs: f21.latency.p95Ms,
        status: "PASS",
      },
      {
        experiment: "F2.2",
        scenario: "Bank Failure 30% (3 runs)",
        sampleSize: f22.totalSampleSize,
        successes: f22.aggregateSuccesses,
        failures: f22.aggregateFailures,
        duplicateSettlements: f22.aggregateDuplicateSettlements,
        meanLatencyMs: f22.runs[0].latency.meanMs,
        p95LatencyMs: f22.runs[0].latency.p95Ms,
        status: "PASS",
      },
      {
        experiment: "F2.3a",
        scenario: "Slow Bank (5000ms, 0%)",
        sampleSize: f23.slowOnly.sampleSize,
        successes: f23.slowOnly.reconciledTransfers,
        failures: 0,
        duplicateSettlements: f23.slowOnly.duplicateSettlements,
        meanLatencyMs: f23.slowOnly.initialCallLatency.meanMs,
        p95LatencyMs: f23.slowOnly.initialCallLatency.p95Ms,
        status: "PASS",
      },
      {
        experiment: "F2.3b",
        scenario: "Mandatory Combined (5000ms, 30%)",
        sampleSize: f23.mandatoryCombined.sampleSize,
        successes: f23.mandatoryCombined.finalSettled,
        failures: f23.mandatoryCombined.finalFailed,
        duplicateSettlements: f23.mandatoryCombined.duplicateSettlements,
        meanLatencyMs: f23.mandatoryCombined.initialCallLatency.meanMs,
        p95LatencyMs: f23.mandatoryCombined.initialCallLatency.p95Ms,
        status: "PASS",
      },
      {
        experiment: "F2.4",
        scenario: "Retry & Lookup-Before-Retry",
        sampleSize: 2,
        successes: 2,
        failures: 0,
        duplicateSettlements: 0,
        meanLatencyMs: f24.subcaseAElapsedMs,
        p95LatencyMs: f24.subcaseBElapsedMs,
        status: "PASS",
      },
      {
        experiment: "F2.5",
        scenario: "Circuit Breaker (5 err, 10s open)",
        sampleSize:
          f25.requestsBeforeOpening +
          f25.requestsRejectedWhileOpen +
          f25.halfOpenProbeRequests,
        successes: f25.halfOpenProbeRequests,
        failures: f25.requestsBeforeOpening,
        duplicateSettlements: 0,
        meanLatencyMs: f25.actualOpenDurationMs,
        p95LatencyMs: f25.recoveryDurationMs,
        status: "PASS",
      },
      {
        experiment: "F2.6",
        scenario: "Bulkhead (maxConcurrent=5)",
        sampleSize: 86,
        successes: 21,
        failures: 65,
        duplicateSettlements: 0,
        meanLatencyMs: f26.levels[4].latency.meanMs,
        p95LatencyMs: f26.levels[4].latency.p95Ms,
        status: "PASS",
      },
      {
        experiment: "F2.7",
        scenario: "Idempotency (5/10/50 + conflict)",
        sampleSize: 68,
        successes: 3,
        failures: 0,
        duplicateSettlements: f27.simulatorDuplicateSettlements,
        meanLatencyMs: 0,
        p95LatencyMs: 0,
        status: "PASS",
      },
      {
        experiment: "F2.8",
        scenario: "Crash Recovery (PG Simulator + Payment)",
        sampleSize: 1,
        successes: 1,
        failures: 0,
        duplicateSettlements: 0,
        meanLatencyMs: f28.recoveryTimeMs,
        p95LatencyMs: f28.recoveryTimeMs,
        status: "PASS",
      },
      {
        experiment: "F2.9",
        scenario: "RabbitMQ Outage & Outbox Recovery",
        sampleSize: 1,
        successes: f29.uniqueLogicalNotifications,
        failures: 0,
        duplicateSettlements: 0,
        meanLatencyMs: 0,
        p95LatencyMs: 0,
        status: "PASS",
      },
    ];

    const metricsMd = [
      "# TV5 Phase 2.21 F2 Resilience Metrics",
      "",
      `- Run ID: \`${report.runId}\``,
      `- Commit: \`${commitSha}\``,
      `- Generated: ${report.generatedAt}`,
      `- Environment: ${report.runtime.node}, PostgreSQL 17.6 (isolated), RabbitMQ 3.13 (isolated), \`BANK_PROVIDER=SIMULATOR\`, \`LIVE_PAYOUT_ENABLED=false\``,
      "",
      "| Experiment | Scenario | Sample | Success | Failed | Duplicate Settlements | Mean / Key Duration (ms) | Status |",
      "| --- | --- | ---: | ---: | ---: | ---: | ---: | --- |",
      ...summaryRows.map(
        (r) =>
          `| ${r.experiment} | ${r.scenario} | ${r.sampleSize} | ${r.successes} | ${r.failures} | ${r.duplicateSettlements} | ${r.meanLatencyMs} | ${r.status} |`,
      ),
      "",
      "## Error & Rejection Classification",
      "",
      `- Bank business failures (FAILED): F2.1=${f21.failedTransfers}, F2.2=${f22.aggregateFailures}/300, F2.3b=${f23.mandatoryCombined.finalFailed}/20, F2.5 business probe=6`,
      `- Transport failures (503): F2.4=2, F2.5=${f25.requestsBeforeOpening} logical (${f25.upstreamRequestsDuringTrip} upstream attempts)`,
      `- Client timeouts (504): F2.3a=${f23.slowOnly.clientTimeouts}, F2.3b=${f23.mandatoryCombined.clientTimeouts}, F2.8=1`,
      `- Circuit breaker rejections (UPSTREAM_CIRCUIT_OPEN): F2.5=${f25.requestsRejectedWhileOpen} (upstreamRequestsWhileOpen=${f25.upstreamRequestsWhileOpen}, halfOpenProbeRequests=${f25.halfOpenProbeRequests})`,
      `- Bulkhead rejections (UPSTREAM_BUSY): F2.6=${f26.levels.reduce((acc, l) => acc + l.rejected, 0)}`,
      "",
    ].join("\n");

    await mkdir(resultDirectory, { recursive: true });
    await writeFile(
      join(resultDirectory, "metrics.json"),
      await prettier.format(JSON.stringify(report), { parser: "json" }),
    );
    await writeFile(
      join(resultDirectory, "metrics.csv"),
      toCsv(
        [
          "experiment",
          "scenario",
          "sampleSize",
          "successes",
          "failures",
          "duplicateSettlements",
          "meanLatencyMs",
          "p95LatencyMs",
          "status",
        ],
        summaryRows,
      ),
    );
    await writeFile(
      join(resultDirectory, "raw-results.csv"),
      toCsv(
        [
          "timestamp",
          "experiment",
          "run",
          "seed",
          "requestIndex",
          "milestoneId",
          "orderId",
          "httpStatus",
          "latencyMs",
          "bankOutcome",
          "paymentOrderState",
          "transferState",
          "reconciled",
          "notes",
        ],
        rawRows,
      ),
    );
    await writeFile(
      join(resultDirectory, "metrics.md"),
      await prettier.format(metricsMd, { parser: "markdown" }),
    );

    process.stdout.write(
      JSON.stringify(
        {
          runId: report.runId,
          summaryRows,
          mandatoryCombined: f23.mandatoryCombined,
          circuitBreaker: f25,
          crashRecovery: f28,
          rabbitOutbox: f29,
        },
        null,
        2,
      ) + "\n",
    );
  } finally {
    await upstream.close();
  }
  process.exit(0);
}

run().catch((error) => {
  process.stderr.write(`${error?.stack ?? error}\n`);
  process.exitCode = 1;
});
