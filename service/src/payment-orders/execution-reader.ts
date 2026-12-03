import {
  BadGatewayException,
  ConflictException,
  ForbiddenException,
} from "@nestjs/common";
import { ServiceClient, type Actor } from "@sc/nest-common";
import { isStorableAmount, isText } from "./payment-order";

const STATUSES = [
  "WAITING_EVIDENCE",
  "WAITING_APPROVAL",
  "ELIGIBLE_FOR_PAYMENT",
  "PAID_WITH_PENALTY",
  "ON_HOLD",
  "REJECTED",
  "PENDING_EVALUATION",
  "PAYMENT_REQUESTED",
  "COMPLETED",
] as const;
type Status = (typeof STATUSES)[number];
type JsonObject = Record<string, unknown>;

function object(value: unknown): JsonObject {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new BadGatewayException("UPSTREAM_ERROR");
  return value as JsonObject;
}
function status(value: unknown): value is Status {
  return STATUSES.some((known) => known === value);
}

export interface ExecutionMilestone {
  id: string;
  contractId: string;
  sequence: number;
  plannedVnd: string;
  status: Status;
}

function milestone(value: unknown): ExecutionMilestone {
  const item = object(value);
  if (
    !isText(item.id) ||
    !isText(item.contractId) ||
    !Number.isSafeInteger(item.sequence) ||
    (item.sequence as number) < 1 ||
    typeof item.type !== "string" ||
    typeof item.name !== "string" ||
    !(
      item.dueDate === null ||
      (typeof item.dueDate === "string" &&
        /^\d{4}-\d{2}-\d{2}$/.test(item.dueDate))
    ) ||
    !isStorableAmount(item.plannedVnd) ||
    !status(item.status) ||
    !Array.isArray(item.pending)
  )
    throw new BadGatewayException("UPSTREAM_ERROR");
  for (const value of item.pending) {
    const pending = object(value);
    if (
      typeof pending.key !== "string" ||
      ![
        "EVIDENCE",
        "APPROVAL",
        "DISPUTE",
        "REJECTION",
        "UNAUTHORIZED",
        "DATA_ISSUE",
        "PAYMENT",
      ].some((known) => known === pending.kind) ||
      !["DONE", "WAITING", "BLOCKING"].some(
        (known) => known === pending.state,
      ) ||
      !["BUYER", "SUPPLIER"].some((known) => known === pending.side) ||
      !(pending.subject === null || typeof pending.subject === "string")
    )
      throw new BadGatewayException("UPSTREAM_ERROR");
  }
  return {
    id: item.id,
    contractId: item.contractId,
    sequence: item.sequence as number,
    plannedVnd: item.plannedVnd,
    status: item.status,
  };
}

/** Read-only checks; eligibility is not a reservation or an S4 confirmation. */
export class ExecutionReader {
  constructor(
    private readonly client = ServiceClient.fromEnv("execution", {
      timeoutMs: 3000,
      retries: 0,
    }),
  ) {}

  async read(id: string, actor: Actor, token: string) {
    const path = `/milestones/${encodeURIComponent(id)}`;
    const item = milestone(await this.client.get<unknown>(path, { token }));
    if (item.id !== id) throw new BadGatewayException("UPSTREAM_ERROR");
    const detail = object(
      await this.client.get<unknown>(
        `/executions/${encodeURIComponent(item.contractId)}`,
        { token },
      ),
    );
    const contract = object(detail.contract);
    const buyer = object(contract.buyer);
    if (
      contract.id !== item.contractId ||
      !isText(buyer.id) ||
      !["ACTIVE", "CLOSED"].some((known) => known === contract.lifecycle) ||
      !Array.isArray(detail.milestones)
    )
      throw new BadGatewayException("UPSTREAM_ERROR");
    const matches = detail.milestones.filter((row) => object(row).id === id);
    if (matches.length !== 1) throw new BadGatewayException("UPSTREAM_ERROR");
    const linked = milestone(matches[0]);
    if (linked.sequence !== item.sequence)
      throw new BadGatewayException("MILESTONE_SEQUENCE_MISMATCH");
    if (
      linked.contractId !== item.contractId ||
      linked.plannedVnd !== item.plannedVnd
    )
      throw new BadGatewayException("UPSTREAM_ERROR");
    if (buyer.id !== actor.organizationId)
      throw new ForbiddenException("BUYER_ONLY");
    const eligibility = object(
      await this.client.get<unknown>(`${path}/payment-eligibility`, { token }),
    );
    if (
      eligibility.milestoneId !== item.id ||
      eligibility.contractId !== item.contractId ||
      typeof eligibility.eligible !== "boolean" ||
      !status(eligibility.status)
    )
      throw new BadGatewayException("UPSTREAM_ERROR");
    if (!eligibility.eligible)
      throw new ConflictException("MILESTONE_NOT_ELIGIBLE");
    // A changed snapshot is not sufficient evidence for the read-only preflight either.
    if (
      eligibility.status !== item.status ||
      linked.status !== item.status ||
      contract.lifecycle !== "ACTIVE" ||
      !["ELIGIBLE_FOR_PAYMENT", "PAID_WITH_PENALTY"].includes(item.status)
    )
      throw new BadGatewayException("UPSTREAM_ERROR");
    return { milestone: item, organizationId: buyer.id };
  }
}
