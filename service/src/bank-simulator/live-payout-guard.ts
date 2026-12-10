import {
  ConflictException,
  ForbiddenException,
  ServiceUnavailableException,
} from "@nestjs/common";
import { readFileSync, statSync } from "node:fs";
import type { Actor, RecordEntity } from "@sc/nest-common";
import type { BeneficiarySnapshot } from "../payment-orders/beneficiary-snapshot";
import {
  isStorableAmount,
  type PaymentOrder,
} from "../payment-orders/payment-order";

export const LIVE_PAYOUT_DAILY_USAGE = "live-payout-daily-usage";

export interface LivePayoutLimits {
  maxAmountVnd: bigint;
  dailyLimitVnd: bigint;
}

export interface DailyUsageRecord extends RecordEntity {
  organizationId: string;
  dateUtc: string;
  totalAmountVnd: string;
}

export function livePayoutLimitsFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): LivePayoutLimits {
  const rawMax = env.LIVE_PAYOUT_MAX_AMOUNT_VND?.trim();
  const rawDaily = env.LIVE_PAYOUT_DAILY_LIMIT_VND?.trim();
  if (!isStorableAmount(rawMax) || BigInt(rawMax) <= 0n) {
    throw new ServiceUnavailableException("LIVE_PAYOUT_LIMITS_NOT_CONFIGURED");
  }
  if (!isStorableAmount(rawDaily) || BigInt(rawDaily) <= 0n) {
    throw new ServiceUnavailableException("LIVE_PAYOUT_LIMITS_NOT_CONFIGURED");
  }
  const maxAmountVnd = BigInt(rawMax);
  const dailyLimitVnd = BigInt(rawDaily);
  if (maxAmountVnd > dailyLimitVnd) {
    throw new ServiceUnavailableException("INVALID_LIVE_PAYOUT_LIMITS");
  }
  return { maxAmountVnd, dailyLimitVnd };
}

export function assertNonDemoLivePayout(
  actor: Actor,
  order: PaymentOrder,
  beneficiary: BeneficiarySnapshot,
  env: NodeJS.ProcessEnv = process.env,
) {
  if (env.DEMO_LOGIN === "true") {
    throw new ForbiddenException("DEMO_MODE_LIVE_PAYOUT_FORBIDDEN");
  }
  if (
    beneficiary.isDemo === true ||
    actor.id.startsWith("demo-") ||
    actor.email.endsWith("@example.test") ||
    order.organizationId.startsWith("demo-") ||
    order.contractId.startsWith("demo-") ||
    order.milestoneId.startsWith("demo-")
  ) {
    throw new ForbiddenException("DEMO_DATA_LIVE_PAYOUT_FORBIDDEN");
  }
}

export function assertLivePayoutEnabled(
  env: NodeJS.ProcessEnv = process.env,
): LivePayoutLimits {
  if (env.LIVE_PAYOUT_ENABLED !== "true") {
    throw new ServiceUnavailableException("LIVE_PAYOUT_DISABLED");
  }
  if ((env.BANK_PROVIDER ?? "SIMULATOR") !== "PAYOS") {
    throw new ServiceUnavailableException("LIVE_PAYOUT_PROVIDER_MISMATCH");
  }
  if (
    !env.PAYOS_CLIENT_ID?.trim() ||
    !env.PAYOS_API_KEY?.trim() ||
    !env.PAYOS_CHECKSUM_KEY?.trim()
  ) {
    throw new ServiceUnavailableException("PAYOS_CREDENTIALS_MISSING");
  }
  return livePayoutLimitsFromEnv(env);
}

export interface FundingSourceMapping {
  organizationId: string;
  provider: "PAYOS";
  payoutAccountId: string;
  allowedApproverIds: string[];
  status: "ACTIVE" | "DISABLED";
}

/**
 * Verifies that the buyer organization and approving finance actor are explicitly
 * authorized to disburse from the configured payOS payout account.
 * Mandatory for every live payOS payout; cannot be disabled via env flags.
 */
export function assertSourceOfFundsAuthorized(
  actor: Actor,
  order: PaymentOrder,
  env: NodeJS.ProcessEnv = process.env,
) {
  const filePath = env.FUNDING_SOURCES_FILE?.trim();
  if (!filePath) {
    throw new ServiceUnavailableException("SOURCE_OF_FUNDS_NOT_CONFIGURED");
  }
  let entries: unknown;
  try {
    if ((statSync(filePath).mode & 0o022) !== 0) {
      throw new ServiceUnavailableException(
        "SOURCE_OF_FUNDS_FILE_PERMISSIONS_UNSAFE",
      );
    }
    entries = JSON.parse(readFileSync(filePath, "utf8"));
  } catch (err) {
    if (err instanceof ServiceUnavailableException) throw err;
    throw new ServiceUnavailableException("SOURCE_OF_FUNDS_NOT_CONFIGURED");
  }
  const clientId = env.PAYOS_CLIENT_ID?.trim() ?? "";
  const list = Array.isArray(entries) ? entries : [];
  const match = list.find(
    (item): item is FundingSourceMapping =>
      Boolean(item) &&
      typeof item === "object" &&
      (item as FundingSourceMapping).organizationId === order.organizationId &&
      (item as FundingSourceMapping).provider === "PAYOS" &&
      (item as FundingSourceMapping).payoutAccountId === clientId &&
      (item as FundingSourceMapping).status === "ACTIVE",
  );
  if (!match) {
    throw new ForbiddenException("SOURCE_ACCOUNT_NOT_AUTHORIZED");
  }
  if (
    !Array.isArray(match.allowedApproverIds) ||
    !match.allowedApproverIds.includes(actor.id)
  ) {
    throw new ForbiddenException("APPROVER_NOT_AUTHORIZED_FOR_SOURCE");
  }
}

export function assertTransactionLimit(
  amountVnd: string,
  limits: LivePayoutLimits,
) {
  if (!isStorableAmount(amountVnd) || BigInt(amountVnd) <= 0n) {
    throw new ConflictException("INVALID_PAYOUT_AMOUNT");
  }
  if (BigInt(amountVnd) > limits.maxAmountVnd) {
    throw new ConflictException("PAYOUT_AMOUNT_LIMIT_EXCEEDED");
  }
}

export function reserveDailyPayoutLimitInTables(
  tables: Record<string, RecordEntity[]>,
  organizationId: string,
  amountVnd: string,
  dailyLimitVnd: bigint,
  nowIso: string,
) {
  const dateUtc = nowIso.slice(0, 10);
  const rows = (tables[LIVE_PAYOUT_DAILY_USAGE] ??= []) as DailyUsageRecord[];
  let usage = rows.find(
    (row) => row.organizationId === organizationId && row.dateUtc === dateUtc,
  );
  const current = usage ? BigInt(usage.totalAmountVnd) : 0n;
  const next = current + BigInt(amountVnd);
  if (next > dailyLimitVnd) {
    throw new ConflictException("DAILY_PAYOUT_LIMIT_EXCEEDED");
  }
  if (!usage) {
    usage = {
      id: `${organizationId}:${dateUtc}`,
      version: 1,
      createdAt: nowIso,
      updatedAt: nowIso,
      organizationId,
      dateUtc,
      totalAmountVnd: next.toString(),
    };
    rows.push(usage);
  } else {
    usage.totalAmountVnd = next.toString();
    usage.version++;
    usage.updatedAt = nowIso;
  }
}
