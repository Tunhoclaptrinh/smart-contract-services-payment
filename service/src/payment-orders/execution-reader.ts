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
  evaluation?: {
    evaluationId: string;
    decisionSha256: string;
    payableVnd: string;
  };
}

function milestone(value: unknown): ExecutionMilestone {
  const item = object(value);
  const evaluation =
    item.evaluation === undefined ? undefined : object(item.evaluation);
  const amounts = evaluation ? object(evaluation.amounts) : undefined;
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
  if (
    evaluation &&
    (evaluation.persisted !== true ||
      typeof evaluation.evaluationId !== "string" ||
      !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(
        evaluation.evaluationId,
      ) ||
      typeof evaluation.decisionSha256 !== "string" ||
      !/^[a-f0-9]{64}$/.test(evaluation.decisionSha256) ||
      !isStorableAmount(amounts?.payableVnd))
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
    ...(evaluation && {
      evaluation: {
        evaluationId: evaluation.evaluationId as string,
        decisionSha256: evaluation.decisionSha256 as string,
        payableVnd: amounts!.payableVnd as string,
      },
    }),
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
    if (JSON.stringify(linked.evaluation) !== JSON.stringify(item.evaluation))
      throw new ConflictException("DECISION_CHANGED");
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
