import {
  BadGatewayException,
  Injectable,
  ServiceUnavailableException,
} from "@nestjs/common";
import type { Actor } from "@sc/nest-common";
import type { Decision, PaymentMember } from "./payment-order";
import { ExecutionReader } from "./execution-reader";
import { DecisionReader } from "./decision-reader";
import {
  buyerAssignment,
  ExecutionMembersReader,
  type BuyerAssignment,
  type ExecutionMembersSnapshot,
} from "./execution-members-reader";
import type { ExecutionMilestone } from "./execution-reader";

/** Everything about a milestone that a payment order is built from. None of it comes from the web. */
export interface PayableMilestone {
  milestoneId: string;
  contractId: string;
  /** The buyer organization, whose money the order moves. */
  organizationId: string;
  members: PaymentMember[];
  decision: {
    evaluationId: string;
    decision: Decision;
    decisionSha256: string;
    /** Whole VND as decided; payment never computes or rounds it. */
    payableVnd: string;
    factsSha256?: string;
  };
}

export interface ConfirmRequest {
  milestoneId: string;
  actor: Actor;
  /** The caller's bearer token, to pass on. */
  token: string;
}

/** Read-only composition of the upstream facts. This is not sufficient to create an order. */
export interface PayableMilestoneReadSnapshot {
  milestoneId: string;
  contractId: string;
  sequence: number;
  organizationId: string;
  members: ExecutionMembersSnapshot["members"];
  /** Assignment metadata only; authorization still comes from payments:transfer and buyer scope. */
  actorAssignment: BuyerAssignment;
  decision: PayableMilestone["decision"];
}

export function composePayableMilestoneReadSnapshot({
  milestone,
  organizationId,
  members,
  actor,
  decision,
}: {
  milestone: ExecutionMilestone;
  organizationId: string;
  members: ExecutionMembersSnapshot;
  actor: Actor;
  decision: PayableMilestone["decision"];
}): PayableMilestoneReadSnapshot {
  if (members.contractId !== milestone.contractId)
    throw new BadGatewayException("MEMBERS_CONTRACT_MISMATCH");
  return {
    milestoneId: milestone.id,
    contractId: milestone.contractId,
    sequence: milestone.sequence,
    organizationId,
    members: members.members,
    actorAssignment: buyerAssignment(members, actor.id, milestone.sequence),
    decision,
  };
}

/**
 * Read upstream evidence for S4. The PaymentOrdersService owns reservation, compensation and
 * confirmation; member assignment data is descriptive and never grants permission.
 */
export abstract class PayableMilestoneSource {
  abstract confirm(request: ConfirmRequest): Promise<PayableMilestone>;
  prepare?(request: ConfirmRequest): Promise<PayableMilestoneReadSnapshot>;
  verifyPinned?(
    snapshot: Pick<
      PayableMilestoneReadSnapshot,
      "milestoneId" | "contractId" | "decision"
    >,
    token: string,
  ): Promise<void>;
}

/** Reads real dependencies and supplies pinned evidence to the S4 coordinator. */
export class ReadOnlyPayableMilestoneSource extends PayableMilestoneSource {
  constructor(
    private readonly execution = new ExecutionReader(),
    private readonly decisions = new DecisionReader(),
    private readonly members = new ExecutionMembersReader(),
  ) {
    super();
  }

  async readSnapshot(
    { milestoneId, actor, token }: ConfirmRequest,
    requirePin = false,
  ): Promise<PayableMilestoneReadSnapshot> {
    const { milestone } = await this.execution.read(milestoneId, actor, token);
    if (requirePin && !milestone.evaluation)
      throw new BadGatewayException("EVALUATION_NOT_PINNED");
    const members = await this.members.read(milestone.contractId, token);
    const decision = await this.decisions.read(
      {
        milestoneId: milestone.id,
        contractId: milestone.contractId,
        plannedVnd: milestone.plannedVnd,
        evaluationId: milestone.evaluation?.evaluationId,
        decisionSha256: milestone.evaluation?.decisionSha256,
        payableVnd: milestone.evaluation?.payableVnd,
      },
      token,
    );
    // Preserve all signed member fields and classify scope, without treating either as permission.
    const snapshot = composePayableMilestoneReadSnapshot({
      milestone,
      organizationId: actor.organizationId,
      members,
      actor,
      decision,
    });
    return snapshot;
  }

  prepare(request: ConfirmRequest) {
    return this.readSnapshot(request, true);
  }

  async verifyPinned(
    snapshot: Pick<
      PayableMilestoneReadSnapshot,
      "milestoneId" | "contractId" | "decision"
    >,
    token: string,
  ) {
    await this.decisions.read(
      {
        milestoneId: snapshot.milestoneId,
        contractId: snapshot.contractId,
        evaluationId: snapshot.decision.evaluationId,
        decisionSha256: snapshot.decision.decisionSha256,
        factsSha256: snapshot.decision.factsSha256,
        payableVnd: snapshot.decision.payableVnd,
      },
      token,
    );
  }

  async confirm(_request: ConfirmRequest): Promise<PayableMilestone> {
    // Legacy read-only callers still cannot turn a snapshot into an order.
    await this.readSnapshot(_request);
    throw new ServiceUnavailableException("UPSTREAM_UNAVAILABLE");
  }
}

/** Refuses every request: no order is ever created from data nobody confirmed. */
@Injectable()
export class UnavailablePayableMilestoneSource extends PayableMilestoneSource {
  async confirm(_request: ConfirmRequest): Promise<PayableMilestone> {
    throw new ServiceUnavailableException("UPSTREAM_UNAVAILABLE");
  }
}
