import {
  BadGatewayException,
  GatewayTimeoutException,
  HttpException,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
} from "@nestjs/common";
import { payosConfigFromEnv, type PayOSClientConfig } from "./payos-client";
import {
  signPaymentRequest,
  verifyCollectionSignature,
} from "./payos-collection-signature";

export const PAYOS_COLLECTION_STATUSES = [
  "PENDING",
  "PROCESSING",
  "PAID",
  "CANCELLED",
  "EXPIRED",
  "UNDERPAID",
  "FAILED",
] as const;
export type PayOSCollectionStatus = (typeof PAYOS_COLLECTION_STATUSES)[number];

export interface PayOSPaymentLinkRequest {
  orderCode: number;
  amount: number;
  description: string;
  returnUrl: string;
  cancelUrl: string;
  /** Epoch seconds; payOS expires the link at this time. */
  expiredAt?: number;
}

export interface PayOSPaymentLink {
  orderCode: number;
  paymentLinkId: string;
  amount: number;
  status: string;
  checkoutUrl: string;
  /** The VietQR payload string; the UI renders it as a QR image. */
  qrCode: string;
  description?: string;
  accountNumber?: string;
  accountName?: string;
  bin?: string;
}

export interface PayOSPaymentTransaction {
  reference?: string;
  amount: number;
  transactionDateTime?: string;
}

export interface PayOSPaymentInfo {
  id: string;
  orderCode: number;
  amount: number;
  amountPaid: number;
  amountRemaining: number;
  status: string;
  createdAt?: string;
  transactions: PayOSPaymentTransaction[];
  cancellationReason?: string | null;
  canceledAt?: string | null;
}

class Breaker {
  private failures: number[] = [];
  private openUntil = 0;
  private trial = false;
  allow() {
    const now = Date.now();
    if (now < this.openUntil) return false;
    if (this.openUntil > 0) {
      if (this.trial) return false;
      this.trial = true;
    }
    return true;
  }
  success() {
    this.failures = [];
    this.openUntil = 0;
    this.trial = false;
  }
  failure() {
    const now = Date.now();
    if (this.trial) {
      this.trial = false;
      this.openUntil = now + 10_000;
      return;
    }
    this.failures = this.failures.filter((t) => now - t < 10_000);
    this.failures.push(now);
    if (this.failures.length >= 5) this.openUntil = now + 10_000;
  }
}

export function mapCollectionStatus(
  raw: string,
  amountPaid: number,
  amount: number,
): PayOSCollectionStatus {
  switch (raw) {
    case "PAID":
      return amountPaid === amount ? "PAID" : "UNDERPAID";
    case "CANCELLED":
      return "CANCELLED";
    case "EXPIRED":
      return "EXPIRED";
    case "UNDERPAID":
      return "UNDERPAID";
    case "PROCESSING":
      return "PROCESSING";
    case "FAILED":
      return "FAILED";
    default:
      return "PENDING";
  }
}

/**
 * payOS payment-link (collection) client: payment-requests only. It cannot create payouts.
 * Same hardening as the payout client: no redirects, bounded timeout, breaker, bulkhead.
 */
export class PayOSCollectionClient {
  private readonly logger = new Logger(PayOSCollectionClient.name);
  private readonly breaker = new Breaker();
  private inFlight = 0;
  private readonly maxConcurrent = 5;

  constructor(private readonly config: PayOSClientConfig) {
    if (!config.clientId || !config.apiKey || !config.checksumKey)
      throw new ServiceUnavailableException("PAYOS_CREDENTIALS_MISSING");
  }

  /**
   * The payment channel's credentials. PAYOS_QR_CLIENT_ID / _API_KEY / _CHECKSUM_KEY win (the
   * payment channel is a different payOS channel from the retired payout one); the plain
   * PAYOS_* names are accepted when the QR ones are not set.
   */
  static fromEnv(env: NodeJS.ProcessEnv = process.env) {
    const pick = (qr: string, plain: string) =>
      env[qr]?.trim() ? env[qr] : env[plain];
    return new PayOSCollectionClient(
      payosConfigFromEnv({
        ...env,
        PAYOS_CLIENT_ID: pick("PAYOS_QR_CLIENT_ID", "PAYOS_CLIENT_ID"),
        PAYOS_API_KEY: pick("PAYOS_QR_API_KEY", "PAYOS_API_KEY"),
        PAYOS_CHECKSUM_KEY: pick("PAYOS_QR_CHECKSUM_KEY", "PAYOS_CHECKSUM_KEY"),
      }),
    );
  }

  get checksumKey() {
    return this.config.checksumKey;
  }

  async createPaymentLink(
    request: PayOSPaymentLinkRequest,
  ): Promise<PayOSPaymentLink> {
    if (
      !Number.isSafeInteger(request.orderCode) ||
      request.orderCode <= 0 ||
      !Number.isSafeInteger(request.amount) ||
      request.amount <= 0 ||
      request.description.length === 0 ||
      request.description.length > 25
    )
      throw new BadGatewayException("INVALID_COLLECTION_REQUEST");
    const body = {
      orderCode: request.orderCode,
      amount: request.amount,
      description: request.description,
      returnUrl: request.returnUrl,
      cancelUrl: request.cancelUrl,
      ...(request.expiredAt ? { expiredAt: request.expiredAt } : {}),
      signature: signPaymentRequest(request, this.config.checksumKey),
    };
    const data = await this.send<Record<string, unknown>>(
      "POST",
      "/v2/payment-requests",
      body,
    );
    if (
      data.orderCode !== request.orderCode ||
      data.amount !== request.amount ||
      typeof data.paymentLinkId !== "string" ||
      !data.paymentLinkId ||
      typeof data.checkoutUrl !== "string" ||
      typeof data.qrCode !== "string"
    )
      throw new BadGatewayException("PAYOS_INVALID_RESPONSE");
    return data as unknown as PayOSPaymentLink;
  }

  /** `idOrOrderCode` is the payOS paymentLinkId or the numeric orderCode. */
  async getPaymentRequest(
    idOrOrderCode: string | number,
  ): Promise<PayOSPaymentInfo> {
    const data = await this.send<Record<string, unknown>>(
      "GET",
      `/v2/payment-requests/${encodeURIComponent(String(idOrOrderCode))}`,
    );
    if (
      typeof data.id !== "string" ||
      !Number.isSafeInteger(data.orderCode) ||
      !Number.isSafeInteger(data.amount) ||
      typeof data.status !== "string"
    )
      throw new BadGatewayException("PAYOS_INVALID_RESPONSE");
    return {
      ...(data as unknown as PayOSPaymentInfo),
      amountPaid: Number(data.amountPaid ?? 0),
      amountRemaining: Number(data.amountRemaining ?? 0),
      transactions: Array.isArray(data.transactions)
        ? (data.transactions as PayOSPaymentTransaction[])
        : [],
    };
  }

  async cancelPaymentRequest(
    idOrOrderCode: string | number,
    reason: string,
  ): Promise<PayOSPaymentInfo> {
    const data = await this.send<Record<string, unknown>>(
      "POST",
      `/v2/payment-requests/${encodeURIComponent(String(idOrOrderCode))}/cancel`,
      { cancellationReason: reason.slice(0, 100) },
    );
    return data as unknown as PayOSPaymentInfo;
  }

  private async send<T>(
    method: "GET" | "POST",
    path: string,
    body?: Record<string, unknown>,
  ): Promise<T> {
    if (!this.breaker.allow())
      throw new ServiceUnavailableException("UPSTREAM_CIRCUIT_OPEN:payos");
    if (this.inFlight >= this.maxConcurrent)
      throw new ServiceUnavailableException("UPSTREAM_BUSY:payos");
    this.inFlight++;
    try {
      const response = await fetch(`${this.config.baseUrl}${path}`, {
        method,
        redirect: "error",
        headers: {
          accept: "application/json",
          "x-client-id": this.config.clientId,
          "x-api-key": this.config.apiKey,
          ...(body ? { "content-type": "application/json" } : {}),
        },
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(this.config.timeoutMs),
      });
      if (response.status === 429) {
        this.breaker.failure();
        throw new ServiceUnavailableException("PAYOS_RATE_LIMITED");
      }
      const text = await response.text();
      let json: Record<string, unknown> | undefined;
      try {
        json = JSON.parse(text) as Record<string, unknown>;
      } catch {
        json = undefined;
      }
      if (response.status >= 500) {
        this.breaker.failure();
        throw new BadGatewayException(`PAYOS_UPSTREAM_${response.status}`);
      }
      if (response.status === 404) {
        this.breaker.success();
        throw new NotFoundException("PAYOS_HTTP_404");
      }
      if (!json || typeof json !== "object") {
        this.breaker.failure();
        throw new BadGatewayException("PAYOS_INVALID_JSON");
      }
      // payOS answers a lookup of a link that does not exist with code 101 (HTTP 200 or 4xx).
      if (method === "GET" && json.code === "101") {
        this.breaker.success();
        throw new NotFoundException("PAYOS_HTTP_404");
      }
      if (!response.ok || json.code !== "00") {
        this.breaker.success();
        const code = typeof json.code === "string" ? json.code : null;
        this.logger.warn(
          JSON.stringify({
            event: "PAYOS_COLLECTION_ERROR",
            httpStatus: response.status,
            payosCode: code,
          }),
        );
        throw new BadGatewayException({
          message: code
            ? `PAYOS_ERROR_${code}`
            : `PAYOS_HTTP_${response.status}`,
          httpStatus: response.status,
          payosCode: code,
        });
      }
      const data = json.data;
      if (!data || typeof data !== "object" || Array.isArray(data)) {
        this.breaker.failure();
        throw new BadGatewayException("PAYOS_INVALID_RESPONSE");
      }
      if (this.config.requireResponseSignature !== false) {
        if (
          !verifyCollectionSignature(
            data as Record<string, unknown>,
            json.signature,
            this.config.checksumKey,
          )
        ) {
          this.breaker.failure();
          throw new BadGatewayException("PAYOS_INVALID_RESPONSE_SIGNATURE");
        }
      }
      this.breaker.success();
      return data as T;
    } catch (error) {
      if (error instanceof HttpException) throw error;
      this.breaker.failure();
      if (error instanceof Error && error.name === "TimeoutError")
        throw new GatewayTimeoutException("UPSTREAM_TIMEOUT");
      throw new ServiceUnavailableException("PAYOS_UNREACHABLE");
    } finally {
      this.inFlight--;
    }
  }
}
