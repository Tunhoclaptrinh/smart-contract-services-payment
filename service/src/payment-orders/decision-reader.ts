import { BadGatewayException, ConflictException } from "@nestjs/common";
import { ServiceClient } from "@sc/nest-common";
import { isPayableDecision, isStorableAmount } from "./payment-order";
import type { PayableMilestone } from "./payable-milestone-source";

export interface DecisionExpectation {
  milestoneId: string;
  contractId: string;
  /** The evaluation pinned by execution when it reserves the milestone. */
  evaluationId: string;
}

type ConfirmedDecision = PayableMilestone["decision"];
type JsonObject = Record<string, unknown>;

function object(value: unknown): JsonObject {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new BadGatewayException("UPSTREAM_ERROR");
  return value as JsonObject;
}

/** Reads an existing evaluation; never evaluates, reserves a milestone or writes an order. */
export class DecisionReader {
  constructor(
    private readonly client = ServiceClient.fromEnv("decision", {
      timeoutMs: 3000,
      retries: 0,
    }),
  ) {}

  async read(
    expected: DecisionExpectation,
    token: string,
  ): Promise<ConfirmedDecision> {
    const result = object(
      await this.client.get<unknown>(
        `/decisions/${encodeURIComponent(expected.milestoneId)}`,
        { token },
      ),
    );
    if (
      result.persisted !== true ||
      result.dryRun !== false ||
      typeof result.evaluationId !== "string" ||
      !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(
        result.evaluationId,
      ) ||
      result.milestoneId !== expected.milestoneId ||
      result.contractId !== expected.contractId
    )
      throw new BadGatewayException("UPSTREAM_ERROR");

    const amounts = object(result.amounts);
    const reproducibility = object(result.reproducibility);
    if (
      !isStorableAmount(amounts.plannedVnd) ||
      !isStorableAmount(amounts.payableVnd) ||
      !isStorableAmount(amounts.penaltyVnd) ||
      typeof reproducibility.decisionSha256 !== "string" ||
      !/^[a-f0-9]{64}$/.test(reproducibility.decisionSha256)
    )
      throw new BadGatewayException("UPSTREAM_ERROR");

    // A newer evaluation cannot silently replace the evaluation reserved by execution.
    if (result.evaluationId !== expected.evaluationId)
      throw new ConflictException("DECISION_CHANGED");
    if (result.decision === "HOLD" || result.decision === "REJECT")
      throw new ConflictException("DECISION_NOT_PAYABLE");
    if (!isPayableDecision(result.decision) || result.paysOut !== true)
      throw new BadGatewayException("UPSTREAM_ERROR");

    const planned = BigInt(amounts.plannedVnd);
    const payable = BigInt(amounts.payableVnd);
    const penalty = BigInt(amounts.penaltyVnd);
    if (
      payable + penalty !== planned ||
      (result.decision === "RELEASE" && penalty !== 0n)
    )
      throw new BadGatewayException("UPSTREAM_ERROR");
    return {
      evaluationId: result.evaluationId,
      decision: result.decision,
      decisionSha256: reproducibility.decisionSha256,
      payableVnd: amounts.payableVnd,
    };
  }
}
