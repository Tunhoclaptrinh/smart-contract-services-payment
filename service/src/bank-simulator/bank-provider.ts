import {
  ConflictException,
  NotFoundException,
  ServiceUnavailableException,
} from "@nestjs/common";
import {
  BankClient,
  type BankTransferRequest,
  type BankTransferResponse,
} from "./bank-client";
import type { BankTransfer } from "./bank-simulator";

/** PAYOS is the retired payout provider: it exists only to label historical records. */
export const BANK_PROVIDERS = ["SIMULATOR", "PAYOS", "PAYOS_QR"] as const;
export type BankProviderName = (typeof BANK_PROVIDERS)[number];

export interface BankProviderConfig {
  provider: BankProviderName;
  livePayoutEnabled: boolean;
}

export interface BankLookupContext {
  providerPayoutId?: string | null;
  referenceId?: string;
  orderId?: string;
  amountVnd?: string;
  toBin?: string;
  toAccountNumber?: string;
}

export function bankProviderConfigFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): BankProviderConfig {
  const rawProvider = env.BANK_PROVIDER ?? "SIMULATOR";
  if (!BANK_PROVIDERS.includes(rawProvider as BankProviderName)) {
    throw new Error("INVALID_BANK_PROVIDER_CONFIG");
  }
  const rawLive = env.LIVE_PAYOUT_ENABLED ?? "false";
  if (rawLive !== "true" && rawLive !== "false") {
    throw new Error("INVALID_BANK_PROVIDER_CONFIG");
  }
  // PAYOS_QR_ENABLED is the on/off switch of the real QR: true = QR collection, otherwise the
  // simulator; "choice" keeps the simulator as the provider and also offers the real QR, so the
  // payer picks per payment in the UI. BANK_PROVIDER=PAYOS_QR is the same mode set the old way; the two must agree.
  const rawQr = env.PAYOS_QR_ENABLED ?? undefined;
  if (
    rawQr !== undefined &&
    rawQr !== "true" &&
    rawQr !== "false" &&
    rawQr !== "choice"
  ) {
    throw new Error("INVALID_BANK_PROVIDER_CONFIG");
  }
  if (rawProvider === "PAYOS_QR" && (rawQr === "false" || rawQr === "choice")) {
    throw new Error("INVALID_BANK_PROVIDER_CONFIG");
  }
  const provider: BankProviderName =
    rawProvider === "SIMULATOR" && rawQr === "true"
      ? "PAYOS_QR"
      : (rawProvider as BankProviderName);
  return {
    provider,
    livePayoutEnabled: rawLive === "true",
  };
}

/** True when the QR link may be created next to the simulator (PAYOS_QR_ENABLED=choice). */
export function qrChoiceEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.PAYOS_QR_ENABLED === "choice";
}

/**
 * Payment provider abstraction separating transfer execution/lookup from any concrete bank.
 */
export abstract class BankProvider {
  abstract readonly name: BankProviderName;
  abstract transfer(
    request: BankTransferRequest,
  ): Promise<BankTransferResponse>;
  abstract byIdempotencyKey(
    key: string,
    context?: BankLookupContext,
  ): Promise<BankTransfer>;
}

export class SimulatorBankProvider extends BankProvider {
  readonly name: BankProviderName = "SIMULATOR";

  constructor(private readonly client: BankClient = new BankClient()) {
    super();
  }

  transfer(request: BankTransferRequest): Promise<BankTransferResponse> {
    return this.client.transfer(request);
  }

  byIdempotencyKey(key: string): Promise<BankTransfer> {
    return this.client.byIdempotencyKey(key);
  }
}

function isBankProvider(
  value: BankClient | BankProvider,
): value is BankProvider {
  return (
    value instanceof BankProvider ||
    ("name" in value &&
      typeof value.transfer === "function" &&
      typeof value.byIdempotencyKey === "function")
  );
}

/**
 * Placeholder provider of the QR collection mode. A collection can never send money out, so both
 * payout-shaped operations refuse; the real work is in PaymentCollectionsService.
 */
export class PayOSQrProvider extends BankProvider {
  readonly name: BankProviderName = "PAYOS_QR";

  transfer(): Promise<BankTransferResponse> {
    return Promise.reject(new ConflictException("QR_COLLECTION_NOT_A_PAYOUT"));
  }

  byIdempotencyKey(): Promise<BankTransfer> {
    return Promise.reject(new NotFoundException("TRANSFER_NOT_FOUND"));
  }
}

export function resolveBankProvider(
  bank: BankClient | BankProvider = new BankClient(),
  env: NodeJS.ProcessEnv = process.env,
): BankProvider {
  const config = bankProviderConfigFromEnv(env);
  // The payout API is retired: no code path may send money out of the payOS account.
  if (config.provider === "PAYOS")
    throw new ServiceUnavailableException("PAYOS_PAYOUT_RETIRED");
  if (config.livePayoutEnabled)
    throw new ServiceUnavailableException(
      config.provider === "SIMULATOR"
        ? "LIVE_PAYOUT_NOT_ALLOWED_WITH_SIMULATOR"
        : "LIVE_PAYOUT_MUST_BE_DISABLED",
    );
  if (config.provider === "PAYOS_QR") {
    if (isBankProvider(bank)) {
      if (bank.name !== "PAYOS_QR")
        throw new ServiceUnavailableException("BANK_PROVIDER_MISMATCH");
      return bank;
    }
    return new PayOSQrProvider();
  }
  if (isBankProvider(bank)) {
    if (bank.name !== config.provider)
      throw new ServiceUnavailableException("BANK_PROVIDER_MISMATCH");
    return bank;
  }
  return new SimulatorBankProvider(bank);
}
