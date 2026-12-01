import { Type } from "class-transformer";
import { IsIn, IsInt, IsOptional, Max, Min } from "class-validator";
import { MilestoneId } from "./milestone-id";
import { PAYMENT_STATUSES, type PaymentStatus } from "./payment-order";

/** Only the milestone: amount, parties and decision are never taken from the client. */
export class CreatePaymentOrderDto {
  @MilestoneId()
  milestoneId!: string;
}

export class ListPaymentOrdersDto {
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  page: number = 1;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  limit: number = 20;

  @IsOptional()
  @IsIn(PAYMENT_STATUSES)
  status?: PaymentStatus;

  @IsOptional()
  @MilestoneId()
  milestoneId?: string;
}
