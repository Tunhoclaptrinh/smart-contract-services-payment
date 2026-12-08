import { BadGatewayException, ConflictException } from "@nestjs/common";
import { canonical, ServiceClient, sha256 } from "@sc/nest-common";
import { isPayableDecision, isStorableAmount, isText } from "./payment-order";
import type { PayableMilestone } from "./payable-milestone-source";

export interface DecisionExpectation {
  milestoneId: string;
  contractId: string;
  /** Reserved evaluation, if available. Omit only for read-only preflight, never S4. */
  evaluationId?: string;
  /** Exact planned amount read from execution, when available. */
  plannedVnd?: string;
  /** Optional trusted references; these are never read from a payment request body. */
  decisionSha256?: string;
  factsSha256?: string;
  payableVnd?: string;
}

type DecisionSnapshot = PayableMilestone["decision"];
type JsonObject = Record<string, unknown>;
const UUID_PATTERN =
  /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;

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
  ): Promise<DecisionSnapshot> {
    if (
      expected.evaluationId !== undefined &&
      !UUID_PATTERN.test(expected.evaluationId)
    )
      throw new BadGatewayException("UPSTREAM_ERROR");

    const path =
      expected.evaluationId === undefined
        ? `/decisions/${encodeURIComponent(expected.milestoneId)}`
        : `/evaluations/${encodeURIComponent(expected.evaluationId)}`;
    const result = object(await this.client.get<unknown>(path, { token }));
    if (
      result.persisted !== true ||
      result.dryRun !== false ||
      typeof result.evaluationId !== "string" ||
      !UUID_PATTERN.test(result.evaluationId)
    )
      throw new BadGatewayException("UPSTREAM_ERROR");
    if (result.milestoneId !== expected.milestoneId)
      throw new BadGatewayException("DECISION_MILESTONE_MISMATCH");
    if (result.contractId !== expected.contractId)
      throw new BadGatewayException("DECISION_CONTRACT_MISMATCH");

    const amounts = object(result.amounts);
    const reproducibility = object(result.reproducibility);
    const facts = object(result.facts);
    if (
      !isStorableAmount(amounts.plannedVnd) ||
      !isStorableAmount(amounts.payableVnd) ||
      !isStorableAmount(amounts.penaltyVnd) ||
      typeof reproducibility.decisionSha256 !== "string" ||
      !/^[a-f0-9]{64}$/.test(reproducibility.decisionSha256) ||
      typeof reproducibility.factsSha256 !== "string" ||
      !/^[a-f0-9]{64}$/.test(reproducibility.factsSha256) ||
      !isText(result.reasonCode) ||
      !isText(result.ruleId) ||
      !isText(result.milestoneStatus) ||
      !Array.isArray(facts.evidence) ||
      !facts.evidence.every((id) => typeof id === "string")
    )
      throw new BadGatewayException("UPSTREAM_ERROR");

    const ruleSet = object(reproducibility.ruleSet);
    if (
      !isText(ruleSet.id) ||
      !isText(ruleSet.version) ||
      typeof ruleSet.sha256 !== "string" ||
      !/^[a-f0-9]{64}$/.test(ruleSet.sha256)
    )
      throw new BadGatewayException("UPSTREAM_ERROR");
    if (
      expected.plannedVnd !== undefined &&
      amounts.plannedVnd !== expected.plannedVnd
    )
      throw new BadGatewayException("DECISION_PLANNED_AMOUNT_MISMATCH");
    if (
      !["RELEASE", "PENALTY", "HOLD", "REJECT"].some(
        (known) => known === result.decision,
      ) ||
      typeof result.paysOut !== "boolean" ||
      result.paysOut !== isPayableDecision(result.decision)
    )
      throw new BadGatewayException("UPSTREAM_ERROR");
    const planned = BigInt(amounts.plannedVnd);
    const payable = BigInt(amounts.payableVnd);
    const penalty = BigInt(amounts.penaltyVnd);
    if (
      isPayableDecision(result.decision) &&
      (payable + penalty !== planned ||
        (result.decision === "RELEASE" && penalty !== 0n))
    )
      throw new BadGatewayException("UPSTREAM_ERROR");

    // An exact-by-ID endpoint must never silently return another persisted evaluation.
    if (
      expected.evaluationId !== undefined &&
      result.evaluationId !== expected.evaluationId
    )
      throw new BadGatewayException("DECISION_EVALUATION_MISMATCH");

    // The documented Decision digest covers the stored evaluation ID, amounts and evidence.
    // This checks response integrity; it cannot prove an atomic reservation in Execution.
    const digest = sha256(
      canonical({
        milestoneId: result.milestoneId,
        contractId: result.contractId,
        evaluationId: result.evaluationId,
        decision: result.decision,
        reasonCode: result.reasonCode,
        ruleId: result.ruleId,
        milestoneStatus: result.milestoneStatus,
        payableVnd: amounts.payableVnd,
        penaltyVnd: amounts.penaltyVnd,
        evidence: facts.evidence,
      }),
    );
    if (digest !== reproducibility.decisionSha256)
      throw new BadGatewayException("DECISION_HASH_MISMATCH");
    if (
      (expected.decisionSha256 !== undefined &&
        expected.decisionSha256 !== reproducibility.decisionSha256) ||
      (expected.factsSha256 !== undefined &&
        expected.factsSha256 !== reproducibility.factsSha256) ||
      (expected.payableVnd !== undefined &&
        expected.payableVnd !== amounts.payableVnd)
    )
      throw new ConflictException("DECISION_CHANGED");
    if (result.decision === "HOLD" || result.decision === "REJECT")
      throw new ConflictException("DECISION_NOT_PAYABLE");
    if (!isPayableDecision(result.decision) || result.paysOut !== true)
      throw new BadGatewayException("UPSTREAM_ERROR");

    return {
      evaluationId: result.evaluationId,
      decision: result.decision,
      decisionSha256: reproducibility.decisionSha256,
      payableVnd: amounts.payableVnd,
      factsSha256: reproducibility.factsSha256,
    };
  }
}
