import type { RecordEntity } from "@sc/nest-common";
import type { BeneficiarySnapshot } from "../payment-orders/beneficiary-snapshot";
import type { BankProviderName } from "./bank-provider";

export const BANK_TRANSFER_INTENTS = "bank-transfer-intents";
export const BANK_TRANSFER_STATUSES = [
  "PENDING",
  "PROCESSING",
  "SETTLED",
  "FAILED",
  /** QR collection paid in full. NOT a supplier payout: never emits payment.settled. */
  "COLLECTED",
] as const;
export type BankTransferStatus = (typeof BANK_TRANSFER_STATUSES)[number];

export const RECOVERY_STATUSES = [
  "IDLE",
  "RETRYING",
  "MANUAL_RECONCILIATION_REQUIRED",
  "RECOVERED",
] as const;
export type RecoveryStatus = (typeof RECOVERY_STATUSES)[number];

export interface TransferAttempt {
  number: number;
  actorId: string;
  at: string;
  outcome: string;
}

/** One durable bank instruction per Payment Order. The bank key, provider and payload never change. */
export interface TransferIntent extends RecordEntity {
  organizationId: string;
  orderId: string;
  transferId: string | null;
  idempotencyKey: string;
  providerIdempotencyKey?: string | null;
  amountVnd: string;
  provider?: BankProviderName;
  providerChannelId?: string | null;
  referenceId?: string | null;
  beneficiarySnapshot?: BeneficiarySnapshot;
  requestHash?: string | null;
  requestPayload?: Record<string, unknown> | null;
  providerPayoutId?: string | null;
  providerTransactionId?: string | null;
  approvalState?: string | null;
  transactionState?: string | null;
  providerReference?: string | null;
  status: BankTransferStatus;
  attempts: number;
  reference: string | null;
  error: string | null;
  history: TransferAttempt[];
  inFlightUntil?: number;
  /** Frozen when the authenticated finance approver sends the bank instruction. */
  recipientIds?: string[];
  /** Durable automatic reconciliation state. */
  recoveryAttempts?: number;
  recoveryStatus?: RecoveryStatus;
  manualReconciliationRequired?: boolean;
  nextRetryAt?: string | null;
  lastRecoveryError?: string | null;
  recoveryLeaseOwner?: string | null;
  recoveryLeaseUntil?: number | null;
  recoveredDispatchAuthorized?: boolean;
  recoveredDispatchAuthorizedAt?: string | null;
  recoveredDispatchAuthorizedBy?: string | null;
  /** payOS QR collection (provider PAYOS_QR). The money goes to the TV5 channel, not a supplier. */
  purpose?: "PAYOUT" | "COLLECTION";
  orderCode?: number;
  paymentLinkId?: string | null;
  checkoutUrl?: string | null;
  qrCode?: string | null;
  collectionStatus?: string | null;
  collectionExpiresAt?: string | null;
  paidAmountVnd?: string | null;
  paidAt?: string | null;
  /** Earlier payment links of the same order (expired or cancelled), newest last. */
  previousOrderCodes?: number[];
}
