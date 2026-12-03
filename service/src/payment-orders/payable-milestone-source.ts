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
 * Saga S4, steps before the order exists: execution marks the milestone `PAYMENT_REQUESTED` and
 * decision confirms the current decision. Read-only member assignment data cannot supply this
 * confirmation: execution still needs reservation, compensation and a pinned evaluation.
 */
export abstract class PayableMilestoneSource {
  abstract confirm(request: ConfirmRequest): Promise<PayableMilestone>;
}

/** Reads real dependencies, but never confirms S4 or writes an order. */
export class ReadOnlyPayableMilestoneSource extends PayableMilestoneSource {
  constructor(
    private readonly execution = new ExecutionReader(),
    private readonly decisions = new DecisionReader(),
    private readonly members = new ExecutionMembersReader(),
  ) {
    super();
  }

  async readSnapshot({
    milestoneId,
    actor,
    token,
  }: ConfirmRequest): Promise<PayableMilestoneReadSnapshot> {
    const { milestone } = await this.execution.read(milestoneId, actor, token);
    const members = await this.members.read(milestone.contractId, token);
    const decision = await this.decisions.read(
      {
        milestoneId: milestone.id,
        contractId: milestone.contractId,
        plannedVnd: milestone.plannedVnd,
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

  async confirm(request: ConfirmRequest): Promise<PayableMilestone> {
    const { milestone } = await this.execution.read(
      request.milestoneId,
      request.actor,
      request.token,
    );
    await this.decisions.read(
      {
        milestoneId: milestone.id,
        contractId: milestone.contractId,
        plannedVnd: milestone.plannedVnd,
      },
      request.token,
    );
    // Members is not called from the write path until its API is on Execution main and S4 exists.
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
