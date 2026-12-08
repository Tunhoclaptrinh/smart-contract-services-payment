import type { RecordEntity } from "@sc/nest-common";

export const BANK_TRANSFER_INTENTS = "bank-transfer-intents";
export const BANK_TRANSFER_STATUSES = [
  "PENDING",
  "PROCESSING",
  "SETTLED",
  "FAILED",
] as const;
export type BankTransferStatus = (typeof BANK_TRANSFER_STATUSES)[number];

export interface TransferAttempt {
  number: number;
  actorId: string;
  at: string;
  outcome: string;
}

/** One durable bank instruction per Payment Order. The bank key and payload never change. */
export interface TransferIntent extends RecordEntity {
  organizationId: string;
  orderId: string;
  transferId: string | null;
  idempotencyKey: string;
  amountVnd: string;
  status: BankTransferStatus;
  attempts: number;
  reference: string | null;
  error: string | null;
  history: TransferAttempt[];
  inFlightUntil?: number;
  /** Frozen when the authenticated finance approver sends the bank instruction. */
  recipientIds?: string[];
}
