import { BadGatewayException, BadRequestException } from "@nestjs/common";
import { ServiceClient } from "@sc/nest-common";
import { isStorableAmount, isText } from "../payment-orders/payment-order";
import type { BankTransfer, TransferState } from "./bank-simulator";

const DEFAULT_PORT = 3999;
export const BANK_CLIENT_DEFAULTS = {
  timeoutMs: 3000,
  retries: 2,
  breaker: { failures: 5, windowMs: 10_000, openMs: 10_000 },
  maxConcurrent: 5,
} as const;

export interface BankTransferRequest {
  idempotencyKey: string;
  providerIdempotencyKey?: string;
  orderId: string;
  amountVnd: string;
  referenceId?: string;
  description?: string;
  toBin?: string;
  toAccountNumber?: string;
}

export interface BankTransferResponse {
  transferId: string;
  orderId: string;
  amountVnd: string;
  status: "PENDING" | TransferState;
  replayed?: boolean;
  providerPayoutId?: string | null;
  providerTransactionId?: string | null;
  approvalState?: string | null;
  transactionState?: string | null;
  providerReference?: string | null;
}

function baseUrlFromEnv() {
  const port = process.env.BANK_SIMULATOR_PORT ?? String(DEFAULT_PORT);
  if (!/^\d+$/.test(port) || Number(port) < 1 || Number(port) > 65535)
    throw new Error("INVALID_BANK_SIMULATOR_CONFIG");
  return `http://127.0.0.1:${port}`;
}

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new BadGatewayException("UPSTREAM_ERROR");
  return value as Record<string, unknown>;
}

function transferResponse(value: unknown): BankTransferResponse {
  const transfer = object(value);
  if (
    !isText(transfer.transferId) ||
    !isText(transfer.orderId) ||
    !isStorableAmount(transfer.amountVnd) ||
    !["PENDING", "PROCESSING", "SETTLED", "FAILED"].some(
      (status) => status === transfer.status,
    )
  )
    throw new BadGatewayException("UPSTREAM_ERROR");
  return transfer as unknown as BankTransferResponse;
}

function transferState(value: unknown): BankTransfer {
  const transfer = object(value);
  if (
    !isText(transfer.transferId) ||
    !isText(transfer.orderId) ||
    !isStorableAmount(transfer.amountVnd) ||
    !["PROCESSING", "SETTLED", "FAILED"].some(
      (status) => status === transfer.status,
    ) ||
    typeof transfer.createdAt !== "string" ||
    !(transfer.completedAt === null || typeof transfer.completedAt === "string")
  )
    throw new BadGatewayException("UPSTREAM_ERROR");
  return transfer as unknown as BankTransfer;
}

/** HTTP boundary for the local bank simulator. POST retries are coordinated by Payment. */
export class BankClient {
  constructor(
    private readonly client = new ServiceClient(
      "bank-simulator",
      baseUrlFromEnv(),
      BANK_CLIENT_DEFAULTS,
    ),
  ) {}

  get circuitState() {
    return this.client.breaker?.state ?? "closed";
  }

  async transfer(request: BankTransferRequest): Promise<BankTransferResponse> {
    if (
      !isText(request.idempotencyKey) ||
      request.idempotencyKey !== request.idempotencyKey.trim() ||
      !isText(request.orderId) ||
      request.orderId !== request.orderId.trim() ||
      !isStorableAmount(request.amountVnd)
    )
      throw new BadRequestException("INVALID_TRANSFER");
    const result = await this.client.post<unknown>("/transfers", {
      body: { orderId: request.orderId, amountVnd: request.amountVnd },
      idempotencyKey: request.idempotencyKey,
      retries: 0,
    });
    return transferResponse(result);
  }

  async byIdempotencyKey(key: string): Promise<BankTransfer> {
    if (!isText(key) || key !== key.trim())
      throw new BadRequestException("INVALID_IDEMPOTENCY_KEY");
    const result = await this.client.get<unknown>(
      `/transfers/by-idempotency-key/${encodeURIComponent(key)}`,
    );
    return transferState(result);
  }
}
