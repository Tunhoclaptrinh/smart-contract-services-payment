import { BadGatewayException } from "@nestjs/common";
import { ServiceClient } from "@sc/nest-common";
import { isText } from "./payment-order";

export type ExecutionMemberSide = "BUYER" | "SUPPLIER";

/** Exact member fields from the proposed Execution response; nullable values stay nullable. */
export interface ExecutionMember {
  userId: string;
  side: ExecutionMemberSide;
  duty: string | null;
  /** Contract milestone sequence numbers, not milestone IDs. Null has unknown scope. */
  milestones: number[] | null;
}

export interface ExecutionMembersSnapshot {
  contractId: string;
  members: ExecutionMember[];
}

export type BuyerAssignment = "ASSIGNED" | "NOT_ASSIGNED" | "SCOPE_UNKNOWN";

type JsonObject = Record<string, unknown>;

function object(value: unknown): JsonObject {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new BadGatewayException("UPSTREAM_ERROR");
  return value as JsonObject;
}

function member(value: unknown): ExecutionMember {
  const row = object(value);
  if (
    !isText(row.userId) ||
    !(row.side === "BUYER" || row.side === "SUPPLIER") ||
    !(row.duty === null || typeof row.duty === "string") ||
    !(
      row.milestones === null ||
      (Array.isArray(row.milestones) &&
        row.milestones.every(
          (sequence) => Number.isSafeInteger(sequence) && sequence > 0,
        ))
    )
  )
    throw new BadGatewayException("UPSTREAM_ERROR");

  return {
    userId: row.userId,
    side: row.side,
    duty: row.duty,
    milestones:
      row.milestones === null ? null : [...(row.milestones as number[])],
  };
}

/**
 * Reads the proposed Execution members route. This adapter is deliberately not wired into the
 * runtime source until the route and its null-scope semantics are published on Execution main.
 */
export class ExecutionMembersReader {
  constructor(
    private readonly client = ServiceClient.fromEnv("execution", {
      timeoutMs: 3000,
      retries: 0,
    }),
  ) {}

  async read(
    contractId: string,
    token: string,
  ): Promise<ExecutionMembersSnapshot> {
    const result = object(
      await this.client.get<unknown>(
        `/executions/${encodeURIComponent(contractId)}/members`,
        { token },
      ),
    );
    if (!isText(result.contractId))
      throw new BadGatewayException("UPSTREAM_ERROR");
    if (result.contractId !== contractId)
      throw new BadGatewayException("MEMBERS_CONTRACT_MISMATCH");
    if (!Array.isArray(result.members))
      throw new BadGatewayException("UPSTREAM_ERROR");
    return {
      contractId,
      members: result.members.map(member),
    };
  }
}

/** Duty never grants payment permission; null milestones never mean contract-wide assignment. */
export function buyerAssignment(
  snapshot: ExecutionMembersSnapshot,
  userId: string,
  sequence: number,
): BuyerAssignment {
  const rows = snapshot.members.filter(
    (item) => item.userId === userId && item.side === "BUYER",
  );
  if (rows.some((item) => item.milestones?.includes(sequence)))
    return "ASSIGNED";
  if (rows.some((item) => item.milestones === null)) return "SCOPE_UNKNOWN";
  return "NOT_ASSIGNED";
}
