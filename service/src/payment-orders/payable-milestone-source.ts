import { Injectable, ServiceUnavailableException } from "@nestjs/common";
import type { Actor } from "@sc/nest-common";
import type { Decision, PaymentMember } from "./payment-order";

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
 * decision confirms the current decision. Neither contract is agreed yet, so there is no HTTP
 * adapter; one replaces `UnavailablePayableMilestoneSource` when they are.
 */
export abstract class PayableMilestoneSource {
  abstract confirm(request: ConfirmRequest): Promise<PayableMilestone>;
}

/** Refuses every request: no order is ever created from data nobody confirmed. */
@Injectable()
export class UnavailablePayableMilestoneSource extends PayableMilestoneSource {
  async confirm(_request: ConfirmRequest): Promise<PayableMilestone> {
    throw new ServiceUnavailableException("UPSTREAM_UNAVAILABLE");
  }
}
