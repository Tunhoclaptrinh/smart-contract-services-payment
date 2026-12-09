import { test } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { createHmac, randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { Repository, verifyChain } from "@sc/nest-common";
import { actor, FakeSource, sandbox, serve, stored } from "./helpers.mjs";
import sigModule from "../dist/bank-simulator/payos-collection-signature.js";
import clientModule from "../dist/bank-simulator/payos-collection-client.js";
import providerModule from "../dist/bank-simulator/bank-provider.js";
import serviceModule from "../dist/bank-simulator/payment-collections.service.js";
import workerModule from "../dist/payment-orders/payment-recovery.worker.js";

const {
  canonicalizeCollectionData,
  signCollectionData,
  verifyCollectionSignature,
  signPaymentRequest,
} = sigModule;
const { PayOSCollectionClient, mapCollectionStatus } = clientModule;
const { resolveBankProvider, PayOSQrProvider } = providerModule;
const { PaymentCollectionsService } = serviceModule;
const { PaymentRecoveryWorker } = workerModule;

const KEY = "unit-test-checksum-key-not-a-secret-0123456789";
const CREDS = { clientId: "test-client", apiKey: "test-api", checksumKey: KEY };

/** A mocked payOS payment channel: no network beyond localhost, no real credentials. */
async function mockPayOS(t) {
  const links = new Map();
  const calls = [];
  const state = { failNext: 0, badSignature: false, notFoundAs101: false };
  const reply = (res, status, data) => {
    const body = { code: "00", desc: "success", data };
    body.signature = state.badSignature
      ? "0".repeat(64)
      : signCollectionData(data, KEY);
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
  };
  const server = createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      calls.push(`${req.method} ${req.url}`);
      if (state.failNext > 0) {
        state.failNext--;
        res.writeHead(503).end("{}");
        return;
      }
      const url = new URL(req.url, "http://x");
      if (
        req.headers["x-client-id"] !== CREDS.clientId ||
        req.headers["x-api-key"] !== CREDS.apiKey
      ) {
        res.writeHead(401).end(JSON.stringify({ code: "401", desc: "auth" }));
        return;
      }
      if (req.method === "POST" && url.pathname === "/v2/payment-requests") {
        const b = JSON.parse(raw);
        const expected = signPaymentRequest(b, KEY);
        if (b.signature !== expected) {
          res.writeHead(400).end(JSON.stringify({ code: "201", desc: "sig" }));
          return;
        }
        if (links.has(b.orderCode)) {
          res.writeHead(200).end(JSON.stringify({ code: "231", desc: "dup" }));
          return;
        }
        const link = {
          id: `pl-${b.orderCode}`,
          orderCode: b.orderCode,
          amount: b.amount,
          amountPaid: 0,
          amountRemaining: b.amount,
          status: "PENDING",
          transactions: [],
        };
        links.set(b.orderCode, link);
        reply(res, 200, {
          bin: "970422",
          accountNumber: "0000000000",
          accountName: "TV5 TEST CHANNEL",
          amount: b.amount,
          description: b.description,
          orderCode: b.orderCode,
          currency: "VND",
          paymentLinkId: link.id,
          status: "PENDING",
          checkoutUrl: `https://pay.example.test/web/${link.id}`,
          qrCode: `000201-test-qr-${b.orderCode}`,
        });
        return;
      }
      const m = url.pathname.match(
        /^\/v2\/payment-requests\/([^/]+)(\/cancel)?$/,
      );
      const link =
        m &&
        [...links.values()].find(
          (l) => String(l.orderCode) === m[1] || l.id === m[1],
        );
      if (!link && state.notFoundAs101) {
        res
          .writeHead(200)
          .end(JSON.stringify({ code: "101", desc: "not found" }));
        return;
      }
      if (!link) {
        res.writeHead(404).end(JSON.stringify({ code: "101", desc: "nf" }));
        return;
      }
      if (m[2] && req.method === "POST" && link.status === "PENDING")
        link.status = "CANCELLED";
      reply(res, 200, link);
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  t.after(
    () =>
      new Promise((done) => {
        server.closeAllConnections();
        server.close(done);
      }),
  );
  return {
    baseUrl,
    links,
    calls,
    state,
    pay(orderCode, amountPaid, reference = "FT-REF-1") {
      const l = links.get(orderCode);
      l.status = "PAID";
      l.amountPaid = amountPaid;
      l.amountRemaining = l.amount - amountPaid;
      l.transactions = [
        {
          reference,
          amount: amountPaid,
          transactionDateTime: "2026-12-10 10:00:00",
        },
      ];
    },
  };
}

function webhookBody(link, over = {}, sign = true) {
  const data = {
    orderCode: link.orderCode,
    amount: link.amount,
    description: "SCW",
    accountNumber: "0000000000",
    reference: "FT-WH-1",
    transactionDateTime: "2026-12-10 10:00:00",
    currency: "VND",
    paymentLinkId: link.id,
    code: "00",
    desc: "success",
    ...over,
  };
  return {
    code: "00",
    desc: "success",
    success: true,
    data,
    signature: sign ? signCollectionData(data, KEY) : "f".repeat(64),
  };
}

async function harness(t, { flag = false, choice = false } = {}) {
  const prev = {};
  const env = {
    BANK_PROVIDER: flag || choice ? "SIMULATOR" : "PAYOS_QR",
    ...(flag ? { PAYOS_QR_ENABLED: "true" } : {}),
    ...(choice ? { PAYOS_QR_ENABLED: "choice" } : {}),
    LIVE_PAYOUT_ENABLED: "false",
    PAYOS_CLIENT_ID: CREDS.clientId,
    PAYOS_API_KEY: CREDS.apiKey,
    PAYOS_CHECKSUM_KEY: CREDS.checksumKey,
    PAYOS_ALLOW_MOCK_URL: "true",
  };
  const box = await sandbox();
  const payos = await mockPayOS(t);
  env.PAYOS_BASE_URL = payos.baseUrl;
  for (const k of Object.keys(env)) prev[k] = process.env[k];
  Object.assign(process.env, env);
  const client = PayOSCollectionClient.fromEnv();
  const payment = await serve(
    new FakeSource(),
    flag || choice ? undefined : new PayOSQrProvider(),
    undefined,
    undefined,
    client,
  );
  t.after(async () => {
    await payment.close();
    await box.drop();
    for (const [k, v] of Object.entries(prev))
      v === undefined ? delete process.env[k] : (process.env[k] = v);
  });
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
  const qr = (id, path = "", method = "POST", as = actor()) =>
    payment.call(`/payment-orders/${id}/qr-collection${path}`, { method, as });
  const webhook = (body) =>
    payment.call("/payos/webhook", { method: "POST", as: null, body });
  const events = async () =>
    (await stored("outbox")).map((row) => row.type ?? row.event?.type);
  return { payment, payos, createOrder, qr, webhook, events, client };
}

test("1. payment-channel signing: key=value, sorted, not URL-encoded, tamper-evident", () => {
  assert.equal(
    canonicalizeCollectionData({
      b: "x y&z",
      a: 1,
      c: null,
      d: undefined,
      e: "null",
    }),
    "a=1&b=x y&z&c=&d=&e=",
  );
  const request = {
    amount: 2000,
    cancelUrl: "http://c",
    description: "SCW t",
    orderCode: 123,
    returnUrl: "http://r",
  };
  assert.equal(
    signPaymentRequest(request, KEY),
    createHmac("sha256", KEY)
      .update(
        "amount=2000&cancelUrl=http://c&description=SCW t&orderCode=123&returnUrl=http://r",
      )
      .digest("hex"),
  );
  const sig = signCollectionData({ orderCode: 1, amount: 5 }, KEY);
  assert.equal(
    verifyCollectionSignature({ orderCode: 1, amount: 5 }, sig, KEY),
    true,
  );
  assert.equal(
    verifyCollectionSignature({ orderCode: 1, amount: 6 }, sig, KEY),
    false,
  );
  assert.equal(
    verifyCollectionSignature({ orderCode: 1, amount: 5 }, "nothex", KEY),
    false,
  );
  assert.equal(
    verifyCollectionSignature({ orderCode: 1, amount: 5 }, sig, "other"),
    false,
  );
  assert.equal(mapCollectionStatus("PAID", 2000, 2000), "PAID");
  assert.equal(mapCollectionStatus("PAID", 1000, 2000), "UNDERPAID");
  assert.equal(mapCollectionStatus("???", 0, 2000), "PENDING");
});

test("2. provider config: payout is retired, live payout must stay disabled", () => {
  const env = (o) => ({
    BANK_PROVIDER: "PAYOS_QR",
    LIVE_PAYOUT_ENABLED: "false",
    ...o,
  });
  assert.throws(
    () => resolveBankProvider(undefined, env({ BANK_PROVIDER: "PAYOS" })),
    /PAYOS_PAYOUT_RETIRED/,
  );
  assert.throws(
    () =>
      resolveBankProvider(
        undefined,
        env({ BANK_PROVIDER: "PAYOS", LIVE_PAYOUT_ENABLED: "true" }),
      ),
    /PAYOS_PAYOUT_RETIRED/,
  );
  assert.throws(
    () => resolveBankProvider(undefined, env({ LIVE_PAYOUT_ENABLED: "true" })),
    /LIVE_PAYOUT_MUST_BE_DISABLED/,
  );
  assert.throws(
    () =>
      resolveBankProvider(
        undefined,
        env({ BANK_PROVIDER: "SIMULATOR", LIVE_PAYOUT_ENABLED: "true" }),
      ),
    /LIVE_PAYOUT_NOT_ALLOWED_WITH_SIMULATOR/,
  );
  assert.equal(resolveBankProvider(undefined, env()).name, "PAYOS_QR");
  assert.equal(
    resolveBankProvider(undefined, env({ BANK_PROVIDER: "SIMULATOR" })).name,
    "SIMULATOR",
  );
  assert.throws(
    () => resolveBankProvider(undefined, env({ BANK_PROVIDER: "OTHER" })),
    /INVALID_BANK_PROVIDER_CONFIG/,
  );
});

test("2b. credentials: PAYOS_QR_* (payment channel) win over PAYOS_*; missing ones fail closed", () => {
  const base = {
    PAYOS_ALLOW_MOCK_URL: "true",
    PAYOS_BASE_URL: "http://127.0.0.1:1",
  };
  const both = PayOSCollectionClient.fromEnv({
    ...base,
    PAYOS_CLIENT_ID: "payout-id",
    PAYOS_API_KEY: "payout-api",
    PAYOS_CHECKSUM_KEY: "payout-sum",
    PAYOS_QR_CLIENT_ID: "qr-id",
    PAYOS_QR_API_KEY: "qr-api",
    PAYOS_QR_CHECKSUM_KEY: "qr-sum",
  });
  assert.equal(both.checksumKey, "qr-sum");
  const plain = PayOSCollectionClient.fromEnv({
    ...base,
    PAYOS_CLIENT_ID: "a",
    PAYOS_API_KEY: "b",
    PAYOS_CHECKSUM_KEY: "c",
  });
  assert.equal(plain.checksumKey, "c");
  assert.throws(
    () => PayOSCollectionClient.fromEnv({ ...base, PAYOS_QR_CLIENT_ID: "x" }),
    /PAYOS_CREDENTIALS_MISSING/,
  );
});

test("3. QR creation is idempotent, persisted, and labelled as collection (not supplier payout)", async (t) => {
  const h = await harness(t);
  const order = await h.createOrder("m-qr-1");
  const created = await h.qr(order.id);
  assert.equal(created.status, 200, JSON.stringify(created.body));
  const v = created.body.data;
  assert.equal(v.provider, "PAYOS_QR");
  assert.equal(v.status, "PROCESSING");
  assert.equal(v.supplierPaid, false);
  assert.equal(v.notice, "QR_COLLECTION_ONLY_NOT_SUPPLIER_PAYOUT");
  assert.match(v.qrCode, /^000201-test-qr-/);
  assert.match(v.checkoutUrl, /^https:\/\/pay\.example\.test\//);
  assert.ok(Number.isSafeInteger(v.orderCode));
  assert.equal(JSON.stringify(v).includes("idempotencyKey"), false);
  const postsBefore = h.payos.calls.filter((c) =>
    c.startsWith("POST /v2/payment-requests "),
  ).length;
  const again = await h.qr(order.id);
  assert.equal(again.status, 200);
  assert.equal(again.body.data.orderCode, v.orderCode);
  assert.equal(again.body.data.qrCode, v.qrCode);
  assert.equal(h.payos.links.size, 1);
  assert.equal(
    h.payos.calls.filter((c) => c.startsWith("POST /v2/payment-requests "))
      .length,
    postsBefore,
  );
  const rows = await stored("bank-transfer-intents");
  assert.equal(rows.length, 1);
  assert.equal(rows[0].provider, "PAYOS_QR");
  assert.equal(rows[0].orderCode, v.orderCode);
  assert.equal(rows[0].paymentLinkId, `pl-${v.orderCode}`);
});

test("4. paid QR => COLLECTED only: no payment.settled, order not paid-out", async (t) => {
  const h = await harness(t);
  const order = await h.createOrder("m-qr-2");
  const v = (await h.qr(order.id)).body.data;
  assert.equal(
    (await h.qr(order.id, "/reconcile")).body.data.status,
    "PROCESSING",
  );
  h.payos.pay(v.orderCode, 891900000);
  const done = (await h.qr(order.id, "/reconcile")).body.data;
  assert.equal(done.status, "COLLECTED");
  assert.equal(done.collectionStatus, "PAID");
  assert.equal(done.paidAmountVnd, "891900000");
  assert.equal(done.supplierPaid, false);
  const types = await h.events();
  assert.ok(types.includes("payment.collected"));
  assert.equal(types.includes("payment.settled"), false);
  const fetched = await h.payment.call(`/payment-orders/${order.id}`);
  assert.equal(fetched.body.data.status, "APPROVED");
  const again = await h.qr(order.id, "/reconcile");
  assert.equal(again.body.data.status, "COLLECTED");
  assert.equal(
    (await h.events()).filter((x) => x === "payment.collected").length,
    1,
  );
  assert.equal((await h.qr(order.id)).status, 409);
  const audit = await stored("audit");
  assert.equal(verifyChain(audit).ok, true);
  assert.ok(audit.some((row) => row.action === "PAYMENT_COLLECTION_RESULT"));
});

test("5. webhook: bad signature rejected; valid applied; duplicate ignored; mismatch flagged; unknown order 200", async (t) => {
  const h = await harness(t);
  const order = await h.createOrder("m-qr-3");
  const v = (await h.qr(order.id)).body.data;
  const link = h.payos.links.get(v.orderCode);
  const bad = await h.webhook(webhookBody(link, {}, false));
  assert.equal(bad.status, 401);
  assert.equal(
    JSON.stringify(bad.body).includes("PAYOS_WEBHOOK_SIGNATURE_INVALID"),
    true,
  );
  assert.equal(
    (await h.qr(order.id, "", "GET")).body.data.status,
    "PROCESSING",
  );
  const tampered = webhookBody(link);
  tampered.data.amount = 1;
  assert.equal((await h.webhook(tampered)).status, 401);
  const unknown = await h.webhook(
    webhookBody({ orderCode: 999, amount: 5, id: "pl-999" }),
  );
  assert.equal(unknown.status, 200);
  assert.equal(unknown.body.data.result, "UNKNOWN_ORDER_CODE");
  const ok = await h.webhook(webhookBody(link));
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  assert.equal(ok.body.data.result, "APPLIED");
  assert.equal((await h.qr(order.id, "", "GET")).body.data.status, "COLLECTED");
  const dup = await h.webhook(webhookBody(link));
  assert.equal(dup.body.data.result, "DUPLICATE_IGNORED");
  assert.equal(
    (await h.events()).filter((x) => x === "payment.collected").length,
    1,
  );
  assert.equal((await stored("payos-webhook-events")).length, 1);
});

test("6. webhook with wrong amount never collects; it flags manual reconciliation", async (t) => {
  const h = await harness(t);
  const order = await h.createOrder("m-qr-4");
  const v = (await h.qr(order.id)).body.data;
  const link = h.payos.links.get(v.orderCode);
  const res = await h.webhook(webhookBody(link, { amount: link.amount - 1 }));
  assert.equal(res.body.data.result, "MISMATCH_FLAGGED");
  const row = (await stored("bank-transfer-intents"))[0];
  assert.notEqual(row.status, "COLLECTED");
  assert.equal(row.manualReconciliationRequired, true);
  assert.equal((await h.events()).includes("payment.collected"), false);
});

test("7. cancel and expiry end as FAILED without any payment.settled", async (t) => {
  const h = await harness(t);
  const a = await h.createOrder("m-qr-5");
  const va = (await h.qr(a.id)).body.data;
  const cancelled = (await h.qr(a.id, "/cancel")).body.data;
  assert.equal(cancelled.status, "FAILED");
  assert.equal(cancelled.collectionStatus, "CANCELLED");
  const b = await h.createOrder("m-qr-6");
  const vb = (await h.qr(b.id)).body.data;
  h.payos.links.get(vb.orderCode).status = "EXPIRED";
  assert.equal(
    (await h.qr(b.id, "/reconcile")).body.data.collectionStatus,
    "EXPIRED",
  );
  const types = await h.events();
  assert.equal(
    types.filter((x) => x === "payment.collection_failed").length,
    2,
  );
  assert.equal(types.includes("payment.settled"), false);
  assert.equal(types.includes("payment.failed"), false);
  // A cancelled QR can be replaced by a new one on the same intent; the old code is kept.
  const renewed = await h.qr(a.id);
  assert.equal(renewed.status, 200, JSON.stringify(renewed.body));
  assert.notEqual(renewed.body.data.orderCode, va.orderCode);
  assert.deepEqual(renewed.body.data.previousOrderCodes, [va.orderCode]);
  assert.equal(renewed.body.data.status, "PROCESSING");
  assert.equal(
    (await stored("bank-transfer-intents")).filter((r) => r.orderId === a.id)
      .length,
    1,
  );
  // A paid QR can never be renewed.
  h.payos.pay(renewed.body.data.orderCode, 891900000);
  assert.equal((await h.qr(a.id, "/reconcile")).body.data.status, "COLLECTED");
  assert.equal((await h.qr(a.id)).status, 409);
});

test("8. QR mode refuses payout-shaped calls; roles, org isolation and missing reservation are enforced", async (t) => {
  const h = await harness(t);
  const order = await h.createOrder("m-qr-7");
  const payout = await h.payment.call(
    `/payment-orders/${order.id}/bank-transfers`,
    { method: "POST" },
  );
  assert.equal(payout.status, 409);
  assert.equal(JSON.stringify(payout.body).includes("USE_QR_COLLECTION"), true);
  assert.equal((await stored("bank-transfer-intents")).length, 0);
  assert.equal(
    (await h.qr(order.id, "", "POST", actor("CONTRACT_OWNER"))).status,
    403,
  );
  assert.equal(
    (
      await h.qr(
        order.id,
        "",
        "POST",
        actor("FINANCE_APPROVER", "org-other", "u-x"),
      )
    ).status,
    404,
  );
  const open = await h.createOrder("m-qr-8", false);
  const early = await h.qr(open.id);
  assert.equal(early.status, 409);
  assert.equal(
    JSON.stringify(early.body).includes("ORDER_NOT_CONFIRMED"),
    true,
  );
  assert.equal(h.payos.links.size, 0);
});

test("9. payOS outage during create leaves a retryable intent; replay adopts or recreates once", async (t) => {
  const h = await harness(t);
  const order = await h.createOrder("m-qr-9");
  h.payos.state.failNext = 1;
  const failed = await h.qr(order.id);
  assert.ok(failed.status >= 500, String(failed.status));
  const pending = (await stored("bank-transfer-intents"))[0];
  assert.equal(pending.status, "PENDING");
  assert.equal(pending.paymentLinkId, null);
  const ok = await h.qr(order.id);
  assert.equal(ok.status, 200);
  assert.equal(h.payos.links.size, 1);
  assert.equal((await stored("bank-transfer-intents")).length, 1);
});

test('9b. payOS code 101 on lookup means "no link yet": the QR is created instead of failing', async (t) => {
  const h = await harness(t);
  h.payos.state.notFoundAs101 = true;
  const order = await h.createOrder("m-qr-9b");
  const res = await h.qr(order.id);
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.data.status, "PROCESSING");
  assert.equal(h.payos.links.size, 1);
});

test("9c. a stale manual-reconciliation flag from a transient payOS error is cleared once the QR exists", async (t) => {
  const h = await harness(t);
  const order = await h.createOrder("m-qr-9c");
  h.payos.state.failNext = 1;
  assert.ok((await h.qr(order.id)).status >= 500);
  const repo = h.payment.app.get(Repository);
  await repo.transact(["bank-transfer-intents"], (tables) => {
    const row = tables["bank-transfer-intents"][0];
    row.manualReconciliationRequired = true;
    row.recoveryStatus = "MANUAL_RECONCILIATION_REQUIRED";
    row.lastRecoveryError = "PAYOS_ERROR_101";
  });
  const ok = await h.qr(order.id);
  assert.equal(ok.status, 200);
  assert.equal(ok.body.data.manualReconciliationRequired, false);
  assert.equal(ok.body.data.lastRecoveryError, null);
});

test("10. tampered response signature is rejected (nothing stored as a link)", async (t) => {
  const h = await harness(t);
  const order = await h.createOrder("m-qr-10");
  h.payos.state.badSignature = true;
  const res = await h.qr(order.id);
  assert.ok(res.status >= 500);
  const row = (await stored("bank-transfer-intents"))[0];
  assert.equal(row.paymentLinkId, null);
});

test("11. recovery worker polls an unfinished QR and collects it durably", async (t) => {
  const h = await harness(t);
  const order = await h.createOrder("m-qr-11");
  const v = (await h.qr(order.id)).body.data;
  h.payos.pay(v.orderCode, 891900000, "FT-WORKER");
  const worker = h.payment.app.get(PaymentRecoveryWorker);
  const summary = await worker.reconcileOnce();
  assert.ok(summary.transfersProcessed >= 1);
  const row = (await stored("bank-transfer-intents"))[0];
  assert.equal(row.status, "COLLECTED");
  assert.equal((await h.events()).includes("payment.settled"), false);
});

test("12. historical payout rows stay readable and read-only", async (t) => {
  const h = await harness(t);
  const order = await h.createOrder("m-qr-12");
  const repo = h.payment.app.get(Repository);
  const now = new Date().toISOString();
  await repo.transact(["bank-transfer-intents"], (tables) => {
    tables["bank-transfer-intents"].push({
      id: randomUUID(),
      version: 1,
      createdAt: now,
      updatedAt: now,
      organizationId: order.organizationId,
      orderId: order.id,
      transferId: "batch_hist",
      idempotencyKey: `payment:${order.id}`,
      amountVnd: order.amountVnd,
      provider: "PAYOS",
      status: "SETTLED",
      attempts: 1,
      reference: "105575939",
      error: null,
      history: [],
    });
  });
  const read = await h.payment.call(
    `/payment-orders/${order.id}/bank-transfers`,
  );
  assert.equal(read.status, 200);
  assert.equal(read.body.data.provider, "PAYOS");
  assert.equal(read.body.data.status, "SETTLED");
  for (const path of ["/reconcile", "/retry"])
    assert.equal(
      (
        await h.payment.call(
          `/payment-orders/${order.id}/bank-transfers${path}`,
          { method: "POST" },
        )
      ).status,
      409,
    );
  assert.equal((await h.qr(order.id)).status, 409);
});

test("13. flag on (PAYOS_QR_ENABLED=true with BANK_PROVIDER=SIMULATOR): the real QR replaces the simulator", async (t) => {
  const h = await harness(t, { flag: true });
  const mode = await h.payment.call("/payment-orders/any/qr-collection/mode");
  assert.deepEqual(mode.body.data, {
    mode: "QR",
    qr: true,
    simulator: false,
    supplierPayout: false,
  });
  const order = await h.createOrder("m-flag-1");
  const created = await h.qr(order.id);
  assert.equal(created.status, 200, JSON.stringify(created.body));
  assert.equal(created.body.data.provider, "PAYOS_QR");
  const send = await h.payment.call(
    `/payment-orders/${order.id}/bank-transfers`,
    { method: "POST" },
  );
  assert.equal(send.status, 409);
  assert.equal(JSON.stringify(send.body).includes("USE_QR_COLLECTION"), true);
  assert.equal((await stored("bank-transfer-intents")).length, 1);
});

test("14. the flag decides the mode: true = QR, false or unset = simulator, conflicts and junk refuse to start", () => {
  const env = (o) => ({ LIVE_PAYOUT_ENABLED: "false", ...o });
  assert.equal(resolveBankProvider(undefined, env({})).name, "SIMULATOR");
  assert.equal(
    resolveBankProvider(undefined, env({ PAYOS_QR_ENABLED: "false" })).name,
    "SIMULATOR",
  );
  assert.equal(
    resolveBankProvider(undefined, env({ PAYOS_QR_ENABLED: "true" })).name,
    "PAYOS_QR",
  );
  assert.equal(
    resolveBankProvider(
      undefined,
      env({ BANK_PROVIDER: "SIMULATOR", PAYOS_QR_ENABLED: "true" }),
    ).name,
    "PAYOS_QR",
  );
  assert.equal(
    resolveBankProvider(undefined, env({ BANK_PROVIDER: "PAYOS_QR" })).name,
    "PAYOS_QR",
  );
  assert.equal(
    resolveBankProvider(
      undefined,
      env({ BANK_PROVIDER: "PAYOS_QR", PAYOS_QR_ENABLED: "true" }),
    ).name,
    "PAYOS_QR",
  );
  assert.throws(
    () =>
      resolveBankProvider(
        undefined,
        env({ BANK_PROVIDER: "PAYOS_QR", PAYOS_QR_ENABLED: "false" }),
      ),
    /INVALID_BANK_PROVIDER_CONFIG/,
  );
  assert.throws(
    () => resolveBankProvider(undefined, env({ PAYOS_QR_ENABLED: "yes" })),
    /INVALID_BANK_PROVIDER_CONFIG/,
  );
  assert.throws(
    () =>
      resolveBankProvider(
        undefined,
        env({ PAYOS_QR_ENABLED: "true", LIVE_PAYOUT_ENABLED: "true" }),
      ),
    /LIVE_PAYOUT_MUST_BE_DISABLED/,
  );
  assert.throws(
    () =>
      resolveBankProvider(
        undefined,
        env({ BANK_PROVIDER: "PAYOS", PAYOS_QR_ENABLED: "true" }),
      ),
    /PAYOS_PAYOUT_RETIRED/,
  );
});

test("15. flag off (unset): simulator only, QR endpoints and webhook refuse", async (t) => {
  const box = await sandbox();
  const prev = {
    f: process.env.PAYOS_QR_ENABLED,
    b: process.env.BANK_PROVIDER,
  };
  delete process.env.PAYOS_QR_ENABLED;
  process.env.BANK_PROVIDER = "SIMULATOR";
  const payment = await serve(new FakeSource());
  t.after(async () => {
    await payment.close();
    await box.drop();
    for (const [k, v] of [
      ["PAYOS_QR_ENABLED", prev.f],
      ["BANK_PROVIDER", prev.b],
    ])
      v === undefined ? delete process.env[k] : (process.env[k] = v);
  });
  const mode = await payment.call("/payment-orders/any/qr-collection/mode");
  assert.deepEqual(mode.body.data, {
    mode: "SIMULATOR",
    qr: false,
    simulator: true,
    supplierPayout: false,
  });
  const hook = await payment.call("/payos/webhook", {
    method: "POST",
    as: null,
    body: { data: {}, signature: "x" },
  });
  assert.equal(hook.status, 409);
  assert.equal(
    JSON.stringify(hook.body).includes("QR_COLLECTION_DISABLED"),
    true,
  );
});

test("19. choice mode (PAYOS_QR_ENABLED=choice): both channels are offered and the first one used for an order locks it", async (t) => {
  const h = await harness(t, { choice: true });
  const mode = await h.payment.call("/payment-orders/any/qr-collection/mode");
  assert.deepEqual(mode.body.data, {
    mode: "SIMULATOR",
    qr: true,
    simulator: true,
    supplierPayout: false,
  });
  assert.equal(
    resolveBankProvider(undefined, {
      LIVE_PAYOUT_ENABLED: "false",
      PAYOS_QR_ENABLED: "choice",
    }).name,
    "SIMULATOR",
  );
  const order = await h.createOrder("m-choice-1");
  const created = await h.qr(order.id);
  assert.equal(created.status, 200, JSON.stringify(created.body));
  assert.equal(created.body.data.provider, "PAYOS_QR");
  // The order is now a QR collection: the simulator cannot also pay it.
  const send = await h.payment.call(
    `/payment-orders/${order.id}/bank-transfers`,
    { method: "POST" },
  );
  assert.equal(send.status, 409, JSON.stringify(send.body));
  assert.equal((await stored("bank-transfer-intents")).length, 1);
  assert.throws(
    () =>
      resolveBankProvider(undefined, {
        LIVE_PAYOUT_ENABLED: "false",
        BANK_PROVIDER: "PAYOS_QR",
        PAYOS_QR_ENABLED: "choice",
      }),
    /INVALID_BANK_PROVIDER_CONFIG/,
  );
});
