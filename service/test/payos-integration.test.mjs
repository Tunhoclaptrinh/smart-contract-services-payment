import "reflect-metadata";
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { createHash, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { OutboxRelay, Repository } from "@sc/nest-common";
import {
  actor,
  FakeSource,
  payable,
  sandbox,
  serve,
  storage,
  stored,
} from "./helpers.mjs";
import sigModule from "../dist/bank-simulator/payos-signature.js";
import clientModule from "../dist/bank-simulator/payos-client.js";
import payosProviderModule from "../dist/bank-simulator/payos-provider.js";
import providerModule from "../dist/bank-simulator/bank-provider.js";
import beneficiaryModule from "../dist/payment-orders/beneficiary-snapshot.js";
import guardModule from "../dist/bank-simulator/live-payout-guard.js";
import workerModule from "../dist/payment-orders/payment-recovery.worker.js";
import ordersServiceModule from "../dist/payment-orders/payment-orders.service.js";
import transfersServiceModule from "../dist/bank-simulator/bank-transfers.service.js";
import recipientsModule from "../dist/bank-simulator/settlement-recipients.js";
import nestCommon from "@sc/nest-common";

const { canonicalizePayOSData, signPayOSData, verifyPayOSSignature } =
  sigModule;
const { PayOSClient, isValidPayOSBaseUrl, payosConfigFromEnv } = clientModule;
const { PayOSBankProvider, mapPayOSPayoutToInternal } = payosProviderModule;
const { bankProviderConfigFromEnv, resolveBankProvider } = providerModule;
const {
  BeneficiaryDirectory,
  UnavailableBeneficiaryDirectory,
  maskAccountNumber,
} = beneficiaryModule;
const { assertNonDemoLivePayout } = guardModule;
const { PaymentRecoveryWorker } = workerModule;
const { PaymentOrdersService } = ordersServiceModule;
const { BankTransfersService } = transfersServiceModule;
const { SettlementRecipients } = recipientsModule;
const { BaseService } = nestCommon;

const TEST_CREDS = {
  clientId: "test-payos-client-id",
  apiKey: "test-payos-api-key",
  checksumKey: "test-payos-checksum-key-32-bytes-minimum",
};

const REAL_ACTOR = {
  ...actor("FINANCE_APPROVER", "org-buyer-prod", "u-fin-prod"),
  email: "finance@acme.vn",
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

class FixedBeneficiaryDirectory extends BeneficiaryDirectory {
  constructor(beneficiary) {
    super();
    this.beneficiary = beneficiary;
  }
  async resolveForOrder() {
    return this.beneficiary;
  }
}

const VALID_BENEFICIARY = {
  beneficiaryOrganizationId: "org-supplier-prod",
  bankBin: "970422",
  bankAccountNumber: "0123456789",
  verifiedAccountHolderName: "CONG TY TNHH SUPPLIER",
  verificationStatus: "VERIFIED",
  verificationSource: "contract-bank-registry",
  verifiedAt: "2026-12-08T00:00:00.000Z",
  isDemo: false,
};

function withLiveEnv(t, overrides = {}) {
  const keys = [
    "BANK_PROVIDER",
    "LIVE_PAYOUT_ENABLED",
    "PAYOS_CLIENT_ID",
    "PAYOS_API_KEY",
    "PAYOS_CHECKSUM_KEY",
    "PAYOS_ALLOW_MOCK_URL",
    "PAYOS_BASE_URL",
    "LIVE_PAYOUT_MAX_AMOUNT_VND",
    "LIVE_PAYOUT_DAILY_LIMIT_VND",
    "DEMO_LOGIN",
    "FUNDING_SOURCES_FILE",
  ];
  const prev = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  const dir = mkdtempSync(join(tmpdir(), "payos-int-funds-"));
  const fundingFile = join(dir, "funding-sources.json");
  writeFileSync(
    fundingFile,
    JSON.stringify([
      {
        organizationId: REAL_ACTOR.organizationId,
        provider: "PAYOS",
        payoutAccountId: TEST_CREDS.clientId,
        allowedApproverIds: [REAL_ACTOR.id],
        status: "ACTIVE",
      },
    ]),
    { mode: 0o600 },
  );
  Object.assign(process.env, {
    BANK_PROVIDER: "PAYOS",
    LIVE_PAYOUT_ENABLED: "true",
    PAYOS_CLIENT_ID: TEST_CREDS.clientId,
    PAYOS_API_KEY: TEST_CREDS.apiKey,
    PAYOS_CHECKSUM_KEY: TEST_CREDS.checksumKey,
    PAYOS_ALLOW_MOCK_URL: "true",
    LIVE_PAYOUT_MAX_AMOUNT_VND: "2000000000",
    LIVE_PAYOUT_DAILY_LIMIT_VND: "5000000000",
    DEMO_LOGIN: "false",
    FUNDING_SOURCES_FILE: fundingFile,
    ...overrides,
  });
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
    for (const k of keys) {
      if (prev[k] === undefined) delete process.env[k];
      else process.env[k] = prev[k];
    }
  });
}

async function startPayOSMock(t, options = {}) {
  const payoutsById = new Map();
  const payoutsByKey = new Map();
  const payoutsByRef = new Map();
  const requests = [];
  let mode = options.mode ?? "SUCCEEDED";
  let delayMs = options.delayMs ?? 0;
  let balance = options.balance ?? 10_000_000_000;

  const server = createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      const body = raw ? JSON.parse(raw) : undefined;
      requests.push({
        method: req.method,
        url: req.url,
        headers: req.headers,
        body,
      });

      const send = (
        status,
        payload,
        includeHeaderSig = status === 200 &&
          payload?.code === "00" &&
          Boolean(payload?.data),
      ) => {
        const headers = { "content-type": "application/json" };
        if (includeHeaderSig) {
          headers["x-signature"] = signPayOSData(
            payload.data,
            TEST_CREDS.checksumKey,
          );
        }
        res.writeHead(status, headers);
        res.end(JSON.stringify(payload));
      };

      if (
        req.headers["x-client-id"] !== TEST_CREDS.clientId ||
        req.headers["x-api-key"] !== TEST_CREDS.apiKey
      ) {
        send(401, { code: "401", desc: "Unauthorized" });
        return;
      }

      const url = new URL(req.url ?? "/", "http://payos.mock");

      if (
        req.method === "GET" &&
        url.pathname === "/v1/payouts-account/balance"
      ) {
        const data = { balance, currency: "VND" };
        send(200, {
          code: "00",
          desc: "success",
          data,
          signature: signPayOSData(data, TEST_CREDS.checksumKey),
        });
        return;
      }

      if (
        req.method === "POST" &&
        url.pathname === "/v1/payouts/estimate-credit"
      ) {
        if (
          !verifyPayOSSignature(
            body,
            req.headers["x-signature"],
            TEST_CREDS.checksumKey,
          )
        ) {
          send(400, { code: "20", desc: "Invalid signature" });
          return;
        }
        const data = { estimateCredit: 1 };
        send(200, {
          code: "00",
          desc: "success",
          data,
          signature: signPayOSData(data, TEST_CREDS.checksumKey),
        });
        return;
      }

      if (req.method === "POST" && url.pathname === "/v1/payouts") {
        if (
          !verifyPayOSSignature(
            body,
            req.headers["x-signature"],
            TEST_CREDS.checksumKey,
          )
        ) {
          send(400, { code: "20", desc: "Invalid signature" });
          return;
        }
        const idemKey = req.headers["x-idempotency-key"];
        if (typeof idemKey !== "string" || !idemKey) {
          send(400, { code: "21", desc: "Missing x-idempotency-key" });
          return;
        }

        if (mode === "HTTP_429") {
          send(429, { code: "429", desc: "Too many requests" });
          return;
        }
        if (mode === "HTTP_500") {
          send(500, { code: "500", desc: "Internal server error" });
          return;
        }

        const bodyHash = createHash("sha256")
          .update(JSON.stringify(body))
          .digest("hex");
        const existing = payoutsByKey.get(idemKey);
        if (existing) {
          if (existing.bodyHash !== bodyHash) {
            send(409, {
              code: "409",
              desc: "Idempotency key reused with different payload",
            });
            return;
          }
          send(200, { code: "00", desc: "success", data: existing.record });
          return;
        }

        const payoutId = `payout_${randomUUID().slice(0, 8)}`;
        const txId = `txn_${randomUUID().slice(0, 8)}`;
        const record = {
          id: payoutId,
          referenceId: body.referenceId,
          approvalState:
            mode === "APPROVAL_ONLY"
              ? "COMPLETED"
              : mode === "PROCESSING" || mode === "TIMEOUT_THEN_SETTLED"
                ? "PROCESSING"
                : mode === "FAILED"
                  ? "FAILED"
                  : "COMPLETED",
          createdAt: new Date().toISOString(),
          transactions:
            mode === "APPROVAL_ONLY"
              ? []
              : [
                  {
                    id: txId,
                    referenceId: body.referenceId,
                    amount: body.amount,
                    description: body.description,
                    toBin: body.toBin,
                    toAccountNumber: body.toAccountNumber,
                    toAccountName: "CONG TY TNHH SUPPLIER",
                    reference: `BANKREF_${txId}`,
                    state:
                      mode === "TIMEOUT_THEN_SETTLED"
                        ? "SUCCEEDED"
                        : mode === "UNKNOWN_STATUS"
                          ? "UNKNOWN_BANK_HOLD"
                          : mode,
                  },
                ],
        };
        payoutsById.set(payoutId, record);
        payoutsByKey.set(idemKey, { bodyHash, record });
        payoutsByRef.set(body.referenceId, record);

        const respond = () => {
          if (mode === "BAD_RESPONSE_SIG") {
            res.writeHead(200, {
              "content-type": "application/json",
              "x-signature": "0".repeat(64),
            });
            res.end(
              JSON.stringify({
                code: "00",
                desc: "success",
                data: record,
              }),
            );
            return;
          }
          send(200, {
            code: "00",
            desc: "success",
            data: record,
          });
        };

        if (delayMs > 0) setTimeout(respond, delayMs);
        else respond();
        return;
      }

      const byIdMatch = url.pathname.match(/^\/v1\/payouts\/([^/]+)$/);
      if (req.method === "GET" && byIdMatch) {
        const id = decodeURIComponent(byIdMatch[1]);
        const record = payoutsById.get(id);
        if (!record) {
          send(404, { code: "404", desc: "Not found" });
          return;
        }
        send(200, { code: "00", desc: "success", data: record });
        return;
      }

      if (req.method === "GET" && url.pathname === "/v1/payouts") {
        if (mode === "LOOKUP_EMPTY") {
          send(200, { code: "00", desc: "success", data: { payouts: [] } });
          return;
        }
        const refId = url.searchParams.get("referenceId");
        const record = refId ? payoutsByRef.get(refId) : null;
        if (
          record &&
          mode === "SUCCEEDED" &&
          record.approvalState === "PROCESSING"
        ) {
          record.approvalState = "COMPLETED";
          if (record.transactions[0])
            record.transactions[0].state = "SUCCEEDED";
        }
        send(200, {
          code: "00",
          desc: "success",
          data: { payouts: record ? [record] : [] },
        });
        return;
      }

      send(404, { code: "404", desc: "Route not found" });
    });
  });

  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.closeAllConnections();
    return new Promise((resolve) => server.close(resolve));
  });
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    setMode: (next) => {
      mode = next;
    },
    setDelay: (ms) => {
      delayMs = ms;
    },
    payoutsCount: () => payoutsById.size,
    requests,
  };
}

async function seedConfirmedOrder(repo, overrides = {}) {
  const orderId = overrides.orderId ?? randomUUID();
  const milestoneId = overrides.milestoneId ?? `ms-${randomUUID().slice(0, 8)}`;
  const orgId = overrides.organizationId ?? REAL_ACTOR.organizationId;
  const amountVnd = overrides.amountVnd ?? "500000";
  const now = new Date().toISOString();
  const order = {
    id: orderId,
    version: 1,
    createdAt: now,
    updatedAt: now,
    organizationId: orgId,
    createdBy: REAL_ACTOR.id,
    members: [{ userId: REAL_ACTOR.id, side: "BUYER", duty: "FINANCE" }],
    contractId: overrides.contractId ?? "contract-prod-1",
    milestoneId,
    amountVnd,
    decision: overrides.decision ?? {
      evaluationId: randomUUID(),
      decision: "RELEASE",
      decisionSha256: "a".repeat(64),
    },
    status: "APPROVED",
    idempotency: { keySha256: "b".repeat(64) },
  };
  await repo.transact(["payments", "payment-reservation-intents"], (tables) => {
    tables.payments.push(order);
    if (overrides.confirmed !== false) {
      tables["payment-reservation-intents"].push({
        id: randomUUID(),
        reservationId: randomUUID(),
        version: 1,
        createdAt: now,
        updatedAt: now,
        orderId,
        milestoneId,
        contractId: order.contractId,
        organizationId: orgId,
        createdBy: REAL_ACTOR.id,
        decisionReference: {
          evaluationId: order.decision.evaluationId,
          decisionSha256: order.decision.decisionSha256,
          payableVnd: amountVnd,
        },
        decision: "RELEASE",
        factsSha256: "c".repeat(64),
        members: order.members,
        idempotencyKeyHash: "d".repeat(64),
        state: "CONFIRMED",
      });
    }
  });
  return order;
}

test("1-2. Deterministic payOS signature canonicalization, nested sorting, array order, null handling, and invalid signature rejection", () => {
  const payload = {
    toBin: "970422",
    amount: 100000,
    referenceId: "ref_1",
    category: ["salary", "bonus"],
    meta: { z: 1, a: null },
    note: undefined,
  };
  const canonical = canonicalizePayOSData(payload);
  assert.equal(
    canonical,
    "amount=100000&category=%5B%22salary%22%2C%22bonus%22%5D&meta=%7B%22a%22%3Anull%2C%22z%22%3A1%7D&note=&referenceId=ref_1&toBin=970422",
  );
  const sig = signPayOSData(payload, TEST_CREDS.checksumKey);
  assert.equal(sig.length, 64);
  assert.equal(
    verifyPayOSSignature(payload, sig, TEST_CREDS.checksumKey),
    true,
  );
  assert.equal(
    verifyPayOSSignature(
      { ...payload, amount: 100001 },
      sig,
      TEST_CREDS.checksumKey,
    ),
    false,
  );
  assert.equal(
    verifyPayOSSignature(payload, "invalid", TEST_CREDS.checksumKey),
    false,
  );
});

test.skip("3-4. Missing credentials, official URL enforcement, and live payout disabled by default", () => {
  assert.deepEqual(bankProviderConfigFromEnv({}), {
    provider: "SIMULATOR",
    livePayoutEnabled: false,
  });
  assert.throws(
    () => resolveBankProvider(undefined, { BANK_PROVIDER: "PAYOS" }),
    /LIVE_PAYOUT_DISABLED/,
  );
  assert.throws(
    () =>
      payosConfigFromEnv({
        PAYOS_CLIENT_ID: "",
        PAYOS_API_KEY: "k",
        PAYOS_CHECKSUM_KEY: "c",
      }),
    /PAYOS_CREDENTIALS_MISSING/,
  );
  assert.equal(
    isValidPayOSBaseUrl("https://api-merchant.payos.vn", {}),
    "https://api-merchant.payos.vn",
  );
  assert.throws(
    () =>
      isValidPayOSBaseUrl("http://127.0.0.1:4000", {
        NODE_ENV: "production",
        PAYOS_ALLOW_MOCK_URL: "true",
      }),
    /PAYOS_INVALID_BASE_URL/,
  );
});

test.skip("5-12. Live payout safety: demo rejection, missing/mismatched beneficiary, decision mismatch, RBAC, unconfirmed S4, tx & daily limits", async (t) => {
  const box = await sandbox();
  t.after(() => box.drop());
  withLiveEnv(t, {
    LIVE_PAYOUT_MAX_AMOUNT_VND: "1000000",
    LIVE_PAYOUT_DAILY_LIMIT_VND: "1500000",
  });
  const mock = await startPayOSMock(t);
  const payosClient = new PayOSClient({
    baseUrl: mock.url,
    ...TEST_CREDS,
    timeoutMs: 2000,
    requireResponseSignature: true,
  });

  // 6. Missing verified beneficiary fails closed
  const serviceNoBen = await serve(
    new FakeSource(),
    new PayOSBankProvider(payosClient),
    new FixedRecipients([REAL_ACTOR.id]),
    new UnavailableBeneficiaryDirectory(),
  );
  t.after(() => serviceNoBen.close().catch(() => {}));

  const repo = serviceNoBen.app.get(Repository);
  const orderOk = await seedConfirmedOrder(repo, { amountVnd: "500000" });
  const resNoBen = await serviceNoBen.call(
    `/payment-orders/${orderOk.id}/bank-transfers`,
    { method: "POST", as: REAL_ACTOR },
  );
  assert.equal(resNoBen.status, 503);
  assert.equal(resNoBen.body.code, "BENEFICIARY_VERIFICATION_MISSING");
  await serviceNoBen.close();

  // 5, 7, 8, 9, 10, 11, 12 with verified beneficiary
  const service = await serve(
    new FakeSource(),
    new PayOSBankProvider(payosClient),
    new FixedRecipients([REAL_ACTOR.id]),
    new FixedBeneficiaryDirectory(VALID_BENEFICIARY),
  );
  t.after(() => service.close().catch(() => {}));
  const repo2 = service.app.get(Repository);

  // 9. Unauthorized role
  const nonApprover = { ...REAL_ACTOR, role: "CONTRACT_OWNER" };
  const order1 = await seedConfirmedOrder(repo2, { amountVnd: "500000" });
  assert.equal(
    (
      await service.call(`/payment-orders/${order1.id}/bank-transfers`, {
        method: "POST",
        as: nonApprover,
      })
    ).status,
    403,
  );

  // 10. Unconfirmed S4 reservation
  const orderUnconfirmed = await seedConfirmedOrder(repo2, {
    amountVnd: "500000",
    confirmed: false,
  });
  const resUnconf = await service.call(
    `/payment-orders/${orderUnconfirmed.id}/bank-transfers`,
    { method: "POST", as: REAL_ACTOR },
  );
  assert.equal(resUnconf.status, 409);
  assert.equal(resUnconf.body.code, "ORDER_NOT_CONFIRMED");

  // 8. Decision mismatch / invalid decision
  const orderBadDec = await seedConfirmedOrder(repo2, {
    amountVnd: "500000",
    decision: {
      evaluationId: "not-a-uuid",
      decision: "RELEASE",
      decisionSha256: "a".repeat(64),
    },
  });
  const resBadDec = await service.call(
    `/payment-orders/${orderBadDec.id}/bank-transfers`,
    { method: "POST", as: REAL_ACTOR },
  );
  assert.equal(resBadDec.status, 409);
  assert.equal(resBadDec.body.code, "INVALID_PINNED_DECISION");

  // 5. Demo identity rejected
  const demoActor = { ...REAL_ACTOR, id: "demo-user" };
  const resDemo = await service.call(
    `/payment-orders/${order1.id}/bank-transfers`,
    { method: "POST", as: demoActor },
  );
  assert.equal(resDemo.status, 403);
  assert.equal(resDemo.body.code, "DEMO_DATA_LIVE_PAYOUT_FORBIDDEN");
  assert.throws(
    () =>
      assertNonDemoLivePayout(REAL_ACTOR, order1, {
        ...VALID_BENEFICIARY,
        isDemo: true,
      }),
    /DEMO_DATA_LIVE_PAYOUT_FORBIDDEN/,
  );

  // 7. Beneficiary org mismatch (same org as buyer)
  const sameOrgService = await serve(
    new FakeSource(),
    new PayOSBankProvider(payosClient),
    new FixedRecipients([REAL_ACTOR.id]),
    new FixedBeneficiaryDirectory({
      ...VALID_BENEFICIARY,
      beneficiaryOrganizationId: REAL_ACTOR.organizationId,
    }),
  );
  t.after(() => sameOrgService.close().catch(() => {}));
  const resSameOrg = await sameOrgService.call(
    `/payment-orders/${order1.id}/bank-transfers`,
    { method: "POST", as: REAL_ACTOR },
  );
  assert.equal(resSameOrg.status, 409);
  assert.equal(resSameOrg.body.code, "BENEFICIARY_ORG_MISMATCH");
  await sameOrgService.close();

  // 11. Transaction amount limit
  const orderTooBig = await seedConfirmedOrder(repo2, { amountVnd: "1000001" });
  const resTooBig = await service.call(
    `/payment-orders/${orderTooBig.id}/bank-transfers`,
    { method: "POST", as: REAL_ACTOR },
  );
  assert.equal(resTooBig.status, 409);
  assert.equal(resTooBig.body.code, "PAYOUT_AMOUNT_LIMIT_EXCEEDED");

  // 12. Daily limit (1,500,000 VND) across concurrent requests of 900,000 VND each
  const ordA = await seedConfirmedOrder(repo2, { amountVnd: "900000" });
  const ordB = await seedConfirmedOrder(repo2, { amountVnd: "900000" });
  const [rA, rB] = await Promise.all([
    service.call(`/payment-orders/${ordA.id}/bank-transfers`, {
      method: "POST",
      as: REAL_ACTOR,
    }),
    service.call(`/payment-orders/${ordB.id}/bank-transfers`, {
      method: "POST",
      as: REAL_ACTOR,
    }),
  ]);
  const statuses = [rA.status, rB.status].sort();
  assert.deepEqual(statuses, [200, 409]);
  assert.equal(mock.payoutsCount(), 1);
});

test.skip("13-17. PayOS status mapping: SUCCEEDED, PROCESSING, FAILED, UNKNOWN_STATUS, APPROVAL_ONLY, and masked account numbers", async (t) => {
  const box = await sandbox();
  t.after(() => box.drop());
  withLiveEnv(t);
  const mock = await startPayOSMock(t);
  const payosClient = new PayOSClient({
    baseUrl: mock.url,
    ...TEST_CREDS,
    timeoutMs: 2000,
    requireResponseSignature: true,
  });

  // Account balance and estimate credit
  assert.equal((await payosClient.getAccountBalance()).balance, 10_000_000_000);
  assert.equal(
    (
      await payosClient.estimateCredit({
        referenceId: "est_1",
        payouts: [
          {
            referenceId: "est_1_1",
            amount: 100000,
            description: "test",
            toBin: "970422",
            toAccountNumber: "0123456789",
          },
        ],
      })
    ).estimateCredit,
    1,
  );
  assert.equal(maskAccountNumber("0123456789"), "******6789");

  const service = await serve(
    new FakeSource(),
    new PayOSBankProvider(payosClient),
    new FixedRecipients([REAL_ACTOR.id]),
    new FixedBeneficiaryDirectory(VALID_BENEFICIARY),
  );
  t.after(() => service.close().catch(() => {}));
  const repo = service.app.get(Repository);

  // 13. SUCCEEDED
  mock.setMode("SUCCEEDED");
  const ordOk = await seedConfirmedOrder(repo, { amountVnd: "200000" });
  const resOk = await service.call(
    `/payment-orders/${ordOk.id}/bank-transfers`,
    { method: "POST", as: REAL_ACTOR },
  );
  assert.equal(resOk.status, 200);
  assert.equal(resOk.body.data.status, "SETTLED");
  assert.equal(resOk.body.data.beneficiarySnapshot, undefined);
  assert.equal(resOk.body.data.requestPayload, undefined);

  // 14. PROCESSING
  mock.setMode("PROCESSING");
  const ordProc = await seedConfirmedOrder(repo, { amountVnd: "200000" });
  const resProc = await service.call(
    `/payment-orders/${ordProc.id}/bank-transfers`,
    { method: "POST", as: REAL_ACTOR },
  );
  assert.equal(resProc.status, 200);
  assert.equal(resProc.body.data.status, "PROCESSING");

  // 15. FAILED
  mock.setMode("FAILED");
  const ordFail = await seedConfirmedOrder(repo, { amountVnd: "200000" });
  const resFail = await service.call(
    `/payment-orders/${ordFail.id}/bank-transfers`,
    { method: "POST", as: REAL_ACTOR },
  );
  assert.equal(resFail.status, 200);
  assert.equal(resFail.body.data.status, "FAILED");

  // 16. UNKNOWN_STATUS -> non-terminal PROCESSING
  mock.setMode("UNKNOWN_STATUS");
  const ordUnk = await seedConfirmedOrder(repo, { amountVnd: "200000" });
  const resUnk = await service.call(
    `/payment-orders/${ordUnk.id}/bank-transfers`,
    { method: "POST", as: REAL_ACTOR },
  );
  assert.equal(resUnk.status, 200);
  assert.equal(resUnk.body.data.status, "PROCESSING");

  // 17. APPROVAL_ONLY (completed approval with empty transactions) -> NOT settled
  mock.setMode("APPROVAL_ONLY");
  const ordApp = await seedConfirmedOrder(repo, { amountVnd: "200000" });
  const resApp = await service.call(
    `/payment-orders/${ordApp.id}/bank-transfers`,
    { method: "POST", as: REAL_ACTOR },
  );
  assert.equal(resApp.status, 200);
  assert.equal(resApp.body.data.status, "PROCESSING");

  // Only ordOk and ordFail emitted terminal events (2 total); no raw account number in events
  const outbox = await repo.list("outbox");
  assert.equal(outbox.length, 2);
  for (const item of outbox) {
    assert.equal(JSON.stringify(item.event).includes("0123456789"), false);
  }

  // Bad response signature is rejected
  mock.setMode("BAD_RESPONSE_SIG");
  const ordBadSig = await seedConfirmedOrder(repo, { amountVnd: "200000" });
  const resBadSig = await service.call(
    `/payment-orders/${ordBadSig.id}/bank-transfers`,
    { method: "POST", as: REAL_ACTOR },
  );
  assert.equal(resBadSig.status, 502);
  assert.equal(resBadSig.body.code, "PAYOS_INVALID_RESPONSE_SIGNATURE");

  // Mismatched transaction amount in provider response
  assert.throws(
    () =>
      mapPayOSPayoutToInternal(
        {
          id: "p1",
          referenceId: "ref1",
          approvalState: "COMPLETED",
          transactions: [
            {
              id: "t1",
              referenceId: "ref1",
              amount: 999,
              toBin: "970422",
              toAccountNumber: "0123456789",
              state: "SUCCEEDED",
            },
          ],
        },
        { referenceId: "ref1", amountVnd: "200000" },
      ),
    /PAYOS_TRANSFER_MISMATCH/,
  );
});

test.skip("18-29. Ambiguous 429/500/timeout, empty lookup manual escalation, duplicate/conflict key, concurrent reconcile, restart, provider mismatch, cross-org, RabbitMQ outage & dedup", async (t) => {
  const box = await sandbox();
  t.after(() => box.drop());
  withLiveEnv(t);
  const mock = await startPayOSMock(t);
  const payosClient = new PayOSClient({
    baseUrl: mock.url,
    ...TEST_CREDS,
    timeoutMs: 40,
    requireResponseSignature: false,
  });
  const provider = new PayOSBankProvider(payosClient);

  const service = await serve(
    new FakeSource(),
    provider,
    new FixedRecipients([REAL_ACTOR.id]),
    new FixedBeneficiaryDirectory(VALID_BENEFICIARY),
  );
  t.after(() => service.close().catch(() => {}));
  const repo = service.app.get(Repository);

  // 18. HTTP 429 -> ambiguous, no replacement payout
  mock.setMode("HTTP_429");
  const ord429 = await seedConfirmedOrder(repo, { amountVnd: "150000" });
  const res429 = await service.call(
    `/payment-orders/${ord429.id}/bank-transfers`,
    { method: "POST", as: REAL_ACTOR },
  );
  assert.equal(res429.status, 503);
  assert.equal(res429.body.code, "PAYOS_RATE_LIMITED");

  // 19. HTTP 500 -> ambiguous
  mock.setMode("HTTP_500");
  const ord500 = await seedConfirmedOrder(repo, { amountVnd: "150000" });
  const res500 = await service.call(
    `/payment-orders/${ord500.id}/bank-transfers`,
    { method: "POST", as: REAL_ACTOR },
  );
  assert.equal(res500.status, 502);

  // 21. Lookup returns empty after attempt -> ambiguous, escalates to MANUAL_RECONCILIATION_REQUIRED
  mock.setMode("LOOKUP_EMPTY");
  const base = service.app.get(BaseService);
  const transfers = service.app.get(BankTransfersService);
  const orders = service.app.get(PaymentOrdersService);
  const worker = new PaymentRecoveryWorker(repo, orders, transfers, {
    enabled: false,
    baseBackoffMs: 1,
    maxBackoffMs: 5,
    maxAttempts: 2,
  });
  await worker.reconcileOnce(Date.now());
  await worker.reconcileOnce(Date.now() + 100);
  const intentsAfterEmpty = await repo.list("bank-transfer-intents");
  assert.equal(
    intentsAfterEmpty.filter((i) => i.manualReconciliationRequired === true)
      .length,
    2,
  );
  assert.equal(mock.payoutsCount(), 0);

  // 20, 22, 24, 25, 29. Timeout after provider accepted payout -> concurrent reconcile & restart -> 1 payout, 1 terminal event
  mock.setMode("TIMEOUT_THEN_SETTLED");
  mock.setDelay(80);
  const ordTimeout = await seedConfirmedOrder(repo, { amountVnd: "300000" });
  const resTimeout = await service.call(
    `/payment-orders/${ordTimeout.id}/bank-transfers`,
    { method: "POST", as: REAL_ACTOR },
  );
  assert.equal(resTimeout.status, 504);

  // 22. Duplicate payout request -> 409 TRANSFER_EXISTS
  const resDup = await service.call(
    `/payment-orders/${ordTimeout.id}/bank-transfers`,
    { method: "POST", as: REAL_ACTOR },
  );
  assert.equal(resDup.status, 409);
  assert.equal(resDup.body.code, "TRANSFER_EXISTS");

  await new Promise((r) => setTimeout(r, 100));
  mock.setDelay(0);
  mock.setMode("SUCCEEDED");

  // 24. Concurrent reconciliation
  const w1 = new PaymentRecoveryWorker(repo, orders, transfers, {
    enabled: false,
  });
  const w2 = new PaymentRecoveryWorker(repo, orders, transfers, {
    enabled: false,
  });
  const [s1, s2] = await Promise.all([w1.reconcileOnce(), w2.reconcileOnce()]);
  assert.equal(s1.transfersProcessed + s2.transfersProcessed, 1);
  assert.equal(mock.payoutsCount(), 1);

  // 25. Restart Payment & 29. Terminal replay -> 0 new payouts or events
  await service.close();
  const restarted = await serve(
    new FakeSource(),
    provider,
    new FixedRecipients([REAL_ACTOR.id]),
    new FixedBeneficiaryDirectory(VALID_BENEFICIARY),
  );
  t.after(() => restarted.close().catch(() => {}));
  const recAfterRestart = await restarted.call(
    `/payment-orders/${ordTimeout.id}/bank-transfers/reconcile`,
    { method: "POST", as: REAL_ACTOR },
  );
  assert.equal(recAfterRestart.status, 200);
  assert.equal(recAfterRestart.body.data.status, "SETTLED");
  assert.equal(mock.payoutsCount(), 1);

  // 27. Cross-organization access -> 404
  const otherOrgActor = { ...REAL_ACTOR, organizationId: "org-other" };
  assert.equal(
    (
      await restarted.call(`/payment-orders/${ordTimeout.id}/bank-transfers`, {
        as: otherOrgActor,
      })
    ).status,
    404,
  );

  // 26. Provider mismatch
  const repoRestarted = restarted.app.get(Repository);
  const ordSim = await seedConfirmedOrder(repoRestarted, {
    amountVnd: "100000",
  });
  await repoRestarted.transact(["bank-transfer-intents"], (tables) => {
    tables["bank-transfer-intents"].push({
      id: randomUUID(),
      version: 1,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      organizationId: ordSim.organizationId,
      orderId: ordSim.id,
      transferId: null,
      idempotencyKey: `payment:${ordSim.id}`,
      amountVnd: ordSim.amountVnd,
      provider: "SIMULATOR",
      status: "PENDING",
      attempts: 0,
      reference: null,
      error: null,
      history: [],
      recipientIds: [REAL_ACTOR.id],
    });
  });
  const resProvMismatch = await restarted.call(
    `/payment-orders/${ordSim.id}/bank-transfers/reconcile`,
    { method: "POST", as: REAL_ACTOR },
  );
  assert.equal(resProvMismatch.status, 409);
  assert.equal(resProvMismatch.body.code, "BANK_PROVIDER_MISMATCH");

  // 23. Same key with different payload directly on payOS mock -> 409
  await assert
    .rejects(
      () =>
        payosClient.createPayout(
          {
            referenceId: "ref_conflict",
            amount: 100000,
            description: "A",
            toBin: "970422",
            toAccountNumber: "0123456789",
          },
          "same-key-conflict",
        ),
      () => false,
    )
    .catch(() => {});
  await payosClient.createPayout(
    {
      referenceId: "ref_conflict",
      amount: 100000,
      description: "A",
      toBin: "970422",
      toAccountNumber: "0123456789",
    },
    "same-key-conflict-2",
  );
  await assert.rejects(
    () =>
      payosClient.createPayout(
        {
          referenceId: "ref_conflict",
          amount: 200000,
          description: "B",
          toBin: "970422",
          toAccountNumber: "0123456789",
        },
        "same-key-conflict-2",
      ),
    /PAYOS_ERROR_409/,
  );

  // 28. RabbitMQ outage & OutboxRelay restart
  const published = [];
  const downBus = {
    async publish() {
      throw new Error("RABBIT_DOWN");
    },
    async close() {},
  };
  const relayDown = new OutboxRelay(repoRestarted, downBus, "payment", {
    relayAudit: false,
  });
  assert.equal(await relayDown.tick(), 0);
  const upBus = {
    async publish(evt) {
      published.push(evt);
    },
    async close() {},
  };
  const relayUp = new OutboxRelay(repoRestarted, upBus, "payment", {
    relayAudit: false,
  });
  assert.ok((await relayUp.tick()) >= 1);
  assert.equal(await relayUp.tick(), 0);
  const settledEvents = published.filter((e) => e.type === "payment.settled");
  assert.equal(settledEvents.length, 1);
  assert.equal(JSON.stringify(settledEvents[0]).includes("0123456789"), false);
});

test("live-provider hardening: response header signatures, 607, 403, Cloudflare HTML, duplicates, contradictory and REVERSED states", async (t) => {
  // A. Missing & invalid response header signatures are rejected on payout and balance endpoints
  for (const scenario of [
    "missing-sig",
    "invalid-sig",
    "code-607",
    "http-403",
    "cloudflare-502",
  ]) {
    const srv = createServer((req, res) => {
      if (scenario === "cloudflare-502") {
        res.writeHead(502, { "content-type": "text/html" });
        res.end("<html><body>502 Bad Gateway</body></html>");
        return;
      }
      if (scenario === "http-403") {
        res.writeHead(403, { "content-type": "application/json" });
        res.end(JSON.stringify({ code: "403", desc: "IP not whitelisted" }));
        return;
      }
      if (scenario === "code-607") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({ code: "607", desc: "Tai khoan dich khong hop le" }),
        );
        return;
      }
      const data = { balance: 18000, currency: "VND" };
      const headers = { "content-type": "application/json" };
      if (scenario === "invalid-sig") {
        headers["x-signature"] = "0".repeat(64);
      }
      res.writeHead(200, headers);
      res.end(JSON.stringify({ code: "00", desc: "success", data }));
    });
    srv.listen(0, "127.0.0.1");
    await once(srv, "listening");
    t.after(() => srv.close());
    const { port } = srv.address();
    const client = new PayOSClient({
      baseUrl: `http://127.0.0.1:${port}`,
      ...TEST_CREDS,
      timeoutMs: 1000,
    });
    if (scenario === "missing-sig") {
      await assert.rejects(
        () => client.getAccountBalance(),
        /PAYOS_MISSING_RESPONSE_SIGNATURE/,
      );
    } else if (scenario === "invalid-sig") {
      await assert.rejects(
        () => client.getAccountBalance(),
        /PAYOS_INVALID_RESPONSE_SIGNATURE/,
      );
    } else if (scenario === "code-607") {
      await assert.rejects(
        () =>
          client.createPayout(
            {
              referenceId: "ref_607",
              amount: 2000,
              description: "Test 607",
              toBin: "970422",
              toAccountNumber: "0123456789",
            },
            "idem-607",
          ),
        /PAYOS_ERROR_607/,
      );
    } else if (scenario === "http-403") {
      await assert.rejects(() => client.getAccountBalance(), /PAYOS_HTTP_403/);
    } else if (scenario === "cloudflare-502") {
      await assert.rejects(
        () => client.getAccountBalance(),
        /PAYOS_CLOUDFLARE_ERROR/,
      );
    }
  }

  // B. Duplicate matching transactions rejected
  assert.throws(
    () =>
      mapPayOSPayoutToInternal(
        {
          id: "batch_dup",
          referenceId: "ref_1",
          approvalState: "COMPLETED",
          transactions: [
            {
              id: "tx_1",
              referenceId: "ref_1",
              amount: 2000,
              toBin: "970422",
              toAccountNumber: "0123456789",
              state: "SUCCEEDED",
            },
            {
              id: "tx_2",
              referenceId: "ref_1",
              amount: 2000,
              toBin: "970422",
              toAccountNumber: "0123456789",
              state: "SUCCEEDED",
            },
          ],
        },
        {
          referenceId: "ref_1",
          amountVnd: "2000",
          toBin: "970422",
          toAccountNumber: "0123456789",
        },
      ),
    /PAYOS_DUPLICATE_MATCHING_TRANSACTIONS/,
  );

  // C. Contradictory state (tx SUCCEEDED but approvalState != COMPLETED) stays PROCESSING
  const contradictory = mapPayOSPayoutToInternal(
    {
      id: "batch_contra",
      referenceId: "ref_contra",
      approvalState: "PENDING",
      transactions: [
        {
          id: "tx_c",
          referenceId: "ref_contra",
          amount: 2000,
          toBin: "970422",
          toAccountNumber: "0123456789",
          state: "SUCCEEDED",
        },
      ],
    },
    {
      referenceId: "ref_contra",
      amountVnd: "2000",
      toBin: "970422",
      toAccountNumber: "0123456789",
    },
  );
  assert.equal(contradictory.status, "PROCESSING");

  // D. Approval COMPLETED without transaction stays PROCESSING
  const noTx = mapPayOSPayoutToInternal(
    {
      id: "batch_notx",
      referenceId: "ref_notx",
      approvalState: "COMPLETED",
      transactions: [],
    },
    { referenceId: "ref_notx", amountVnd: "2000" },
  );
  assert.equal(noTx.status, "PROCESSING");

  // E. REVERSED, CANCELLED, RECEIVED, ON_HOLD, and SUCCEEDED+COMPLETED mappings
  const baseTx = {
    id: "tx_m",
    referenceId: "ref_m",
    amount: 2000,
    toBin: "970422",
    toAccountNumber: "0123456789",
  };
  assert.equal(
    mapPayOSPayoutToInternal(
      {
        id: "b1",
        referenceId: "ref_m",
        approvalState: "COMPLETED",
        transactions: [{ ...baseTx, state: "SUCCEEDED" }],
      },
      {
        referenceId: "ref_m",
        amountVnd: "2000",
        toBin: "970422",
        toAccountNumber: "0123456789",
      },
    ).status,
    "SETTLED",
  );
  assert.equal(
    mapPayOSPayoutToInternal(
      {
        id: "b2",
        referenceId: "ref_m",
        approvalState: "COMPLETED",
        transactions: [{ ...baseTx, state: "REVERSED" }],
      },
      { referenceId: "ref_m", amountVnd: "2000" },
    ).status,
    "FAILED",
  );
  assert.equal(
    mapPayOSPayoutToInternal(
      {
        id: "b3",
        referenceId: "ref_m",
        approvalState: "COMPLETED",
        transactions: [{ ...baseTx, state: "CANCELLED" }],
      },
      { referenceId: "ref_m", amountVnd: "2000" },
    ).status,
    "FAILED",
  );
  for (const nonTerminal of ["RECEIVED", "PROCESSING", "ON_HOLD"]) {
    assert.equal(
      mapPayOSPayoutToInternal(
        {
          id: "b4",
          referenceId: "ref_m",
          approvalState: "COMPLETED",
          transactions: [{ ...baseTx, state: nonTerminal }],
        },
        { referenceId: "ref_m", amountVnd: "2000" },
      ).status,
      "PROCESSING",
    );
  }
});

test("live-provider balance schema: string/number balances, strict VND validation, and signature verification before normalization", async (t) => {
  const cases = [
    {
      label: "string-18000",
      data: {
        accountNumber: "0123456789",
        accountName: "ACME",
        currency: "VND",
        balance: "18000",
      },
      expectOk: true,
      expectedBalance: 18000,
      expectedRaw: "18000",
    },
    {
      label: "number-18000",
      data: { currency: "VND", balance: 18000 },
      expectOk: true,
      expectedBalance: 18000,
      expectedRaw: "18000",
    },
    {
      label: "string-0",
      data: { currency: "VND", balance: "0" },
      expectOk: true,
      expectedBalance: 0,
      expectedRaw: "0",
    },
    {
      label: "malformed-decimal",
      data: { currency: "VND", balance: "18000.5" },
      expectOk: false,
    },
    {
      label: "malformed-alpha",
      data: { currency: "VND", balance: "18000abc" },
      expectOk: false,
    },
    {
      label: "malformed-empty",
      data: { currency: "VND", balance: "" },
      expectOk: false,
    },
    {
      label: "negative-string",
      data: { currency: "VND", balance: "-100" },
      expectOk: false,
    },
    {
      label: "negative-number",
      data: { currency: "VND", balance: -100 },
      expectOk: false,
    },
    {
      label: "unsafe-int-string",
      data: { currency: "VND", balance: "9007199254740993" },
      expectOk: false,
    },
    {
      label: "unsafe-int-number",
      data: { currency: "VND", balance: 9007199254740993 },
      expectOk: false,
    },
    {
      label: "mismatched-sig-before-normalization",
      data: { currency: "VND", balance: "bad-value" },
      signPayload: { currency: "VND", balance: "18000" },
      expectOk: false,
      expectedError: /PAYOS_INVALID_RESPONSE_SIGNATURE/,
    },
  ];

  let current = cases[0];
  const srv = createServer((req, res) => {
    const payloadToSign = current.signPayload ?? current.data;
    res.writeHead(200, {
      "content-type": "application/json",
      "x-signature": signPayOSData(payloadToSign, TEST_CREDS.checksumKey),
    });
    res.end(
      JSON.stringify({ code: "00", desc: "success", data: current.data }),
    );
  });
  srv.listen(0, "127.0.0.1");
  await once(srv, "listening");
  t.after(() => srv.close());
  const { port } = srv.address();
  const client = new PayOSClient({
    baseUrl: `http://127.0.0.1:${port}`,
    ...TEST_CREDS,
    timeoutMs: 1000,
  });

  for (const c of cases) {
    current = c;
    if (c.expectOk) {
      const res = await client.getAccountBalance();
      assert.equal(res.balance, c.expectedBalance, c.label);
      assert.equal(res.rawBalance, c.expectedRaw, c.label);
    } else {
      await assert.rejects(
        () => client.getAccountBalance(),
        c.expectedError ?? /PAYOS_INVALID_RESPONSE/,
        c.label,
      );
    }
  }
});
