import {
  HttpException,
  Inject,
  Injectable,
  Logger,
  Optional,
  type OnModuleDestroy,
  type OnModuleInit,
} from "@nestjs/common";
import { Repository } from "@sc/nest-common";
import { randomUUID } from "node:crypto";
import { BankTransfersService } from "../bank-simulator/bank-transfers.service";
import { PaymentCollectionsService } from "../bank-simulator/payment-collections.service";
import {
  BANK_TRANSFER_INTENTS,
  type TransferIntent,
} from "../bank-simulator/transfer-intent";
import { PAYMENT_ORDERS, type PaymentOrder } from "./payment-order";
import { PaymentOrdersService } from "./payment-orders.service";
import {
  PAYMENT_RESERVATION_INTENTS,
  recoverySystemActor,
  type ReservationIntent,
} from "./reservation-intent";

export const PAYMENT_RECOVERY_CONFIG = "PAYMENT_RECOVERY_CONFIG";

export interface PaymentRecoveryConfig {
  enabled: boolean;
  intervalMs: number;
  leaseMs: number;
  baseBackoffMs: number;
  maxBackoffMs: number;
  maxAttempts: number;
}

export interface RecoveryRunSummary {
  reservationsProcessed: number;
  transfersProcessed: number;
  manualEscalations: number;
}

function boundedInt(
  value: string | undefined,
  fallback: number,
  min: number,
  max: number,
): number {
  const parsed = value === undefined ? fallback : Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) {
    throw new Error("INVALID_PAYMENT_RECOVERY_CONFIG");
  }
  return parsed;
}

export function paymentRecoveryConfigFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): PaymentRecoveryConfig {
  const rawEnabled = env.PAYMENT_RECOVERY_ENABLED ?? "true";
  if (rawEnabled !== "true" && rawEnabled !== "false") {
    throw new Error("INVALID_PAYMENT_RECOVERY_CONFIG");
  }
  const baseBackoffMs = boundedInt(
    env.PAYMENT_RECOVERY_BASE_BACKOFF_MS,
    1000,
    10,
    60_000,
  );
  const maxBackoffMs = boundedInt(
    env.PAYMENT_RECOVERY_MAX_BACKOFF_MS,
    30_000,
    baseBackoffMs,
    600_000,
  );
  return {
    enabled: rawEnabled === "true",
    intervalMs: boundedInt(env.PAYMENT_RECOVERY_INTERVAL_MS, 5000, 25, 300_000),
    leaseMs: boundedInt(env.PAYMENT_RECOVERY_LEASE_MS, 15_000, 50, 300_000),
    baseBackoffMs,
    maxBackoffMs,
    maxAttempts: boundedInt(env.PAYMENT_RECOVERY_MAX_ATTEMPTS, 5, 1, 50),
  };
}

function errorCode(error: unknown): string {
  if (error instanceof HttpException) return error.message;
  if (error instanceof Error) return error.message;
  return "RECOVERY_ERROR";
}

/**
 * Automatic background reconciliation worker for unfinished S4 reservations and bank transfers.
 * Uses persistent recovery metadata, exponential backoff, bounded retries, and lease locking.
 */
@Injectable()
export class PaymentRecoveryWorker implements OnModuleInit, OnModuleDestroy {
  private readonly log = new Logger("PaymentRecoveryWorker");
  private readonly workerId = `worker-${randomUUID()}`;
  private readonly config: PaymentRecoveryConfig;
  private timer?: NodeJS.Timeout;
  private inFlight?: Promise<RecoveryRunSummary>;

  constructor(
    @Inject(Repository) private readonly repo: Repository,
    @Inject(PaymentOrdersService)
    private readonly orders: PaymentOrdersService,
    @Inject(BankTransfersService)
    private readonly transfers: BankTransfersService,
    @Optional()
    @Inject(PAYMENT_RECOVERY_CONFIG)
    config?: Partial<PaymentRecoveryConfig>,
    @Optional()
    @Inject(PaymentCollectionsService)
    private readonly collections?: PaymentCollectionsService,
  ) {
    const defaults = paymentRecoveryConfigFromEnv();
    this.config = { ...defaults, ...config };
  }

  onModuleInit() {
    if (!this.config.enabled) return;
    this.timer = setInterval(() => {
      void this.reconcileOnce().catch((error: unknown) => {
        this.log.warn(`recovery pass failed: ${errorCode(error)}`);
      });
    }, this.config.intervalMs);
    this.timer.unref();
  }

  async onModuleDestroy() {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
    if (this.inFlight) {
      await this.inFlight.catch(() => {});
    }
  }

  async reconcileOnce(now = Date.now()): Promise<RecoveryRunSummary> {
    if (this.inFlight) return this.inFlight;
    const run = this.executePass(now).finally(() => {
      if (this.inFlight === run) this.inFlight = undefined;
    });
    this.inFlight = run;
    return run;
  }

  private async executePass(now: number): Promise<RecoveryRunSummary> {
    const summary: RecoveryRunSummary = {
      reservationsProcessed: 0,
      transfersProcessed: 0,
      manualEscalations: 0,
    };

    const reservations = (await this.repo.list(
      PAYMENT_RESERVATION_INTENTS,
    )) as ReservationIntent[];
    for (const candidate of reservations) {
      if (!this.isReservationDue(candidate, now)) continue;
      const claimed = await this.claimReservation(candidate.id, now);
      if (!claimed) continue;
      summary.reservationsProcessed++;
      try {
        const finalState = await this.orders.reconcilePendingIntent(claimed);
        if (finalState !== "CONFIRMED" && finalState !== "CANCELLED") {
          const escalated = await this.recordFailure(
            PAYMENT_RESERVATION_INTENTS,
            claimed.id,
            `NON_TERMINAL_${finalState}`,
            now,
          );
          if (escalated) summary.manualEscalations++;
        }
      } catch (error) {
        const escalated = await this.recordFailure(
          PAYMENT_RESERVATION_INTENTS,
          claimed.id,
          errorCode(error),
          now,
        );
        if (escalated) summary.manualEscalations++;
      }
    }

    const transfers = (await this.repo.list(
      BANK_TRANSFER_INTENTS,
    )) as TransferIntent[];
    for (const candidate of transfers) {
      if (!this.isTransferDue(candidate, now)) continue;
      const claimed = await this.claimTransfer(candidate.id, now);
      if (!claimed) continue;
      summary.transfersProcessed++;
      try {
        const order = (
          (await this.repo.list(PAYMENT_ORDERS)) as PaymentOrder[]
        ).find(
          (row) =>
            row.id === claimed.orderId &&
            row.organizationId === claimed.organizationId,
        );
        if (!order) {
          const escalated = await this.recordFailure(
            BANK_TRANSFER_INTENTS,
            claimed.id,
            "RECORD_NOT_FOUND",
            now,
          );
          if (escalated) summary.manualEscalations++;
          continue;
        }
        const actor = recoverySystemActor(claimed.organizationId);
        if (claimed.provider === "PAYOS_QR" && !this.collections)
          throw new Error("COLLECTIONS_SERVICE_UNAVAILABLE");
        const view =
          claimed.provider === "PAYOS_QR"
            ? await this.collections!.reconcileIntent(claimed, order, actor)
            : await this.transfers.reconcileIntent(claimed, order, actor);
        if (
          view.status !== "SETTLED" &&
          view.status !== "FAILED" &&
          view.status !== "COLLECTED"
        ) {
          const escalated = await this.recordFailure(
            BANK_TRANSFER_INTENTS,
            claimed.id,
            `TRANSFER_${view.status}`,
            now,
          );
          if (escalated) summary.manualEscalations++;
        }
      } catch (error) {
        const escalated = await this.recordFailure(
          BANK_TRANSFER_INTENTS,
          claimed.id,
          errorCode(error),
          now,
        );
        if (escalated) summary.manualEscalations++;
      }
    }

    return summary;
  }

  private isReservationDue(row: ReservationIntent, now: number): boolean {
    if (row.state === "CONFIRMED" || row.state === "CANCELLED") return false;
    if (row.manualReconciliationRequired) return false;
    if (row.nextRetryAt && Date.parse(row.nextRetryAt) > now) return false;
    if (row.recoveryLeaseUntil && row.recoveryLeaseUntil > now) return false;
    return true;
  }

  private isTransferDue(row: TransferIntent, now: number): boolean {
    if (
      row.status === "SETTLED" ||
      row.status === "FAILED" ||
      row.status === "COLLECTED"
    )
      return false;
    // Retired payout rows are read-only history: nothing may reconcile them.
    if (row.provider === "PAYOS") return false;
    if (row.manualReconciliationRequired) return false;
    if (row.nextRetryAt && Date.parse(row.nextRetryAt) > now) return false;
    if (row.recoveryLeaseUntil && row.recoveryLeaseUntil > now) return false;
    if (row.inFlightUntil && row.inFlightUntil > now) return false;
    return true;
  }

  private async claimReservation(
    id: string,
    now: number,
  ): Promise<ReservationIntent | null> {
    return this.repo.transact([PAYMENT_RESERVATION_INTENTS], (tables) => {
      const row = (
        tables[PAYMENT_RESERVATION_INTENTS] as ReservationIntent[]
      ).find((item) => item.id === id);
      if (!row || !this.isReservationDue(row, now)) return null;
      row.recoveryLeaseOwner = this.workerId;
      row.recoveryLeaseUntil = now + this.config.leaseMs;
      row.recoveryStatus = "RETRYING";
      row.version++;
      row.updatedAt = new Date(now).toISOString();
      return { ...row };
    });
  }

  private async claimTransfer(
    id: string,
    now: number,
  ): Promise<TransferIntent | null> {
    return this.repo.transact([BANK_TRANSFER_INTENTS], (tables) => {
      const row = (tables[BANK_TRANSFER_INTENTS] as TransferIntent[]).find(
        (item) => item.id === id,
      );
      if (!row || !this.isTransferDue(row, now)) return null;
      row.recoveryLeaseOwner = this.workerId;
      row.recoveryLeaseUntil = now + this.config.leaseMs;
      row.recoveryStatus = "RETRYING";
      row.version++;
      row.updatedAt = new Date(now).toISOString();
      return { ...row, history: [...row.history] };
    });
  }

  private async recordFailure(
    collection:
      typeof PAYMENT_RESERVATION_INTENTS | typeof BANK_TRANSFER_INTENTS,
    id: string,
    reason: string,
    now: number,
  ): Promise<boolean> {
    return this.repo.transact([collection], (tables) => {
      const row = (
        tables[collection] as (ReservationIntent | TransferIntent)[]
      ).find((item) => item.id === id);
      if (!row) return false;
      const attempts = (row.recoveryAttempts ?? 0) + 1;
      row.recoveryAttempts = attempts;
      row.lastRecoveryError = reason;
      row.recoveryLeaseOwner = null;
      row.recoveryLeaseUntil = null;
      if (attempts >= this.config.maxAttempts) {
        row.recoveryStatus = "MANUAL_RECONCILIATION_REQUIRED";
        row.manualReconciliationRequired = true;
        row.nextRetryAt = null;
        row.version++;
        row.updatedAt = new Date(now).toISOString();
        return true;
      }
      const delay = Math.min(
        this.config.maxBackoffMs,
        this.config.baseBackoffMs * 2 ** (attempts - 1),
      );
      row.recoveryStatus = "RETRYING";
      row.manualReconciliationRequired = false;
      row.nextRetryAt = new Date(now + delay).toISOString();
      row.version++;
      row.updatedAt = new Date(now).toISOString();
      return false;
    });
  }
}
