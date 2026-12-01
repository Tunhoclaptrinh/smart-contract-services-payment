import { applyDecorators } from "@nestjs/common";
import { IsNotEmpty, IsString, ValidateBy } from "class-validator";

/**
 * The longest id accepted, in UTF-8 bytes: the chassis default for a text field (2000), counted in
 * bytes because the unique index of the milestone has a byte limit of its own (about 2700).
 * Execution builds ids as `<contractId>:<sequence>` and states no shorter limit.
 */
export const MILESTONE_ID_MAX_BYTES = 2000;

/**
 * An id is taken exactly as sent, never trimmed: one with space around it (or only space) is
 * refused, so `"WS-1"` and `"WS-1 "` cannot name two orders. NUL and unpaired surrogates are
 * refused because the database cannot hold them.
 */
export function isMilestoneId(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    Buffer.byteLength(value, "utf8") <= MILESTONE_ID_MAX_BYTES &&
    value === value.trim() &&
    !value.includes("\u0000") &&
    !/\p{Surrogate}/u.test(value)
  );
}

/** A DTO property holding a milestone id. */
export const MilestoneId = () =>
  applyDecorators(
    IsString(),
    IsNotEmpty(),
    ValidateBy({ name: "milestoneId", validator: { validate: isMilestoneId } }),
  );
