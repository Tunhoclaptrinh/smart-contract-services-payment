import {
  BadGatewayException,
  ConflictException,
  ServiceUnavailableException,
} from "@nestjs/common";
import type { Actor } from "@sc/nest-common";

/** Identity-verified recipient selection. It never accepts a request-body list. */
export abstract class SettlementRecipients {
  abstract resolve(
    actor: Actor,
  ): Promise<string[] | undefined> | string[] | undefined;
}

/** The authenticated finance approver receives the bank result. */
export class AuthenticatedApproverRecipients extends SettlementRecipients {
  resolve(actor: Actor): string[] | undefined {
    return typeof actor.id === "string" &&
      actor.id.trim() === actor.id &&
      actor.id.length > 0
      ? [actor.id]
      : undefined;
  }
}

export function checkedRecipients(value: unknown): string[] {
  if (value === undefined)
    throw new ServiceUnavailableException("RECIPIENT_METADATA_MISSING");
  if (
    !Array.isArray(value) ||
    !value.every(
      (id) => typeof id === "string" && id.length > 0 && id.trim() === id,
    )
  )
    throw new BadGatewayException("INVALID_RECIPIENT_METADATA");
  const unique = [...new Set(value)];
  if (!unique.length) throw new ConflictException("NO_NOTIFICATION_RECIPIENTS");
  return unique;
}
