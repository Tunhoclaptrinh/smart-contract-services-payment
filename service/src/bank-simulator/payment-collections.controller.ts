import {
  Body,
  Controller,
  Get,
  HttpCode,
  Inject,
  Param,
  Post,
} from "@nestjs/common";
import {
  CurrentUser,
  Public,
  RequirePermission,
  type Actor,
} from "@sc/nest-common";
import { PAYMENT_PERMISSION } from "../payment-orders/payment-order";
import { PaymentCollectionsService } from "./payment-collections.service";

/** payOS QR collection of one Payment Order. Collection only: it never pays a supplier. */
@Controller("payment-orders/:orderId/qr-collection")
export class PaymentCollectionsController {
  constructor(
    @Inject(PaymentCollectionsService)
    private readonly collections: PaymentCollectionsService,
  ) {}

  @Post()
  @HttpCode(200)
  @RequirePermission(PAYMENT_PERMISSION)
  create(@Param("orderId") orderId: string, @CurrentUser() actor: Actor) {
    return this.collections.create(orderId, actor);
  }

  /** Which settlement mode this deployment runs; the UI picks the QR or the simulator panel. */
  @Get("mode")
  @RequirePermission(PAYMENT_PERMISSION)
  mode() {
    return this.collections.mode();
  }

  @Get()
  @RequirePermission(PAYMENT_PERMISSION)
  get(@Param("orderId") orderId: string, @CurrentUser() actor: Actor) {
    return this.collections.get(orderId, actor);
  }

  @Post("reconcile")
  @HttpCode(200)
  @RequirePermission(PAYMENT_PERMISSION)
  reconcile(@Param("orderId") orderId: string, @CurrentUser() actor: Actor) {
    return this.collections.reconcile(orderId, actor);
  }

  @Post("cancel")
  @HttpCode(200)
  @RequirePermission(PAYMENT_PERMISSION)
  cancel(@Param("orderId") orderId: string, @CurrentUser() actor: Actor) {
    return this.collections.cancel(orderId, actor);
  }
}

/** payOS calls this without a user token; the HMAC over `data` is the only authentication. */
@Controller("payos")
export class PayOSWebhookController {
  constructor(
    @Inject(PaymentCollectionsService)
    private readonly collections: PaymentCollectionsService,
  ) {}

  @Public()
  @Post("webhook")
  @HttpCode(200)
  webhook(@Body() body: unknown) {
    return this.collections.handleWebhook(body);
  }
}
