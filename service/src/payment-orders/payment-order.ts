import { isVndString, type RecordEntity } from "@sc/nest-common";

/** Collection of payment orders; also the resource name of its record-level permissions. */
export const PAYMENT_ORDERS = "payments";

/** The permission of everything the buyer's finance approver does with payment orders. */
export const PAYMENT_PERMISSION = "payments:transfer";
/** `isRecordVisible(resource, operation)` of the permission above. */
export const PAYMENT_OPERATION = "transfer";

/** States of a payment order (saga S4). This service creates `APPROVED` ones only, so far. */
export const PAYMENT_STATUSES = [
  "APPROVED",
  "SENT",
  "PENDING",
  "FAILED",
] as const;
export type PaymentStatus = (typeof PAYMENT_STATUSES)[number];

export type Decision = "RELEASE" | "PENALTY" | "HOLD" | "REJECT";
export type PayableDecision = Extract<Decision, "RELEASE" | "PENALTY">;

/** BR-B10: only a decision that pays out may become a payment order. */
export function isPayableDecision(
  decision: unknown,
): decision is PayableDecision {
  return decision === "RELEASE" || decision === "PENALTY";
}

export const MEMBER_SIDES = ["BUYER", "SUPPLIER"] as const;

/** A person with access to the record, as the contract names them. */
export interface PaymentMember {
  userId: string;
  side?: (typeof MEMBER_SIDES)[number];
  duty?: string;
}

export interface DecisionReference {
  evaluationId: string;
  decision: PayableDecision;
  decisionSha256: string;
}

export interface PaymentOrder extends RecordEntity {
  organizationId: string;
  createdBy: string;
  members: PaymentMember[];
  contractId: string;
  milestoneId: string;
  /** Whole VND as a canonical integer string (`scw:money-vnd:v1`). */
  amountVnd: string;
  decision: DecisionReference;
  status: PaymentStatus;
  /** Which request created the order, so it stays traceable after the stored answer expires. */
  idempotency: { keySha256: string };
}

/** What callers see: the stored order without the request bookkeeping. */
export type PaymentOrderView = Omit<PaymentOrder, "idempotency">;

export function toView(order: PaymentOrder): PaymentOrderView {
  const { idempotency: _idempotency, ...view } = order;
  return view as PaymentOrderView;
}

const text = (value: unknown): value is string =>
  typeof value === "string" && value.trim().length > 0;

/** Amounts are stored exactly as received, so anything but the canonical form is refused. */
export const isStorableAmount = isVndString;

/** One member as `openapi.yaml` describes it; `side` and `duty` may be absent, never `null`. */
function isMember(value: unknown): value is PaymentMember {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const { userId, side, duty } = value as Record<string, unknown>;
  return (
    text(userId) &&
    (side === undefined || MEMBER_SIDES.some((known) => known === side)) &&
    (duty === undefined || typeof duty === "string")
  );
}

/** An order always names who has access to it: an empty list is refused. */
export function isMemberList(value: unknown): value is PaymentMember[] {
  return Array.isArray(value) && value.length > 0 && value.every(isMember);
}

export { text as isText };
