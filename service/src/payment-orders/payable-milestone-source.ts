import { Injectable, ServiceUnavailableException } from "@nestjs/common";
import type { Actor } from "@sc/nest-common";
import type { Decision, PaymentMember } from "./payment-order";
import { ExecutionReader } from "./execution-reader";
import { DecisionReader } from "./decision-reader";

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

/**
 * Saga S4, steps before the order exists: execution marks the milestone `PAYMENT_REQUESTED` and
 * decision confirms the current decision. The read-only adapter cannot supply this confirmation:
 * execution still needs reservation, compensation and a members response.
 */
export abstract class PayableMilestoneSource {
  abstract confirm(request: ConfirmRequest): Promise<PayableMilestone>;
}

/** Reads real dependencies, but never confirms S4 until reservation and members exist. */
export class ReadOnlyPayableMilestoneSource extends PayableMilestoneSource {
  constructor(
    private readonly execution = new ExecutionReader(),
    private readonly decisions = new DecisionReader(),
  ) {
    super();
  }

  async confirm({
    milestoneId,
    actor,
    token,
  }: ConfirmRequest): Promise<PayableMilestone> {
    const { milestone } = await this.execution.read(milestoneId, actor, token);
    await this.decisions.read(
      {
        milestoneId: milestone.id,
        contractId: milestone.contractId,
        plannedVnd: milestone.plannedVnd,
      },
      token,
    );
    // Read success does not supply members, pin an evaluation or reserve the milestone.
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
