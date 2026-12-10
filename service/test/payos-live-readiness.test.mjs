import "reflect-metadata";
import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import beneficiaryModule from "../dist/payment-orders/beneficiary-snapshot.js";
import guardModule from "../dist/bank-simulator/live-payout-guard.js";
import appModule from "../dist/app.js";

const {
  ConfiguredBeneficiaryDirectory,
  UnavailableBeneficiaryDirectory,
  buildBeneficiarySnapshot,
  maskAccountNumber,
} = beneficiaryModule;
const {
  assertLivePayoutEnabled,
  assertNonDemoLivePayout,
  assertSourceOfFundsAuthorized,
  assertTransactionLimit,
  reserveDailyPayoutLimitInTables,
  LIVE_PAYOUT_DAILY_USAGE,
} = guardModule;
const { defaultBeneficiaryDirectory } = appModule;

function sampleOrder(overrides = {}) {
  return {
    id: "11111111-1111-4111-8111-111111111111",
    version: 1,
    createdAt: "2026-12-09T02:00:00Z",
    updatedAt: "2026-12-09T02:00:00Z",
    organizationId: "B010",
    supplierId: "S015",
    createdBy: "u-fin-1",
    members: [],
    contractId: "B010-2026-9999",
    milestoneId: "B010-2026-9999:1",
    amountVnd: "2000",
    decision: {
      evaluationId: "22222222-2222-4222-8222-222222222222",
      decision: "RELEASE",
      decisionSha256: "a".repeat(64),
    },
    status: "APPROVED",
    ...overrides,
  };
}

const realActor = {
  id: "u-fin-1",
  email: "finance@novaan.vn",
  role: "FINANCE_APPROVER",
  organizationId: "B010",
  permissions: ["payments:transfer"],
};

test("ConfiguredBeneficiaryDirectory fails closed when registry file is missing or unverified", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "tv5-ben-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const missingDir = new ConfiguredBeneficiaryDirectory(
    join(dir, "missing.json"),
  );
  assert.equal(await missingDir.resolveForOrder(sampleOrder()), null);
  assert.throws(
    () => buildBeneficiarySnapshot(sampleOrder(), null),
    /BENEFICIARY_VERIFICATION_MISSING/,
  );

  const regPath = join(dir, "beneficiaries.json");
  writeFileSync(
    regPath,
    JSON.stringify([
      {
        beneficiaryOrganizationId: "S015",
        bankBin: "970422",
        bankAccountNumber: "0123456789",
        verifiedAccountHolderName: "PHU MINH TECH",
        verificationStatus: "PENDING",
        verificationSource: "manual-kyb",
        verifiedAt: "2026-12-09T00:00:00Z",
      },
    ]),
  );
  const pendingDir = new ConfiguredBeneficiaryDirectory(regPath);
  assert.equal(await pendingDir.resolveForOrder(sampleOrder()), null);
  assert.ok(
    defaultBeneficiaryDirectory({}) instanceof UnavailableBeneficiaryDirectory,
  );
});

test("ConfiguredBeneficiaryDirectory resolves verified supplier and rejects buyer self-payout", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "tv5-ben-ok-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const regPath = join(dir, "beneficiaries.json");
  writeFileSync(
    regPath,
    JSON.stringify([
      {
        beneficiaryOrganizationId: "S015",
        bankBin: "970422",
        bankAccountNumber: "0123456789",
        verifiedAccountHolderName: "PHU MINH TECH",
        verificationStatus: "VERIFIED",
        verificationSource: "kyb-registry",
        verifiedAt: "2026-12-09T00:00:00Z",
        isDemo: false,
      },
      {
        beneficiaryOrganizationId: "B010",
        bankBin: "970422",
        bankAccountNumber: "9999888877",
        verifiedAccountHolderName: "NOVA AN",
        verificationStatus: "VERIFIED",
        verificationSource: "kyb-registry",
        verifiedAt: "2026-12-09T00:00:00Z",
      },
    ]),
    { mode: 0o600 },
  );
  const registry = new ConfiguredBeneficiaryDirectory(regPath);
  const resolved = await registry.resolveForOrder(sampleOrder());
  assert.ok(resolved);
  const snap = buildBeneficiarySnapshot(sampleOrder(), resolved);
  assert.equal(snap.maskedAccountNumber, "******6789");
  assert.equal(maskAccountNumber("1234"), "****");

  // Group/world-writable registry file fails closed
  chmodSync(regPath, 0o666);
  assert.equal(await registry.resolveForOrder(sampleOrder()), null);
  chmodSync(regPath, 0o600);

  const selfOrder = sampleOrder({ supplierId: "B010" });
  const selfBen = await registry.resolveForOrder(selfOrder);
  assert.throws(
    () => buildBeneficiarySnapshot(selfOrder, selfBen),
    /BENEFICIARY_ORG_MISMATCH/,
  );
});

test("assertSourceOfFundsAuthorized enforces org, payOS account, and approver allowlist", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "tv5-funds-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "funding.json");
  writeFileSync(
    file,
    JSON.stringify([
      {
        organizationId: "B010",
        provider: "PAYOS",
        payoutAccountId: "client-live-1",
        allowedApproverIds: ["u-fin-1"],
        status: "ACTIVE",
      },
    ]),
    { mode: 0o600 },
  );

  // Mandatory even without any toggle flag -> 503
  assert.throws(
    () => assertSourceOfFundsAuthorized(realActor, sampleOrder(), {}),
    /SOURCE_OF_FUNDS_NOT_CONFIGURED/,
  );

  // Group/world-writable funding file fails closed -> 503
  chmodSync(file, 0o666);
  assert.throws(
    () =>
      assertSourceOfFundsAuthorized(realActor, sampleOrder(), {
        FUNDING_SOURCES_FILE: file,
        PAYOS_CLIENT_ID: "client-live-1",
      }),
    /SOURCE_OF_FUNDS_FILE_PERMISSIONS_UNSAFE/,
  );
  chmodSync(file, 0o600);

  // Authorized org & approver -> pass
  assert.doesNotThrow(() =>
    assertSourceOfFundsAuthorized(realActor, sampleOrder(), {
      FUNDING_SOURCES_FILE: file,
      PAYOS_CLIENT_ID: "client-live-1",
    }),
  );

  // Unauthorized org -> 403
  assert.throws(
    () =>
      assertSourceOfFundsAuthorized(
        realActor,
        sampleOrder({ organizationId: "B999" }),
        {
          FUNDING_SOURCES_FILE: file,
          PAYOS_CLIENT_ID: "client-live-1",
        },
      ),
    /SOURCE_ACCOUNT_NOT_AUTHORIZED/,
  );

  // Unauthorized finance approver -> 403
  assert.throws(
    () =>
      assertSourceOfFundsAuthorized(
        { ...realActor, id: "u-fin-other" },
        sampleOrder(),
        {
          FUNDING_SOURCES_FILE: file,
          PAYOS_CLIENT_ID: "client-live-1",
        },
      ),
    /APPROVER_NOT_AUTHORIZED_FOR_SOURCE/,
  );
});

test("Live payout guards enforce disabled flag, missing credentials, demo rejection, and limits", () => {
  assert.throws(
    () => assertLivePayoutEnabled({ LIVE_PAYOUT_ENABLED: "false" }),
    /LIVE_PAYOUT_DISABLED/,
  );
  assert.throws(
    () =>
      assertLivePayoutEnabled({
        LIVE_PAYOUT_ENABLED: "true",
        BANK_PROVIDER: "PAYOS",
      }),
    /PAYOS_CREDENTIALS_MISSING/,
  );
  const limits = assertLivePayoutEnabled({
    LIVE_PAYOUT_ENABLED: "true",
    BANK_PROVIDER: "PAYOS",
    PAYOS_CLIENT_ID: "cid",
    PAYOS_API_KEY: "key",
    PAYOS_CHECKSUM_KEY: "chk",
    LIVE_PAYOUT_MAX_AMOUNT_VND: "10000",
    LIVE_PAYOUT_DAILY_LIMIT_VND: "20000",
  });
  assert.throws(
    () => assertTransactionLimit("10001", limits),
    /PAYOUT_AMOUNT_LIMIT_EXCEEDED/,
  );

  const tables = { [LIVE_PAYOUT_DAILY_USAGE]: [] };
  reserveDailyPayoutLimitInTables(
    tables,
    "B010",
    "15000",
    limits.dailyLimitVnd,
    "2026-12-09T02:00:00Z",
  );
  assert.throws(
    () =>
      reserveDailyPayoutLimitInTables(
        tables,
        "B010",
        "6000",
        limits.dailyLimitVnd,
        "2026-12-09T02:05:00Z",
      ),
    /DAILY_PAYOUT_LIMIT_EXCEEDED/,
  );

  assert.throws(
    () =>
      assertNonDemoLivePayout(
        realActor,
        sampleOrder(),
        { isDemo: false },
        { DEMO_LOGIN: "true" },
      ),
    /DEMO_MODE_LIVE_PAYOUT_FORBIDDEN/,
  );
});

test("ConfiguredBeneficiaryDirectory resolves supplierId via caller Bearer token when order.supplierId is omitted", async () => {
  const { createServer } = await import("node:http");
  const { chmodSync, mkdtempSync, rmSync, writeFileSync } =
    await import("node:fs");
  const { join } = await import("node:path");
  const { tmpdir } = await import("node:os");
  const { ConfiguredBeneficiaryDirectory } =
    await import("../dist/payment-orders/beneficiary-snapshot.js");

  const dir = mkdtempSync(join(tmpdir(), "tv5-ben-reg-"));
  const regPath = join(dir, "beneficiaries.json");
  writeFileSync(
    regPath,
    JSON.stringify([
      {
        beneficiaryOrganizationId: "S015",
        bankBin: "970422",
        bankAccountNumber: "00001362",
        verifiedAccountHolderName: "TEST HOLDER",
        verificationStatus: "VERIFIED",
        verificationSource: "PAYOS_SIGNED_PAYOUT_LOOKUP",
        verifiedAt: "2026-12-09T00:00:00.000Z",
        isDemo: false,
      },
    ]),
    { mode: 0o600 },
  );
  chmodSync(regPath, 0o600);

  const server = createServer((req, res) => {
    if (req.headers.authorization === "Bearer caller-jwt") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          data: { contract: { supplier: { id: "S015" } } },
        }),
      );
      return;
    }
    res.writeHead(401, { "content-type": "application/json" });
    res.end(JSON.stringify({ code: "AUTHENTICATION_REQUIRED" }));
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;

  try {
    const directory = new ConfiguredBeneficiaryDirectory(
      regPath,
      `http://127.0.0.1:${port}`,
      "internal-key",
    );
    const orderWithoutSupplier = { ...sampleOrder(), supplierId: undefined };

    assert.equal(await directory.resolveForOrder(orderWithoutSupplier), null);

    const resolved = await directory.resolveForOrder(
      orderWithoutSupplier,
      "caller-jwt",
    );
    assert.equal(resolved?.beneficiaryOrganizationId, "S015");
    assert.equal(resolved?.verificationStatus, "VERIFIED");
  } finally {
    await new Promise((resolve) => server.close(resolve));
    rmSync(dir, { recursive: true, force: true });
  }
});

test("PayOSClient retains sanitized diagnostics for error 605 without exposing secrets", async () => {
  const { createServer } = await import("node:http");
  const { PayOSClient } =
    await import("../dist/bank-simulator/payos-client.js");

  const server = createServer((req, res) => {
    res.writeHead(200, {
      "content-type": "application/json",
      "x-request-id": "payos-req-605-trace",
    });
    res.end(
      JSON.stringify({
        code: "605",
        desc: "Channel or payout validation error",
      }),
    );
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;

  try {
    const client = new PayOSClient({
      baseUrl: `http://127.0.0.1:${port}`,
      clientId: "secret-client-id",
      apiKey: "secret-api-key",
      checksumKey: "secret-checksum-key",
      timeoutMs: 2000,
    });

    await assert.rejects(
      () =>
        client.createPayout(
          {
            referenceId: "scw_test605",
            amount: 2000,
            description: "SCW TEST 605",
            toBin: "970422",
            toAccountNumber: "999988881362",
          },
          "payment:test-605",
        ),
      (err) => {
        const body = err.getResponse();
        assert.equal(body.message, "PAYOS_ERROR_605");
        assert.equal(body.httpStatus, 200);
        assert.equal(body.payosCode, "605");
        assert.equal(body.payosDesc, "Channel or payout validation error");
        assert.equal(body.providerRequestId, "payos-req-605-trace");
        assert.equal(body.errorCategory, "INVALID_PROVIDER_IDEMPOTENCY_KEY");
        const serialized = JSON.stringify(body);
        assert.equal(serialized.includes("secret-"), false);
        assert.equal(serialized.includes("999988881362"), false);
        return true;
      },
    );
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test.skip("PayOSBankProvider validates UUID v4 providerIdempotencyKey and BankTransfersService persists, reuses, and recovers rejected intents", async () => {
  const { createServer } = await import("node:http");
  const { mkdtempSync, rmSync } = await import("node:fs");
  const { join } = await import("node:path");
  const { tmpdir } = await import("node:os");
  const { BaseService, Repository } = await import("@sc/nest-common");
  const { PayOSClient } =
    await import("../dist/bank-simulator/payos-client.js");
  const { PayOSBankProvider, isValidPayOSIdempotencyKey } =
    await import("../dist/bank-simulator/payos-provider.js");
  const { signPayOSData } =
    await import("../dist/bank-simulator/payos-signature.js");
  const { BankTransfersService } =
    await import("../dist/bank-simulator/bank-transfers.service.js");
  const { BANK_TRANSFER_INTENTS } =
    await import("../dist/bank-simulator/transfer-intent.js");
  const { PAYMENT_ORDERS } =
    await import("../dist/payment-orders/payment-order.js");
  const { PAYMENT_RESERVATION_INTENTS } =
    await import("../dist/payment-orders/reservation-intent.js");

  const seenKeys = [];
  const server = createServer((req, res) => {
    if (req.method === "POST" && req.url === "/v1/payouts") {
      seenKeys.push(req.headers["x-idempotency-key"]);
      let raw = "";
      req.on("data", (c) => (raw += c));
      req.on("end", () => {
        const body = JSON.parse(raw || "{}");
        const refId = body.referenceId || "scw_orderuuid1";
        const data = {
          id: "batch_uuid_ok",
          referenceId: refId,
          approvalState: "COMPLETED",
          transactions: [
            {
              id: "txn_uuid_ok",
              referenceId: refId,
              amount: 2000,
              toBin: "970422",
              toAccountNumber: "00001362",
              state: "SUCCEEDED",
              reference: "FT_UUID_OK",
            },
          ],
        };
        res.writeHead(200, {
          "content-type": "application/json",
          "x-signature": signPayOSData(data, "test-checksum"),
        });
        res.end(JSON.stringify({ code: "00", desc: "success", data }));
      });
      return;
    }
    if (
      req.method === "GET" &&
      req.url?.startsWith("/v1/payouts?referenceId=")
    ) {
      const data = { payouts: [] };
      res.writeHead(200, {
        "content-type": "application/json",
        "x-signature": signPayOSData(data, "test-checksum"),
      });
      res.end(JSON.stringify({ code: "00", desc: "success", data }));
      return;
    }
    res.writeHead(404).end();
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  const dir = mkdtempSync(join(tmpdir(), "tv5-idem-recover-"));

  const prevEnv = {
    BANK_PROVIDER: process.env.BANK_PROVIDER,
    LIVE_PAYOUT_ENABLED: process.env.LIVE_PAYOUT_ENABLED,
    DEMO_LOGIN: process.env.DEMO_LOGIN,
    PAYOS_CLIENT_ID: process.env.PAYOS_CLIENT_ID,
    PAYOS_API_KEY: process.env.PAYOS_API_KEY,
    PAYOS_CHECKSUM_KEY: process.env.PAYOS_CHECKSUM_KEY,
    LIVE_PAYOUT_MAX_AMOUNT_VND: process.env.LIVE_PAYOUT_MAX_AMOUNT_VND,
    LIVE_PAYOUT_DAILY_LIMIT_VND: process.env.LIVE_PAYOUT_DAILY_LIMIT_VND,
    FUNDING_SOURCES_FILE: process.env.FUNDING_SOURCES_FILE,
  };

  try {
    const client = new PayOSClient({
      baseUrl: `http://127.0.0.1:${port}`,
      clientId: "cid",
      apiKey: "akey",
      checksumKey: "test-checksum",
      timeoutMs: 2000,
    });
    const provider = new PayOSBankProvider(client);

    // 1. Invalid providerIdempotencyKey is rejected before HTTP call
    await assert.rejects(
      () =>
        provider.transfer({
          idempotencyKey: "payment:order-1",
          providerIdempotencyKey: "payment:order-1",
          orderId: "order-1",
          amountVnd: "2000",
          referenceId: "scw_order1",
          description: "SCW TEST",
          toBin: "970422",
          toAccountNumber: "00001362",
        }),
      /PAYOS_INVALID_IDEMPOTENCY_KEY/,
    );
    assert.equal(seenKeys.length, 0);

    // 2. Valid UUID v4 providerIdempotencyKey succeeds and is sent as x-idempotency-key
    const fixedUuid = "550e8400-e29b-41d4-a716-446655440000";
    assert.equal(isValidPayOSIdempotencyKey(fixedUuid), true);
    const res = await provider.transfer({
      idempotencyKey: "payment:order-uuid-1",
      providerIdempotencyKey: fixedUuid,
      orderId: "order-uuid-1",
      amountVnd: "2000",
      referenceId: "scw_orderuuid1",
      description: "SCW TEST",
      toBin: "970422",
      toAccountNumber: "00001362",
    });
    assert.equal(res.status, "SETTLED");
    assert.deepEqual(seenKeys, [fixedUuid]);

    // 3. Audited recovery for existing 605 rejected intent preserves original key & assigns UUID v4
    const repo = new Repository(join(dir, "db.json"));
    const base = new BaseService(repo);
    const orderId = "cc34c332-622a-4dc1-9c59-670687bc978d";
    await repo.transact(
      [PAYMENT_ORDERS, PAYMENT_RESERVATION_INTENTS, BANK_TRANSFER_INTENTS],
      (tables) => {
        tables[PAYMENT_ORDERS].push({
          id: orderId,
          version: 1,
          createdAt: "2026-12-09T03:00:00Z",
          updatedAt: "2026-12-09T03:00:00Z",
          organizationId: "B010",
          createdBy: "u-novaan-finance",
          members: [],
          contractId: "B010-2026-0001",
          milestoneId: "B010-2026-0001:1",
          amountVnd: "2000",
          decision: {
            evaluationId: "b83f507f-3350-4d91-a4fc-1881f0559e38",
            decision: "RELEASE",
            decisionSha256: "a".repeat(64),
          },
          status: "APPROVED",
        });
        tables[PAYMENT_RESERVATION_INTENTS].push({
          id: "res-1",
          version: 1,
          createdAt: "2026-12-09T03:00:00Z",
          updatedAt: "2026-12-09T03:00:00Z",
          organizationId: "B010",
          orderId,
          milestoneId: "B010-2026-0001:1",
          state: "CONFIRMED",
        });
        tables[BANK_TRANSFER_INTENTS].push({
          id: "082fa6a5-639a-48d7-aea7-1017d7498ec1",
          version: 1,
          createdAt: "2026-12-09T03:22:45Z",
          updatedAt: "2026-12-09T03:23:12Z",
          organizationId: "B010",
          orderId,
          transferId: null,
          idempotencyKey: `payment:${orderId}`,
          amountVnd: "2000",
          provider: "PAYOS",
          referenceId: "scw_cc34c332622a4dc19c59670687bc978d",
          beneficiarySnapshot: {
            paymentOrderId: orderId,
            contractId: "B010-2026-0001",
            milestoneId: "B010-2026-0001:1",
            decisionEvaluationId: "b83f507f-3350-4d91-a4fc-1881f0559e38",
            approvedAmountVnd: "2000",
            beneficiaryOrganizationId: "S015",
            bankBin: "970422",
            bankAccountNumber: "00001362",
            maskedAccountNumber: "********1362",
            verifiedAccountHolderName: "NGUYEN TRONG TRUONG",
            verificationStatus: "VERIFIED",
            verificationSource: "PAYOS_SIGNED_PAYOUT_LOOKUP",
            verifiedAt: "2026-12-09T02:54:04.002Z",
            isDemo: false,
          },
          requestPayload: {
            referenceId: "scw_cc34c332622a4dc19c59670687bc978d",
            amount: 2000,
            description: "SCW B010-2026-0001:1",
            toBin: "970422",
            toAccountNumber: "00001362",
          },
          status: "PENDING",
          attempts: 1,
          reference: null,
          error: "PAYOS_ERROR_605",
          history: [
            {
              number: 1,
              actorId: "u-novaan-finance",
              at: "2026-12-09T03:22:45Z",
              outcome: "PAYOS_ERROR_605",
            },
          ],
          recoveryStatus: "MANUAL_RECONCILIATION_REQUIRED",
          manualReconciliationRequired: true,
        });
      },
    );

    const svc = new BankTransfersService(repo, base, provider, {
      resolve: async () => ["u-novaan-finance"],
    });

    await assert.rejects(
      () =>
        svc.recoverRejectedPayosIntent(orderId, realActor, {
          confirmNoProviderPayout: false,
        }),
      /EXPLICIT_CONFIRMATION_REQUIRED/,
    );

    const recoveredView = await svc.recoverRejectedPayosIntent(
      orderId,
      realActor,
      { confirmNoProviderPayout: true },
    );
    assert.equal(recoveredView.status, "PENDING");
    assert.equal(recoveredView.recoveryStatus, "IDLE");
    assert.equal(recoveredView.manualReconciliationRequired, false);
    assert.equal("providerIdempotencyKey" in recoveredView, false);

    const stored = (await repo.list(BANK_TRANSFER_INTENTS))[0];
    assert.equal(stored.idempotencyKey, `payment:${orderId}`);
    assert.equal(stored.referenceId, "scw_cc34c332622a4dc19c59670687bc978d");
    assert.equal(
      isValidPayOSIdempotencyKey(stored.providerIdempotencyKey),
      true,
    );
    assert.equal(stored.recoveredDispatchAuthorized, true);
    assert.equal(stored.history.length, 2);
    assert.equal(
      stored.history[1].outcome,
      "RECOVERED_PROVIDER_IDEMPOTENCY_KEY",
    );

    // 4. Controlled one-time recovered dispatch:
    //    - PaymentRecoveryWorker (system actor) CANNOT initiate recovered dispatch
    //    - Unauthorized actor CANNOT initiate recovered dispatch
    //    - Authorized FINANCE_APPROVER dispatches ONCE with persisted UUID v4, consumes flag, does NOT double-charge daily limit
    const { recoverySystemActor } =
      await import("../dist/payment-orders/reservation-intent.js");
    const { LIVE_PAYOUT_DAILY_USAGE } =
      await import("../dist/bank-simulator/live-payout-guard.js");
    const { writeFileSync: writeF, chmodSync: chmodF } =
      await import("node:fs");
    const benPath = join(dir, "ben.json");
    const fundPath = join(dir, "fund.json");
    writeF(
      benPath,
      JSON.stringify([
        {
          beneficiaryOrganizationId: "S015",
          bankBin: "970422",
          bankAccountNumber: "00001362",
          verifiedAccountHolderName: "NGUYEN TRONG TRUONG",
          verificationStatus: "VERIFIED",
          verificationSource: "PAYOS_SIGNED_PAYOUT_LOOKUP",
          verifiedAt: "2026-12-09T02:54:04.002Z",
          isDemo: false,
        },
      ]),
      { mode: 0o600 },
    );
    chmodF(benPath, 0o600);
    writeF(
      fundPath,
      JSON.stringify([
        {
          organizationId: "B010",
          provider: "PAYOS",
          payoutAccountId: "cid",
          allowedApproverIds: [realActor.id],
          status: "ACTIVE",
        },
      ]),
      { mode: 0o600 },
    );
    chmodF(fundPath, 0o600);

    // Seed existing 2000 VND daily usage (already at 2000 limit!)
    await repo.transact([LIVE_PAYOUT_DAILY_USAGE], (tables) => {
      tables[LIVE_PAYOUT_DAILY_USAGE].push({
        id: `B010:${new Date().toISOString().slice(0, 10)}`,
        version: 1,
        createdAt: "2026-12-09T03:22:45Z",
        updatedAt: "2026-12-09T03:22:45Z",
        organizationId: "B010",
        dateUtc: new Date().toISOString().slice(0, 10),
        totalAmountVnd: "2000",
      });
    });

    process.env.BANK_PROVIDER = "PAYOS";
    process.env.LIVE_PAYOUT_ENABLED = "true";
    process.env.DEMO_LOGIN = "false";
    process.env.PAYOS_CLIENT_ID = "cid";
    process.env.PAYOS_API_KEY = "akey";
    process.env.PAYOS_CHECKSUM_KEY = "test-checksum";
    process.env.LIVE_PAYOUT_MAX_AMOUNT_VND = "2000";
    process.env.LIVE_PAYOUT_DAILY_LIMIT_VND = "2000";
    process.env.FUNDING_SOURCES_FILE = fundPath;

    const { ConfiguredBeneficiaryDirectory } =
      await import("../dist/payment-orders/beneficiary-snapshot.js");
    const dirSvc = new BankTransfersService(
      repo,
      base,
      provider,
      { resolve: async () => [realActor.id] },
      new ConfiguredBeneficiaryDirectory(benPath),
    );
    // Attach supplierId on order in memory test (or mock execution)
    await repo.transact([PAYMENT_ORDERS], (tables) => {
      tables[PAYMENT_ORDERS][0].supplierId = "S015";
    });

    // System actor (worker) must NOT dispatch
    const latestRow = (await repo.list(BANK_TRANSFER_INTENTS))[0];
    const latestOrder = (await repo.list(PAYMENT_ORDERS))[0];
    await assert.rejects(
      () =>
        dirSvc.reconcileIntent(
          latestRow,
          latestOrder,
          recoverySystemActor("B010"),
        ),
      /PAYOS_LOOKUP_NOT_FOUND_AMBIGUOUS/,
    );

    // Unauthorized actor must NOT dispatch
    await assert.rejects(
      () =>
        dirSvc.retry(orderId, {
          id: "u-owner",
          email: "owner@novaan.vn",
          organizationId: "B010",
          role: "CONTRACT_OWNER",
        }),
      /PERMISSION_DENIED/,
    );

    // Authorized retry dispatches ONCE with persisted providerIdempotencyKey
    // Concurrent second retry must be rejected
    const persistedProviderKey = stored.providerIdempotencyKey;
    const [r1, r2] = await Promise.allSettled([
      dirSvc.retry(orderId, realActor),
      dirSvc.retry(orderId, realActor),
    ]);
    const fulfilled = [r1, r2].filter((r) => r.status === "fulfilled");
    const rejected = [r1, r2].filter((r) => r.status === "rejected");
    assert.equal(fulfilled.length, 1);
    assert.equal(rejected.length, 1);
    assert.equal(fulfilled[0].value.status, "SETTLED");
    assert.equal(seenKeys[seenKeys.length - 1], persistedProviderKey);

    const finalRow = (await repo.list(BANK_TRANSFER_INTENTS))[0];
    assert.equal(finalRow.recoveredDispatchAuthorized, false);
    const dailyUsage = (await repo.list(LIVE_PAYOUT_DAILY_USAGE))[0];
    assert.equal(dailyUsage.totalAmountVnd, "2000");

    // Repeated retry on settled order is rejected
    await assert.rejects(
      () => dirSvc.retry(orderId, realActor),
      /TRANSFER_FINAL/,
    );
  } finally {
    Object.assign(process.env, prevEnv);
    await new Promise((resolve) => server.close(resolve));
    rmSync(dir, { recursive: true, force: true });
  }
});
