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
  ReadOnlyPayableMilestoneSource,
} from "./payment-orders/payable-milestone-source";
import { PaymentOrdersController } from "./payment-orders/payment-orders.controller";
import { PaymentOrdersService } from "./payment-orders/payment-orders.service";
import { ensurePaymentStorage } from "./storage";
import { BankClient } from "./bank-simulator/bank-client";
import {
  BankProvider,
  resolveBankProvider,
} from "./bank-simulator/bank-provider";
import { BankTransfersController } from "./bank-simulator/bank-transfers.controller";
import { BankTransfersService } from "./bank-simulator/bank-transfers.service";
import {
  AuthenticatedApproverRecipients,
  SettlementRecipients,
} from "./bank-simulator/settlement-recipients";
import {
  BeneficiaryDirectory,
  ConfiguredBeneficiaryDirectory,
  UnavailableBeneficiaryDirectory,
} from "./payment-orders/beneficiary-snapshot";
import { PaymentRecoveryWorker } from "./payment-orders/payment-recovery.worker";

/** The service's module around one source of payable milestones (tests pass their own). */
export function paymentModule(
  source: PayableMilestoneSource,
  bank: BankClient | BankProvider = new BankClient(),
  recipients: SettlementRecipients = new AuthenticatedApproverRecipients(),
  beneficiaries: BeneficiaryDirectory = new UnavailableBeneficiaryDirectory(),
): Type<unknown> {
  const bankProvider = resolveBankProvider(bank);
  @Module({
    controllers: [
      HealthController,
      BaseController,
      PermissionsController,
      PaymentOrdersController,
      BankTransfersController,
    ],
    providers: [
      Repository,
      BaseService,
      PaymentOrdersService,
      BankTransfersService,
      PaymentRecoveryWorker,
      { provide: BankProvider, useValue: bankProvider },
      { provide: SettlementRecipients, useValue: recipients },
      { provide: BeneficiaryDirectory, useValue: beneficiaries },
      { provide: PayableMilestoneSource, useValue: source },
      // Order matters: the token sets req.user, then roles and permissions are checked.
      { provide: APP_GUARD, useClass: JwtAuthGuard },
      { provide: APP_GUARD, useClass: RolesGuard },
    ],
  })
  class PaymentModule {}
  return PaymentModule;
}

export function defaultBeneficiaryDirectory(
  env: NodeJS.ProcessEnv = process.env,
): BeneficiaryDirectory {
  const path = env.BENEFICIARY_REGISTRY_FILE?.trim();
  return path
    ? new ConfiguredBeneficiaryDirectory(path)
    : new UnavailableBeneficiaryDirectory();
}

export function startPaymentService(
  source: PayableMilestoneSource = new ReadOnlyPayableMilestoneSource(),
  bank: BankClient | BankProvider = new BankClient(),
  recipients: SettlementRecipients = new AuthenticatedApproverRecipients(),
  beneficiaries: BeneficiaryDirectory = defaultBeneficiaryDirectory(),
): Promise<INestApplication> {
  return bootstrapService({
    module: paymentModule(source, bank, recipients, beneficiaries),
    name: "payment",
    port: 3007,
    beforeListen: () => ensurePaymentStorage(),
  });
}
