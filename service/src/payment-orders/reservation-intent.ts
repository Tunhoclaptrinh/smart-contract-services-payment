import type { Actor, RecordEntity } from "@sc/nest-common";
import type { RecoveryStatus } from "../bank-simulator/transfer-intent";
import type { PaymentMember, PayableDecision } from "./payment-order";
import type { ReservationReference } from "./execution-reservation-client";

export const PAYMENT_RESERVATION_INTENTS = "payment-reservation-intents";
export const RESERVATION_STATES = [
  "RESERVING",
  "RESERVED",
  "ORDER_COMMITTED",
  "CONFIRMATION_PENDING",
  "CONFIRMED",
  "CANCELLATION_PENDING",
  "CANCELLED",
] as const;
export type ReservationState = (typeof RESERVATION_STATES)[number];

export interface ReservationIntent extends RecordEntity {
  reservationId: string;
  milestoneId: string;
  contractId: string;
  organizationId: string;
  createdBy: string;
  decisionReference: ReservationReference;
  decision: PayableDecision;
  factsSha256: string;
  members: PaymentMember[];
  idempotencyKeyHash: string;
  state: ReservationState;
  orderId?: string;
  /** Durable automatic reconciliation state. */
  recoveryAttempts?: number;
  recoveryStatus?: RecoveryStatus;
  manualReconciliationRequired?: boolean;
  nextRetryAt?: string | null;
  lastRecoveryError?: string | null;
  recoveryLeaseOwner?: string | null;
  recoveryLeaseUntil?: number | null;
}

export function activeReservation(state: ReservationState) {
  return state !== "CANCELLED";
}

/**
 * Least-privilege system actor for background audit/outbox attribution.
 * Carries zero permissions and is never used for authorization checks.
 */
export function recoverySystemActor(
  organizationId: string,
  id = "system:payment-recovery",
): Actor {
  return {
    id,
    email: "payment-recovery@system.local",
    displayName: "Payment Recovery Worker",
    role: "SYSTEM" as unknown as Actor["role"],
    organizationId,
    roleChipOrganization: organizationId,
    partyId: null,
    title: "System Recovery",
    permissions: [],
  };
}
