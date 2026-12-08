import type { RecordEntity } from "@sc/nest-common";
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
}

export function activeReservation(state: ReservationState) {
  return state !== "CANCELLED";
}
