import { Type } from "class-transformer";
import {
  IsIn,
  IsInt,
  IsNotEmpty,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
} from "class-validator";
import { PAYMENT_STATUSES, type PaymentStatus } from "./payment-order";

/** Only the milestone: amount, parties and decision are never taken from the client. */
export class CreatePaymentOrderDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(60)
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
  @IsString()
  @MaxLength(60)
  milestoneId?: string;
}
