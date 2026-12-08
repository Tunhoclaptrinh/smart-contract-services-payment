import {
  ConflictException,
  ForbiddenException,
  ServiceUnavailableException,
} from "@nestjs/common";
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
