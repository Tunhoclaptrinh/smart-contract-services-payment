import clientModule from "../dist/bank-simulator/payos-client.js";
import providerModule from "../dist/bank-simulator/payos-provider.js";

const { PayOSClient, payosConfigFromEnv } = clientModule;
const { mapPayOSPayoutToInternal } = providerModule;

const DEFAULT_PAYOUT_ID = "batch_4d2ea0da5f684c1f963b20e0bd4b0d0a";
const DEFAULT_REFERENCE_ID = "tv5_1796732871297";
const DEFAULT_AMOUNT_VND = "2000";

function assertSafeReadOnlyEnv(env) {
  if (env.LIVE_PAYOUT_ENABLED === "true") {
    throw new Error(
      "Refusing to run read-only verification while LIVE_PAYOUT_ENABLED=true.",
    );
  }
}

function sanitizeError(err) {
  if (err && typeof err === "object") {
    const code =
      typeof err.message === "string" ? err.message : "UNKNOWN_ERROR";
    const status =
      typeof err.getStatus === "function" ? err.getStatus() : undefined;
    return status !== undefined ? `${code} (HTTP ${status})` : code;
  }
  return String(err);
}

async function runStage(name, fn) {
  try {
    const result = await fn();
    return result;
  } catch (err) {
    console.error(`${name}: FAIL — ${sanitizeError(err)}`);
    throw err;
  }
}

async function main() {
  assertSafeReadOnlyEnv(process.env);
  const config = payosConfigFromEnv(process.env);
  const client = new PayOSClient(config);

  const payoutId =
    process.env.PAYOS_VERIFY_PAYOUT_ID?.trim() || DEFAULT_PAYOUT_ID;
  const referenceId =
    process.env.PAYOS_VERIFY_REFERENCE_ID?.trim() || DEFAULT_REFERENCE_ID;
  const expectedAmountVnd =
    process.env.PAYOS_VERIFY_AMOUNT_VND?.trim() || DEFAULT_AMOUNT_VND;

  // 1. Read account balance (GET /v1/payouts-account/balance + x-signature header check)
  const balance = await runStage("BALANCE CHECK", () =>
    client.getAccountBalance(),
  );
  console.log(
    `BALANCE CHECK: PASS (${balance.balance} ${balance.currency ?? "VND"})`,
  );

  // 2. Retrieve existing payout by ID (GET /v1/payouts/{payoutId} + x-signature header check)
  const byId = await runStage("PAYOUT LOOKUP BY ID", () =>
    client.getPayoutById(payoutId),
  );
  console.log("PAYOUT LOOKUP BY ID: PASS");

  // 3. Retrieve same payout by exact referenceId (GET /v1/payouts?referenceId=... + x-signature header check)
  const byRef = await runStage("PAYOUT LOOKUP BY REFERENCE", async () => {
    const found = await client.findPayoutByReferenceId(referenceId);
    if (!found) {
      throw new Error(`PAYOUT_NOT_FOUND_BY_REFERENCE:${referenceId}`);
    }
    if (found.id !== byId.id || found.referenceId !== byId.referenceId) {
      throw new Error("PAYOUT_ID_REFERENCE_MISMATCH");
    }
    return found;
  });
  console.log("PAYOUT LOOKUP BY REFERENCE: PASS");

  // 4. Verify transaction identity, amount, and internal mapping to SETTLED
  const mapped = await runStage("STATUS MAPPING", async () => {
    const result = mapPayOSPayoutToInternal(byRef, {
      referenceId,
      amountVnd: expectedAmountVnd,
    });
    if (
      result.status !== "SETTLED" ||
      result.transactionState !== "SUCCEEDED"
    ) {
      throw new Error(
        `UNEXPECTED_MAPPING:status=${result.status},tx=${result.transactionState},approval=${result.approvalState}`,
      );
    }
    return result;
  });

  console.log("STATUS MAPPING: PASS");
  console.log("PAYOS ADAPTER CONNECTION: PASS");
  console.log("RESPONSE SIGNATURE: PASS");
  console.log(`TRANSACTION STATE: ${mapped.transactionState}`);
  console.log(`INTERNAL STATUS: ${mapped.status}`);
  console.log(`AMOUNT: ${expectedAmountVnd} VND`);
}

main().catch(() => {
  console.error("PAYOS READ-ONLY VERIFICATION: FAIL");
  process.exit(1);
});
