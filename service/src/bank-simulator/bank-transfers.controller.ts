import {
  Controller,
  Get,
  Headers,
  HttpCode,
  Inject,
  Param,
  Post,
} from "@nestjs/common";
import { CurrentUser, RequirePermission, type Actor } from "@sc/nest-common";
import { PAYMENT_PERMISSION } from "../payment-orders/payment-order";
import { BankTransfersService } from "./bank-transfers.service";

@Controller("payment-orders/:orderId/bank-transfers")
export class BankTransfersController {
  constructor(
    @Inject(BankTransfersService)
    private readonly transfers: BankTransfersService,
  ) {}

  @Post()
  @HttpCode(200)
  @RequirePermission(PAYMENT_PERMISSION)
  send(
    @Param("orderId") orderId: string,
    @CurrentUser() actor: Actor,
    @Headers("authorization") authorization?: string,
  ) {
    return this.transfers.send(
      orderId,
      actor,
      authorization?.replace(/^Bearer\s+/i, ""),
    );
  }

  @Get()
  @RequirePermission(PAYMENT_PERMISSION)
  get(@Param("orderId") orderId: string, @CurrentUser() actor: Actor) {
    return this.transfers.get(orderId, actor);
  }

  @Get("history")
  @RequirePermission(PAYMENT_PERMISSION)
  history(@Param("orderId") orderId: string, @CurrentUser() actor: Actor) {
    return this.transfers.history(orderId, actor);
  }

  @Post("reconcile")
  @HttpCode(200)
  @RequirePermission(PAYMENT_PERMISSION)
  reconcile(@Param("orderId") orderId: string, @CurrentUser() actor: Actor) {
    return this.transfers.reconcile(orderId, actor);
  }

  @Post("retry")
  @HttpCode(200)
  @RequirePermission(PAYMENT_PERMISSION)
  retry(
    @Param("orderId") orderId: string,
    @CurrentUser() actor: Actor,
    @Headers("authorization") authorization?: string,
  ) {
    return this.transfers.retry(
      orderId,
      actor,
      authorization?.replace(/^Bearer\s+/i, ""),
    );
  }
}
