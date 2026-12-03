import { createHash } from "node:crypto";

/** Test-only digest of the flat public Decision hash contract; no evaluation is posted or saved. */
export function decisionDigest(result) {
  const values = {
    milestoneId: result.milestoneId,
    contractId: result.contractId,
    evaluationId: result.evaluationId,
    decision: result.decision,
    reasonCode: result.reasonCode,
    ruleId: result.ruleId,
    milestoneStatus: result.milestoneStatus,
    payableVnd: result.amounts.payableVnd,
    penaltyVnd: result.amounts.penaltyVnd,
    evidence: result.facts.evidence,
  };
  return createHash("sha256")
    .update(
      JSON.stringify(
        Object.fromEntries(
          Object.entries(values).sort(([a], [b]) =>
            a < b ? -1 : a > b ? 1 : 0,
          ),
        ),
      ),
    )
    .digest("hex");
}

export function sealDecision(result) {
  result.reproducibility.decisionSha256 = decisionDigest(result);
  return result;
}
