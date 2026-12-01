import { Module, type INestApplication, type Type } from "@nestjs/common";
import { APP_GUARD } from "@nestjs/core";
import {
  BaseController,
  BaseService,
  bootstrapService,
  HealthController,
  JwtAuthGuard,
  PermissionsController,
  Repository,
  RolesGuard,
} from "@sc/nest-common";
import {
  PayableMilestoneSource,
  UnavailablePayableMilestoneSource,
} from "./payment-orders/payable-milestone-source";
import { PaymentOrdersController } from "./payment-orders/payment-orders.controller";
import { PaymentOrdersService } from "./payment-orders/payment-orders.service";
import { ensurePaymentStorage } from "./storage";

/** The service's module around one source of payable milestones (tests pass their own). */
export function paymentModule(source: PayableMilestoneSource): Type<unknown> {
  @Module({
    controllers: [
      HealthController,
      BaseController,
      PermissionsController,
      PaymentOrdersController,
    ],
    providers: [
      Repository,
      BaseService,
      PaymentOrdersService,
      { provide: PayableMilestoneSource, useValue: source },
      // Order matters: the token sets req.user, then roles and permissions are checked.
      { provide: APP_GUARD, useClass: JwtAuthGuard },
      { provide: APP_GUARD, useClass: RolesGuard },
    ],
  })
  class PaymentModule {}
  return PaymentModule;
}

export function startPaymentService(
  source: PayableMilestoneSource = new UnavailablePayableMilestoneSource(),
): Promise<INestApplication> {
  return bootstrapService({
    module: paymentModule(source),
    name: "payment",
    port: 3007,
    beforeListen: () => ensurePaymentStorage(),
  });
}
