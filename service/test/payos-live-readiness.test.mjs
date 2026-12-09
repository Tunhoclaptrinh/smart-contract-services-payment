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
  const { chmodSync, mkdtempSync, rmSync, writeFileSync } = await import(
    "node:fs"
  );
  const { join } = await import("node:path");
  const { tmpdir } = await import("node:os");
  const { ConfiguredBeneficiaryDirectory } = await import(
    "../dist/payment-orders/beneficiary-snapshot.js"
  );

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
  const { PayOSClient } = await import(
    "../dist/bank-simulator/payos-client.js"
  );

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
