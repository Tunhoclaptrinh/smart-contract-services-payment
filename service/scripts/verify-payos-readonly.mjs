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
  const balance = await client.getAccountBalance();

  // 2. Retrieve existing payout by ID (GET /v1/payouts/{payoutId} + x-signature header check)
  const byId = await client.getPayoutById(payoutId);

  // 3. Retrieve same payout by exact referenceId (GET /v1/payouts?referenceId=... + x-signature header check)
  const byRef = await client.findPayoutByReferenceId(referenceId);
  if (!byRef) {
    throw new Error(`Payout not found by referenceId: ${referenceId}`);
  }
  if (byId.id !== byRef.id || byId.referenceId !== byRef.referenceId) {
    throw new Error(
      `Lookup mismatch between ID (${byId.id}) and reference (${byRef.id})`,
    );
  }

  // 4. Verify transaction identity, amount, and internal mapping to SETTLED
  const mapped = mapPayOSPayoutToInternal(byId, {
    referenceId,
    amountVnd: expectedAmountVnd,
  });

  if (mapped.status !== "SETTLED" || mapped.transactionState !== "SUCCEEDED") {
    throw new Error(
      `Unexpected mapping: status=${mapped.status} txState=${mapped.transactionState} approvalState=${mapped.approvalState}`,
    );
  }

  console.log("PAYOS ADAPTER CONNECTION: PASS");
  console.log(`BALANCE CHECK: PASS (${balance.balance} VND)`);
  console.log("PAYOUT LOOKUP BY ID: PASS");
  console.log("PAYOUT LOOKUP BY REFERENCE: PASS");
  console.log("RESPONSE SIGNATURE: PASS");
  console.log(`TRANSACTION STATE: ${mapped.transactionState}`);
  console.log(`INTERNAL STATUS: ${mapped.status}`);
  console.log(`AMOUNT: ${expectedAmountVnd} VND`);
}

main().catch((err) => {
  console.error(
    "PAYOS READ-ONLY VERIFICATION: FAIL",
    err instanceof Error ? err.message : String(err),
  );
  process.exit(1);
});
