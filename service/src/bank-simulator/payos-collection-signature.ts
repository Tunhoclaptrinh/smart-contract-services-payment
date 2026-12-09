import { createHmac, timingSafeEqual } from "node:crypto";

/**
 * payOS payment-channel signing (payment requests, their responses and webhooks).
 * NOT the payout canonicalisation in payos-signature.ts: keys are sorted, joined as `key=value`
 * with `&`, and values are NOT URL-encoded. null / undefined / "null" / "undefined" become "".
 */
function isPlain(value: unknown): value is Record<string, unknown> {
  return (
    value !== null &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    Object.getPrototypeOf(value) === Object.prototype
  );
}

function sortDeep(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortDeep);
  if (isPlain(value)) {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value).sort())
      out[key] = sortDeep(value[key]);
    return out;
  }
  return value;
}

export function canonicalizeCollectionData(
  data: Record<string, unknown>,
): string {
  const sorted = sortDeep(data) as Record<string, unknown>;
  return Object.keys(sorted)
    .map((key) => {
      const value = sorted[key];
      let text: string;
      if (value === null || value === undefined) text = "";
      else if (Array.isArray(value) || isPlain(value))
        text = JSON.stringify(value);
      else text = String(value);
      if (text === "null" || text === "undefined") text = "";
      return `${key}=${text}`;
    })
    .join("&");
}

export function signCollectionData(
  data: Record<string, unknown>,
  checksumKey: string,
): string {
  if (!checksumKey) throw new Error("PAYOS_CHECKSUM_KEY_REQUIRED");
  return createHmac("sha256", checksumKey)
    .update(canonicalizeCollectionData(data))
    .digest("hex");
}

export function verifyCollectionSignature(
  data: Record<string, unknown>,
  signature: unknown,
  checksumKey: string,
): boolean {
  if (
    typeof signature !== "string" ||
    !/^[a-f0-9]{64}$/i.test(signature) ||
    !checksumKey
  )
    return false;
  const expected = Buffer.from(signCollectionData(data, checksumKey), "hex");
  const actual = Buffer.from(signature.toLowerCase(), "hex");
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}

/** Signature of POST /v2/payment-requests: only these five fields are signed. */
export function signPaymentRequest(
  request: {
    amount: number;
    cancelUrl: string;
    description: string;
    orderCode: number;
    returnUrl: string;
  },
  checksumKey: string,
): string {
  return signCollectionData(
    {
      amount: request.amount,
      cancelUrl: request.cancelUrl,
      description: request.description,
      orderCode: request.orderCode,
      returnUrl: request.returnUrl,
    },
    checksumKey,
  );
}
