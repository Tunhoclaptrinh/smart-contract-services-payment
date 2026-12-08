import { ServiceUnavailableException } from "@nestjs/common";
import {
  BankClient,
  type BankTransferRequest,
  type BankTransferResponse,
} from "./bank-client";
import type { BankTransfer } from "./bank-simulator";
import { PayOSClient, payosConfigFromEnv } from "./payos-client";
import { PayOSBankProvider } from "./payos-provider";

export const BANK_PROVIDERS = ["SIMULATOR", "PAYOS"] as const;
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
  return {
    provider: rawProvider as BankProviderName,
    livePayoutEnabled: rawLive === "true",
  };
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

export function resolveBankProvider(
  bank: BankClient | BankProvider = new BankClient(),
  env: NodeJS.ProcessEnv = process.env,
): BankProvider {
  const config = bankProviderConfigFromEnv(env);
  if (config.provider === "PAYOS") {
    if (!config.livePayoutEnabled) {
      throw new ServiceUnavailableException("LIVE_PAYOUT_DISABLED");
    }
    if (isBankProvider(bank)) {
      if (bank.name !== "PAYOS") {
        throw new ServiceUnavailableException("BANK_PROVIDER_MISMATCH");
      }
      return bank;
    }
    return new PayOSBankProvider(new PayOSClient(payosConfigFromEnv(env)));
  }
  if (config.livePayoutEnabled) {
    throw new ServiceUnavailableException(
      "LIVE_PAYOUT_NOT_ALLOWED_WITH_SIMULATOR",
    );
  }
  if (isBankProvider(bank)) {
    if (bank.name !== config.provider) {
      throw new ServiceUnavailableException("BANK_PROVIDER_MISMATCH");
    }
    return bank;
  }
  return new SimulatorBankProvider(bank);
}
