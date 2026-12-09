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
  qrChoiceEnabled,
  resolveBankProvider,
} from "./bank-simulator/bank-provider";
import { BankTransfersController } from "./bank-simulator/bank-transfers.controller";
import {
  PaymentCollectionsController,
  PayOSWebhookController,
} from "./bank-simulator/payment-collections.controller";
import {
  PAYOS_COLLECTION_CLIENT,
  PaymentCollectionsService,
} from "./bank-simulator/payment-collections.service";
import { PayOSCollectionClient } from "./bank-simulator/payos-collection-client";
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
  collectionClient?: PayOSCollectionClient,
): Type<unknown> {
  const bankProvider = resolveBankProvider(bank);
  // QR collection is on exactly when the resolved mode is PAYOS_QR (PAYOS_QR_ENABLED=true or
  // BANK_PROVIDER=PAYOS_QR); missing payOS keys then fail the start.
  const collections =
    collectionClient ??
    (bankProvider.name === "PAYOS_QR" || qrChoiceEnabled()
      ? PayOSCollectionClient.fromEnv()
      : null);
  @Module({
    controllers: [
      HealthController,
      BaseController,
      PermissionsController,
      PaymentOrdersController,
      BankTransfersController,
      PaymentCollectionsController,
      PayOSWebhookController,
    ],
    providers: [
      Repository,
      BaseService,
      PaymentOrdersService,
      BankTransfersService,
      PaymentCollectionsService,
      PaymentRecoveryWorker,
      { provide: PAYOS_COLLECTION_CLIENT, useValue: collections },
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
  collectionClient?: PayOSCollectionClient,
): Promise<INestApplication> {
  return bootstrapService({
    module: paymentModule(
      source,
      bank,
      recipients,
      beneficiaries,
      collectionClient,
    ),
    name: "payment",
    port: 3007,
    beforeListen: () => ensurePaymentStorage(),
  });
}
