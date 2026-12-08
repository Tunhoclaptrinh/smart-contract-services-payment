import { createHmac, timingSafeEqual } from "node:crypto";

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return (
    value !== null &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    Object.getPrototypeOf(value) === Object.prototype
  );
}

/**
 * Recursively sorts object keys alphabetically while preserving array element order.
 */
export function deepSortObject(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => deepSortObject(item));
  }
  if (isPlainObject(value)) {
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(value).sort()) {
      sorted[key] = deepSortObject(value[key]);
    }
    return sorted;
  }
  return value;
}

/**
 * Builds the canonical query string used by payOS Payout API v1 HMAC-SHA256 signing:
 * - Top-level keys sorted alphabetically
 * - Nested objects deep-sorted, arrays preserve order and serialize via JSON.stringify
 * - null / undefined map to ""
 * - Keys and values encoded with encodeURIComponent
 */
export function canonicalizePayOSData(data: Record<string, unknown>): string {
  const sorted = deepSortObject(data) as Record<string, unknown>;
  return Object.keys(sorted)
    .sort()
    .map((key) => {
      const value = sorted[key];
      let formatted: string;
      if (value === null || value === undefined) {
        formatted = "";
      } else if (Array.isArray(value) || isPlainObject(value)) {
        formatted = JSON.stringify(value);
      } else {
        formatted = String(value);
      }
      return `${encodeURIComponent(key)}=${encodeURIComponent(formatted)}`;
    })
    .join("&");
}

export function signPayOSData(
  data: Record<string, unknown>,
  checksumKey: string,
): string {
  if (!checksumKey) {
    throw new Error("PAYOS_CHECKSUM_KEY_REQUIRED");
  }
  const canonical = canonicalizePayOSData(data);
  return createHmac("sha256", checksumKey).update(canonical).digest("hex");
}

export function verifyPayOSSignature(
  data: Record<string, unknown>,
  signature: unknown,
  checksumKey: string,
): boolean {
  if (
    typeof signature !== "string" ||
    !/^[a-f0-9]{64}$/i.test(signature) ||
    !checksumKey
  ) {
    return false;
  }
  const expected = signPayOSData(data, checksumKey);
  const actualBuf = Buffer.from(signature.toLowerCase(), "hex");
  const expectedBuf = Buffer.from(expected.toLowerCase(), "hex");
  if (actualBuf.length !== expectedBuf.length) return false;
  return timingSafeEqual(actualBuf, expectedBuf);
}
