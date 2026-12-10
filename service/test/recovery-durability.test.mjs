import "reflect-metadata";
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { randomBytes, randomUUID } from "node:crypto";
import pg from "pg";
import { ServiceClient } from "@sc/nest-common";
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
import recipientsModule from "../dist/bank-simulator/settlement-recipients.js";
import { settlementHarness } from "./settlement-helpers.mjs";
import simulatorModule from "../dist/bank-simulator/bank-simulator.js";
import simRepoModule from "../dist/bank-simulator/bank-simulator-repository.js";
import clientModule from "../dist/bank-simulator/bank-client.js";
import providerModule from "../dist/bank-simulator/bank-provider.js";
import workerModule from "../dist/payment-orders/payment-recovery.worker.js";
import ordersServiceModule from "../dist/payment-orders/payment-orders.service.js";
import transfersServiceModule from "../dist/bank-simulator/bank-transfers.service.js";
import nestCommon from "@sc/nest-common";

const { SettlementRecipients } = recipientsModule;
const approverActor = {
  ...actor("FINANCE_APPROVER", "org-buyer", "u-finance"),
  permissions: ["payments:transfer"],
};

class FixedRecipients extends SettlementRecipients {
  constructor(ids) {
    super();
    this.ids = ids;
  }
  resolve() {
    return this.ids;
  }
}

async function orderFor(service, milestoneId) {
  const res = await service.create(
    milestoneId,
    `key-${milestoneId}-${randomUUID()}`,
  );
  assert.equal(res.status, 201, JSON.stringify(res.body));
  return res.body.data;
}

const { createBankSimulator, bankSimulatorConfigFromEnv } = simulatorModule;
const {
  PostgresBankSimulatorRepository,
  MemoryBankSimulatorRepository,
  createBankSimulatorRepositoryFromEnv,
  hashTransferRequest,
} = simRepoModule;
const { BankClient } = clientModule;
const {
  BankProvider,
  SimulatorBankProvider,
  bankProviderConfigFromEnv,
  resolveBankProvider,
} = providerModule;
const { PaymentRecoveryWorker } = workerModule;
const { PaymentOrdersService } = ordersServiceModule;
const { BankTransfersService } = transfersServiceModule;
const { BaseService, Repository } = nestCommon;

const needsDb = { skip: databaseUrl ? false : "DATABASE_URL is not set" };

async function startSimulator(t, options = {}, repo = undefined) {
  const simulator = createBankSimulator(
    {
      port: 0,
      delayMs: 0,
      failureRate: 0,
      seed: "recovery-test-seed",
      ...options,
    },
    repo,
  );
  await simulator.init();
  simulator.server.listen(0, "127.0.0.1");
  await once(simulator.server, "listening");
  t.after(async () => {
    await simulator.close();
  });
  return {
    ...simulator,
    url: `http://127.0.0.1:${simulator.server.address().port}`,
  };
}

async function mockExecutionServer(t, handler) {
  const server = createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      const body = raw ? JSON.parse(raw) : undefined;
      void Promise.resolve(handler(req, body)).then(
        ({ status = 200, data }) => {
          res.writeHead(status, { "content-type": "application/json" });
          res.end(
            JSON.stringify(status >= 400 ? data : { success: true, data }),
          );
        },
        (err) => {
          res.writeHead(500, { "content-type": "application/json" });
          res.end(JSON.stringify({ code: err.message }));
        },
      );
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });
  return `http://127.0.0.1:${server.address().port}`;
}

test("BankProvider defaults to SIMULATOR with LIVE_PAYOUT_ENABLED=false and fails closed on live/PAYOS (payout retired)", () => {
  assert.deepEqual(bankProviderConfigFromEnv({}), {
    provider: "SIMULATOR",
    livePayoutEnabled: false,
  });
  const provider = resolveBankProvider(new BankClient(), {});
  assert.equal(provider.name, "SIMULATOR");
  assert.ok(provider instanceof SimulatorBankProvider);

  assert.throws(
    () => resolveBankProvider(new BankClient(), { BANK_PROVIDER: "PAYOS" }),
    /PAYOS_PAYOUT_RETIRED/,
  );
  assert.throws(
    () =>
      resolveBankProvider(new BankClient(), {
        BANK_PROVIDER: "PAYOS",
        LIVE_PAYOUT_ENABLED: "true",
      }),
    /PAYOS_PAYOUT_RETIRED/,
  );
  assert.throws(
    () =>
      resolveBankProvider(new BankClient(), {
        BANK_PROVIDER: "SIMULATOR",
        LIVE_PAYOUT_ENABLED: "true",
      }),
    /LIVE_PAYOUT_NOT_ALLOWED_WITH_SIMULATOR/,
  );
});

test("Durable Bank Simulator never falls back to memory when PostgreSQL is configured or fails", async () => {
  assert.throws(
    () =>
      createBankSimulatorRepositoryFromEnv({
        BANK_SIMULATOR_STORAGE: "postgres",
      }),
    /DATABASE_URL is required/,
  );

  const badRepo = new PostgresBankSimulatorRepository({
    connectionString: "postgres://invalid:invalid@127.0.0.1:1/nonexistent",
    schema: "bank_simulator_bad",
  });
  await assert.rejects(() => badRepo.init());
  await badRepo.close();
});

test("MemoryBankSimulatorRepository enforces unique idempotencyKey and unique orderId", async () => {
  const repo = new MemoryBankSimulatorRepository();
  await repo.init();
  const hash1 = hashTransferRequest("ord-1", "1000");
  const created = await repo.createOrReplay({
    idempotencyKey: "k-1",
    requestHash: hash1,
    orderId: "ord-1",
    amountVnd: "1000",
    transferId: randomUUID(),
    bankReference: "SIM-1",
    finalStatus: "SETTLED",
    createdAt: new Date().toISOString(),
    scheduledCompleteAt: new Date().toISOString(),
  });
  assert.equal(created.kind, "created");

  const diffBody = await repo.createOrReplay({
    idempotencyKey: "k-1",
    requestHash: hashTransferRequest("ord-1", "2000"),
    orderId: "ord-1",
    amountVnd: "2000",
    transferId: randomUUID(),
    bankReference: "SIM-2",
    finalStatus: "SETTLED",
    createdAt: new Date().toISOString(),
    scheduledCompleteAt: new Date().toISOString(),
  });
  assert.equal(diffBody.kind, "conflict_key");

  const diffKeySameOrder = await repo.createOrReplay({
    idempotencyKey: "k-2",
    requestHash: hash1,
    orderId: "ord-1",
    amountVnd: "1000",
    transferId: randomUUID(),
    bankReference: "SIM-3",
    finalStatus: "SETTLED",
    createdAt: new Date().toISOString(),
    scheduledCompleteAt: new Date().toISOString(),
  });
  assert.equal(diffKeySameOrder.kind, "conflict_order");
});

test("Provider mismatch on an in-progress transfer is rejected without fallback", async (t) => {
  const box = await sandbox();
  const sim = await startSimulator(t);
  const bankClient = new BankClient(
    new ServiceClient("bank-test", `${sim.url}`, { retries: 0 }),
  );
  const service = await serve(
    new FakeSource(),
    bankClient,
    new FixedRecipients(["u-finance"]),
  );
  try {
    const order = await orderFor(service, "m-provider-mismatch");
    await service.close();
    const repo = await storage();
    try {
      await repo.transact(["bank-transfer-intents"], (tables) => {
        tables["bank-transfer-intents"].push({
          id: randomUUID(),
          version: 1,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
          organizationId: order.organizationId,
          orderId: order.id,
          transferId: null,
          idempotencyKey: `payment:${order.id}`,
          amountVnd: order.amountVnd,
          provider: "PAYOS",
          status: "PENDING",
          attempts: 0,
          reference: null,
          error: null,
          history: [],
          recipientIds: ["u-finance"],
        });
      });
    } finally {
      await repo.onModuleDestroy();
    }

    const restarted = await serve(
      new FakeSource(),
      bankClient,
      new FixedRecipients(["u-finance"]),
    );
    try {
      const res = await restarted.call(
        `/payment-orders/${order.id}/bank-transfers/reconcile`,
        { method: "POST", as: approverActor },
      );
      assert.equal(res.status, 409);
      // A PAYOS (retired payout) row is read-only history, whatever provider now runs.
      assert.equal(res.body.code, "LEGACY_PAYOUT_READ_ONLY");
      assert.equal(sim.snapshot().uniqueTransfers, 0);
    } finally {
      await restarted.close();
    }
  } finally {
    await service.close();
    await box.drop();
  }
});

test("Crash recovery: Payment dies after sending bank request, restarts, and automatic worker reconciles once", async (t) => {
  const h = await settlementHarness(t, { delayMs: 40, timeoutMs: 10 });
  const order = await h.createOrder("m-crash-after-send");
  const timedOut = await h.call(order.id);
  assert.equal(timedOut.status, 504);
  // Simulate Payment process crash/restart
  await h.payment.close();

  await new Promise((r) => setTimeout(r, 70));

  const repo = await storage();
  t.after(() => repo.onModuleDestroy());
  const base = new BaseService(repo);
  const reconcileClient = new BankClient(
    new ServiceClient("bank-test", h.url, { retries: 0 }),
  );
  const transfers = new BankTransfersService(
    repo,
    base,
    new SimulatorBankProvider(reconcileClient),
    new FixedRecipients(["u-finance"]),
  );
  const orders = new PaymentOrdersService(repo, base, new FakeSource());
  const worker = new PaymentRecoveryWorker(repo, orders, transfers, {
    enabled: false,
    baseBackoffMs: 10,
    maxBackoffMs: 50,
    maxAttempts: 5,
  });

  const summary = await worker.reconcileOnce();
  assert.equal(summary.transfersProcessed, 1);
  assert.equal(summary.manualEscalations, 0);

  const intents = await stored("bank-transfer-intents");
  assert.equal(intents[0].status, "SETTLED");
  assert.equal(intents[0].provider, "SIMULATOR");
  assert.equal(intents[0].recoveryStatus, "RECOVERED");

  // Replay terminal event / second worker pass creates 0 new transfers or outbox events
  const summary2 = await worker.reconcileOnce();
  assert.equal(summary2.transfersProcessed, 0);
  const outbox = await stored("outbox");
  assert.equal(outbox.length, 2); // 1 payment.order_created + 1 payment.settled
  assert.equal(
    outbox.filter((e) => e.event.type === "payment.settled").length,
    1,
  );
  assert.equal(h.simulator.snapshot().uniqueTransfers, 1);
});

test("Crash recovery: Payment receives SETTLED but dies before saving DB, recovery commits once", async (t) => {
  const box = await sandbox();
  const sim = await startSimulator(t, { delayMs: 0 });
  const bankClient = new BankClient(
    new ServiceClient("bank-test", `${sim.url}`, { retries: 0 }),
  );
  const service = await serve(
    new FakeSource(),
    bankClient,
    new FixedRecipients(["u-finance"]),
  );
  t.after(() => service.close().catch(() => {}));
  const order = await orderFor(service, "m-crash-before-db");
  await service.close();

  // Bank already committed the transfer for this order
  const preBank = await bankClient.transfer({
    idempotencyKey: `payment:${order.id}`,
    orderId: order.id,
    amountVnd: order.amountVnd,
  });
  assert.equal(preBank.status, "SETTLED");

  // Payment had persisted intent as PENDING right before crashing before DB save
  const repo = await storage();
  t.after(() => repo.onModuleDestroy());
  await repo.transact(["bank-transfer-intents"], (tables) => {
    tables["bank-transfer-intents"].push({
      id: randomUUID(),
      version: 1,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      organizationId: order.organizationId,
      orderId: order.id,
      transferId: null,
      idempotencyKey: `payment:${order.id}`,
      amountVnd: order.amountVnd,
      provider: "SIMULATOR",
      status: "PENDING",
      attempts: 1,
      reference: null,
      error: null,
      history: [
        {
          number: 1,
          actorId: approverActor.id,
          at: new Date().toISOString(),
          outcome: "SENDING",
        },
      ],
      recipientIds: ["u-finance"],
    });
  });

  const base = new BaseService(repo);
  const transfers = new BankTransfersService(
    repo,
    base,
    new SimulatorBankProvider(bankClient),
    new FixedRecipients(["u-finance"]),
  );
  const orders = new PaymentOrdersService(repo, base, new FakeSource());
  const worker = new PaymentRecoveryWorker(repo, orders, transfers, {
    enabled: false,
  });

  await worker.reconcileOnce();
  const intents = await stored("bank-transfer-intents");
  assert.equal(intents[0].status, "SETTLED");
  assert.equal(intents[0].transferId, preBank.transferId);
  assert.equal(sim.snapshot().uniqueTransfers, 1);
  const settledEvents = (await stored("outbox")).filter(
    (e) => e.event.type === "payment.settled",
  );
  assert.equal(settledEvents.length, 1);

  await box.drop();
});

test("Automatic reconciliation: exponential backoff, bounded retries, manual escalation (never FAILED), and stale lock recovery", async (t) => {
  const box = await sandbox();
  const service = await serve(new FakeSource());
  const order = await orderFor(service, "m-backoff");
  await service.close();

  const repo = await storage();
  t.after(() => repo.onModuleDestroy());
  const intentId = randomUUID();
  const now = 1_700_000_000_000;
  await repo.transact(["bank-transfer-intents"], (tables) => {
    tables["bank-transfer-intents"].push({
      id: intentId,
      version: 1,
      createdAt: new Date(now).toISOString(),
      updatedAt: new Date(now).toISOString(),
      organizationId: order.organizationId,
      orderId: order.id,
      transferId: null,
      idempotencyKey: `payment:${order.id}`,
      amountVnd: order.amountVnd,
      provider: "SIMULATOR",
      status: "PROCESSING",
      attempts: 1,
      reference: null,
      error: null,
      history: [],
      recipientIds: ["u-finance"],
      // Simulate worker died while holding stale lock
      recoveryLeaseOwner: "dead-worker",
      recoveryLeaseUntil: now + 5000,
    });
  });

  class AlwaysTimeoutProvider extends BankProvider {
    name = "SIMULATOR";
    async transfer() {
      throw new Error("BANK_UNREACHABLE");
    }
    async byIdempotencyKey() {
      throw new Error("BANK_UNREACHABLE");
    }
  }

  const base = new BaseService(repo);
  const transfers = new BankTransfersService(
    repo,
    base,
    new AlwaysTimeoutProvider(),
    new FixedRecipients(["u-finance"]),
  );
  const orders = new PaymentOrdersService(repo, base, new FakeSource());
  const worker = new PaymentRecoveryWorker(repo, orders, transfers, {
    enabled: false,
    baseBackoffMs: 100,
    maxBackoffMs: 1000,
    maxAttempts: 3,
    leaseMs: 1000,
  });

  // While lease is active (now + 1000 < now + 5000), worker skips it
  const skipped = await worker.reconcileOnce(now + 1000);
  assert.equal(skipped.transfersProcessed, 0);

  // Once stale lock expires (now + 6000 > now + 5000), worker recovers stale lock
  const pass1 = await worker.reconcileOnce(now + 6000);
  assert.equal(pass1.transfersProcessed, 1);
  let [row] = await stored("bank-transfer-intents");
  assert.equal(row.recoveryAttempts, 1);
  assert.equal(row.recoveryStatus, "RETRYING");
  assert.equal(Date.parse(row.nextRetryAt), now + 6100); // +100ms

  // Too early for backoff
  const tooEarly = await worker.reconcileOnce(now + 6050);
  assert.equal(tooEarly.transfersProcessed, 0);

  // Attempt 2 -> backoff 200ms
  await worker.reconcileOnce(now + 6100);
  [row] = await stored("bank-transfer-intents");
  assert.equal(row.recoveryAttempts, 2);
  assert.equal(Date.parse(row.nextRetryAt), now + 6300); // +200ms

  // Attempt 3 -> hits maxAttempts=3 -> MANUAL_RECONCILIATION_REQUIRED, status NEVER marked FAILED
  const pass3 = await worker.reconcileOnce(now + 6300);
  assert.equal(pass3.manualEscalations, 1);
  [row] = await stored("bank-transfer-intents");
  assert.equal(row.recoveryAttempts, 3);
  assert.equal(row.recoveryStatus, "MANUAL_RECONCILIATION_REQUIRED");
  assert.equal(row.manualReconciliationRequired, true);
  assert.equal(row.status, "PROCESSING");

  // Subsequent passes do not retry manual-reconciliation items
  const pass4 = await worker.reconcileOnce(now + 100_000);
  assert.equal(pass4.transfersProcessed, 0);

  await box.drop();
});

test("Concurrent reconciliation workers process each intent only once", async (t) => {
  const box = await sandbox();
  const sim = await startSimulator(t, { delayMs: 0 });
  const bankClient = new BankClient(
    new ServiceClient("bank-test", `${sim.url}`, { retries: 0 }),
  );
  const service = await serve(
    new FakeSource(),
    bankClient,
    new FixedRecipients(["u-finance"]),
  );
  t.after(() => service.close().catch(() => {}));
  const order = await orderFor(service, "m-concurrent-reconcile");
  await service.close();

  const repo = await storage();
  t.after(() => repo.onModuleDestroy());
  await repo.transact(["bank-transfer-intents"], (tables) => {
    tables["bank-transfer-intents"].push({
      id: randomUUID(),
      version: 1,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      organizationId: order.organizationId,
      orderId: order.id,
      transferId: null,
      idempotencyKey: `payment:${order.id}`,
      amountVnd: order.amountVnd,
      provider: "SIMULATOR",
      status: "PENDING",
      attempts: 0,
      reference: null,
      error: null,
      history: [],
      recipientIds: ["u-finance"],
    });
  });

  const base = new BaseService(repo);
  const transfers = new BankTransfersService(
    repo,
    base,
    new SimulatorBankProvider(bankClient),
    new FixedRecipients(["u-finance"]),
  );
  const orders = new PaymentOrdersService(repo, base, new FakeSource());
  const w1 = new PaymentRecoveryWorker(repo, orders, transfers, {
    enabled: false,
  });
  const w2 = new PaymentRecoveryWorker(repo, orders, transfers, {
    enabled: false,
  });

  const [r1, r2] = await Promise.all([w1.reconcileOnce(), w2.reconcileOnce()]);
  assert.equal(r1.transfersProcessed + r2.transfersProcessed, 1);
  assert.equal(sim.snapshot().uniqueTransfers, 1);
  const settledEvents = (await stored("outbox")).filter(
    (e) => e.event.type === "payment.settled",
  );
  assert.equal(settledEvents.length, 1);

  await box.drop();
});

test("Automatic reconciliation recovers CONFIRMATION_PENDING and CANCELLATION_PENDING reservations without user JWT", async (t) => {
  const box = await sandbox();
  const prevUrl = process.env.EXECUTION_URL;
  const prevKey = process.env.EXECUTION_PAYMENT_KEY;
  const stateById = new Map();
  const execUrl = await mockExecutionServer(t, (req, body) => {
    assert.equal(req.headers.authorization, undefined);
    assert.equal(
      req.headers["x-payment-key"],
      "test-payment-key-at-least-32-bytes-long",
    );
    const match = req.url.match(/\/payment-reservations\/([^/]+)(\/.*)?$/);
    const resId = match[1];
    const suffix = match[2] ?? "";
    const row = stateById.get(resId);
    if (!row) return { status: 404, data: { code: "NOT_FOUND" } };
    if (req.method === "GET") return { status: 200, data: row };
    if (suffix === "/confirmation") {
      row.state = "CONFIRMED";
      row.orderId = body.orderId;
      return { status: 200, data: row };
    }
    if (suffix === "/cancellation") {
      row.state = "CANCELLED";
      return { status: 200, data: row };
    }
    return { status: 400, data: { code: "UNEXPECTED" } };
  });
  process.env.EXECUTION_URL = execUrl;
  process.env.EXECUTION_PAYMENT_KEY = "test-payment-key-at-least-32-bytes-long";
  t.after(() => {
    if (prevUrl === undefined) delete process.env.EXECUTION_URL;
    else process.env.EXECUTION_URL = prevUrl;
    if (prevKey === undefined) delete process.env.EXECUTION_PAYMENT_KEY;
    else process.env.EXECUTION_PAYMENT_KEY = prevKey;
  });

  const service = await serve(new FakeSource());
  const order = await orderFor(service, "m-res-confirm");
  await service.close();

  const repo = await storage();
  t.after(() => repo.onModuleDestroy());
  const resConfirmId = randomUUID();
  const resCancelId = randomUUID();
  const evalId = randomUUID();
  const hash = "a".repeat(64);
  stateById.set(resConfirmId, {
    reservationId: resConfirmId,
    milestoneId: "m-res-confirm",
    contractId: order.contractId,
    evaluationId: evalId,
    decisionSha256: hash,
    payableVnd: order.amountVnd,
    state: "RESERVED",
    milestoneStatus: "COMPLETED",
  });
  stateById.set(resCancelId, {
    reservationId: resCancelId,
    milestoneId: "m-res-cancel",
    contractId: order.contractId,
    evaluationId: evalId,
    decisionSha256: hash,
    payableVnd: order.amountVnd,
    state: "RESERVED",
    milestoneStatus: "COMPLETED",
  });

  await repo.transact(["payment-reservation-intents"], (tables) => {
    tables["payment-reservation-intents"].push(
      {
        id: resConfirmId,
        reservationId: resConfirmId,
        version: 1,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        milestoneId: "m-res-confirm",
        contractId: order.contractId,
        organizationId: order.organizationId,
        createdBy: actor.id,
        decisionReference: {
          evaluationId: evalId,
          decisionSha256: hash,
          payableVnd: order.amountVnd,
        },
        decision: "RELEASE",
        factsSha256: hash,
        members: order.members,
        idempotencyKeyHash: hash,
        state: "CONFIRMATION_PENDING",
        orderId: order.id,
      },
      {
        id: resCancelId,
        reservationId: resCancelId,
        version: 1,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        milestoneId: "m-res-cancel",
        contractId: order.contractId,
        organizationId: order.organizationId,
        createdBy: actor.id,
        decisionReference: {
          evaluationId: evalId,
          decisionSha256: hash,
          payableVnd: order.amountVnd,
        },
        decision: "RELEASE",
        factsSha256: hash,
        members: order.members,
        idempotencyKeyHash: hash,
        state: "CANCELLATION_PENDING",
      },
    );
  });

  const base = new BaseService(repo);
  const transfers = new BankTransfersService(
    repo,
    base,
    new SimulatorBankProvider(new BankClient()),
    new FixedRecipients(["u-finance"]),
  );
  const orders = new PaymentOrdersService(repo, base, new FakeSource());
  const worker = new PaymentRecoveryWorker(repo, orders, transfers, {
    enabled: false,
  });

  const summary = await worker.reconcileOnce();
  assert.equal(summary.reservationsProcessed, 2);
  assert.equal(summary.manualEscalations, 0);

  const intents = await stored("payment-reservation-intents");
  assert.equal(intents.find((r) => r.id === resConfirmId).state, "CONFIRMED");
  assert.equal(intents.find((r) => r.id === resCancelId).state, "CANCELLED");

  await box.drop();
});

test("Tenant isolation: recovery refuses cross-org order mismatch and Org B cannot access Org A transfer", async (t) => {
  const box = await sandbox();
  const sim = await startSimulator(t);
  const bankClient = new BankClient(
    new ServiceClient("bank-test", `${sim.url}`, { retries: 0 }),
  );
  const service = await serve(
    new FakeSource(),
    bankClient,
    new FixedRecipients(["u-finance"]),
  );
  t.after(() => service.close().catch(() => {}));
  const order = await orderFor(service, "m-tenant-iso");
  const orgBApprover = {
    ...approverActor,
    id: "u-org-b",
    organizationId: "org-other",
  };
  const crossGet = await service.call(
    `/payment-orders/${order.id}/bank-transfers`,
    { as: orgBApprover },
  );
  assert.equal(crossGet.status, 404);
  await service.close();

  const repo = await storage();
  t.after(() => repo.onModuleDestroy());
  await repo.transact(["bank-transfer-intents"], (tables) => {
    tables["bank-transfer-intents"].push({
      id: randomUUID(),
      version: 1,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      organizationId: "org-other",
      orderId: order.id,
      transferId: null,
      idempotencyKey: `payment:${order.id}`,
      amountVnd: order.amountVnd,
      provider: "SIMULATOR",
      status: "PENDING",
      attempts: 0,
      reference: null,
      error: null,
      history: [],
      recipientIds: ["u-org-b"],
    });
  });

  const base = new BaseService(repo);
  const transfers = new BankTransfersService(
    repo,
    base,
    new SimulatorBankProvider(bankClient),
    new FixedRecipients(["u-org-b"]),
  );
  const orders = new PaymentOrdersService(repo, base, new FakeSource());
  const worker = new PaymentRecoveryWorker(repo, orders, transfers, {
    enabled: false,
    maxAttempts: 1,
  });

  const summary = await worker.reconcileOnce();
  assert.equal(summary.manualEscalations, 1);
  assert.equal(sim.snapshot().uniqueTransfers, 0);

  await box.drop();
});

test(
  "PostgreSQL Bank Simulator persists transfers across simulator restart and enforces unique constraints",
  needsDb,
  async (t) => {
    const schema = `bank_sim_${randomBytes(6).toString("hex")}`;
    t.after(async () => {
      const client = new pg.Client({ connectionString: databaseUrl });
      await client.connect();
      await client.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      await client.end();
    });

    const repo1 = new PostgresBankSimulatorRepository({
      connectionString: databaseUrl,
      schema,
    });
    const sim1 = await startSimulator(t, { delayMs: 60 }, repo1);
    const client1 = new BankClient(
      new ServiceClient("bank-pg-1", `${sim1.url}`, {
        timeoutMs: 15,
        retries: 0,
      }),
    );

    // Timeout during processing; simulator 1 commits PROCESSING row to PostgreSQL
    await assert.rejects(() =>
      client1.transfer({
        idempotencyKey: "pg-restart-key",
        orderId: "pg-restart-order",
        amountVnd: "500000",
      }),
    );

    // Kill simulator 1 before delay finishes
    await sim1.close();
    await new Promise((r) => setTimeout(r, 80));

    // Start simulator 2 on the same PostgreSQL schema
    const repo2 = new PostgresBankSimulatorRepository({
      connectionString: databaseUrl,
      schema,
    });
    const sim2 = await startSimulator(t, { delayMs: 60 }, repo2);
    const client2 = new BankClient(
      new ServiceClient("bank-pg-2", `${sim2.url}`, { retries: 0 }),
    );

    const lookedUp = await client2.byIdempotencyKey("pg-restart-key");
    assert.equal(lookedUp.status, "SETTLED");
    assert.equal(lookedUp.amountVnd, "500000");

    // Replay with same key/body returns same transferId
    const replayed = await client2.transfer({
      idempotencyKey: "pg-restart-key",
      orderId: "pg-restart-order",
      amountVnd: "500000",
    });
    assert.equal(replayed.transferId, lookedUp.transferId);
    assert.equal(replayed.replayed, true);

    // Same key with different body is rejected with 409
    const diffBodyRes = await fetch(`${sim2.url}/api/v1/transfers`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "idempotency-key": "pg-restart-key",
      },
      body: JSON.stringify({
        orderId: "pg-restart-order",
        amountVnd: "999999",
      }),
    });
    assert.equal(diffBodyRes.status, 409);
    assert.equal((await diffBodyRes.json()).code, "IDEMPOTENCY_KEY_REUSED");

    const stats = await sim2.snapshotAsync();
    assert.equal(stats.uniqueTransfers, 1);
  },
);
