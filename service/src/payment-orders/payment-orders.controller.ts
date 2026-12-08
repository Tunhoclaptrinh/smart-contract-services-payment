import {
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  Inject,
  Param,
  Post,
  Query,
  UseInterceptors,
} from "@nestjs/common";
import { CurrentUser, RequirePermission, type Actor } from "@sc/nest-common";
import { CreatePaymentOrderDto, ListPaymentOrdersDto } from "./dto";
import { TenantIdempotencyInterceptor } from "./idempotency";
import { PAYMENT_PERMISSION } from "./payment-order";
import { PaymentOrdersService } from "./payment-orders.service";

@Controller("payment-orders")
export class PaymentOrdersController {
  constructor(
    @Inject(PaymentOrdersService) private orders: PaymentOrdersService,
  ) {}

  @Post()
  @RequirePermission(PAYMENT_PERMISSION)
  @UseInterceptors(TenantIdempotencyInterceptor)
  create(
    @Body() body: CreatePaymentOrderDto,
    @CurrentUser() actor: Actor,
    @Headers("authorization") authorization: string,
    @Headers("idempotency-key") idempotencyKey: string,
  ) {
    return this.orders.create(
      body.milestoneId,
      actor,
      authorization.replace(/^Bearer /, ""),
      idempotencyKey,
    );
  }

  @Get()
  @RequirePermission(PAYMENT_PERMISSION)
  list(@Query() query: ListPaymentOrdersDto, @CurrentUser() actor: Actor) {
    return this.orders.list(actor, query);
  }

  @Get(":id")
  @RequirePermission(PAYMENT_PERMISSION)
  get(@Param("id") id: string, @CurrentUser() actor: Actor) {
    return this.orders.get(id, actor);
  }

  @Post(":id/reconcile")
  @HttpCode(200)
  @RequirePermission(PAYMENT_PERMISSION)
  reconcile(@Param("id") id: string, @CurrentUser() actor: Actor) {
    return this.orders.reconcile(id, actor);
  }
}
