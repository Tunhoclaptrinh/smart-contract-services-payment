import {
  BadGatewayException,
  GatewayTimeoutException,
  HttpException,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
} from "@nestjs/common";
import { signPayOSData, verifyPayOSSignature } from "./payos-signature";

export const PAYOS_PRODUCTION_BASE_URL = "https://api-merchant.payos.vn";

export interface PayOSClientConfig {
  baseUrl: string;
  clientId: string;
  apiKey: string;
  checksumKey: string;
  timeoutMs: number;
  requireResponseSignature?: boolean;
}

export interface PayOSPayoutRequest {
  referenceId: string;
  amount: number;
  description: string;
  toBin: string;
  toAccountNumber: string;
  category?: string[];
}

export interface PayOSTransaction {
  id: string;
  referenceId: string;
  amount: number;
  description?: string;
  toBin: string;
  toAccountNumber: string;
  toAccountName?: string | null;
  reference?: string | null;
  state: string;
  errorMessage?: string | null;
  errorCode?: string | null;
}

export interface PayOSPayoutRecord {
  id: string;
  referenceId: string;
  approvalState: string;
  createdAt?: string;
  category?: string[] | null;
  transactions: PayOSTransaction[];
}

export interface PayOSAccountBalance {
  accountNumber?: string;
  accountName?: string;
  currency?: string;
  balance: number;
  rawBalance: string;
}

export function parseStrictPayOSBalance(raw: unknown): {
  balance: number;
  rawBalance: string;
} {
  if (typeof raw === "number") {
    if (!Number.isSafeInteger(raw) || raw < 0) {
      throw new BadGatewayException("PAYOS_INVALID_RESPONSE");
    }
    return { balance: raw, rawBalance: String(raw) };
  }
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!/^\d+$/.test(trimmed)) {
      throw new BadGatewayException("PAYOS_INVALID_RESPONSE");
    }
    const parsed = Number(trimmed);
    if (!Number.isSafeInteger(parsed) || parsed < 0) {
      throw new BadGatewayException("PAYOS_INVALID_RESPONSE");
    }
    return { balance: parsed, rawBalance: trimmed };
  }
  throw new BadGatewayException("PAYOS_INVALID_RESPONSE");
}

export interface PayOSEstimateCreditRequest {
  referenceId: string;
  category?: string[];
  validateDestination?: boolean;
  payouts: PayOSPayoutRequest[];
}

export interface PayOSEstimateCreditResult {
  estimateCredit: number;
}

class SimpleBreaker {
  private failures: number[] = [];
  private openUntil = 0;
  private trial = false;

  constructor(
    private readonly limit = 5,
    private readonly windowMs = 10_000,
    private readonly openMs = 10_000,
  ) {}

  allow(): boolean {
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
      this.openUntil = now + this.openMs;
      return;
    }
    this.failures = this.failures.filter((t) => now - t < this.windowMs);
    this.failures.push(now);
    if (this.failures.length >= this.limit) {
      this.openUntil = now + this.openMs;
    }
  }
}

export function isValidPayOSBaseUrl(
  rawUrl: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new ServiceUnavailableException("PAYOS_INVALID_BASE_URL");
  }
  if (parsed.origin === PAYOS_PRODUCTION_BASE_URL && parsed.pathname === "/") {
    return PAYOS_PRODUCTION_BASE_URL;
  }
  const allowMock =
    env.NODE_ENV !== "production" && env.PAYOS_ALLOW_MOCK_URL === "true";
  if (
    allowMock &&
    ["http:", "https:"].includes(parsed.protocol) &&
    ["127.0.0.1", "localhost"].includes(parsed.hostname) &&
    !parsed.username &&
    !parsed.password
  ) {
    return parsed.origin;
  }
  throw new ServiceUnavailableException("PAYOS_INVALID_BASE_URL");
}

export function payosConfigFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): PayOSClientConfig {
  const rawBase = env.PAYOS_BASE_URL ?? PAYOS_PRODUCTION_BASE_URL;
  const baseUrl = isValidPayOSBaseUrl(rawBase, env);
  const clientId = env.PAYOS_CLIENT_ID?.trim() ?? "";
  const apiKey = env.PAYOS_API_KEY?.trim() ?? "";
  const checksumKey = env.PAYOS_CHECKSUM_KEY?.trim() ?? "";
  if (!clientId || !apiKey || !checksumKey) {
    throw new ServiceUnavailableException("PAYOS_CREDENTIALS_MISSING");
  }
  const timeoutRaw =
    env.PAYOS_TIMEOUT_MS === undefined ? 5000 : Number(env.PAYOS_TIMEOUT_MS);
  if (
    !Number.isSafeInteger(timeoutRaw) ||
    timeoutRaw < 50 ||
    timeoutRaw > 30_000
  ) {
    throw new ServiceUnavailableException("PAYOS_INVALID_CONFIG");
  }
  return {
    baseUrl,
    clientId,
    apiKey,
    checksumKey,
    timeoutMs: timeoutRaw,
    requireResponseSignature: env.PAYOS_REQUIRE_RESPONSE_SIGNATURE !== "false",
  };
}

/**
 * Typed HTTP client for official payOS Payout API v1.
 * Enforces redirect:"error", bounded timeout, circuit breaker, and bulkhead.
 */
export class PayOSClient {
  private readonly logger = new Logger(PayOSClient.name);
  private readonly breaker = new SimpleBreaker();
  private inFlight = 0;
  private readonly maxConcurrent = 5;

  constructor(private readonly config: PayOSClientConfig) {
    if (!config.clientId || !config.apiKey || !config.checksumKey) {
      throw new ServiceUnavailableException("PAYOS_CREDENTIALS_MISSING");
    }
  }

  async createPayout(
    request: PayOSPayoutRequest,
    idempotencyKey: string,
  ): Promise<PayOSPayoutRecord> {
    const payload: Record<string, unknown> = {
      referenceId: request.referenceId,
      amount: request.amount,
      description: request.description,
      toBin: request.toBin,
      toAccountNumber: request.toAccountNumber,
      ...(request.category ? { category: request.category } : {}),
    };
    const signature = signPayOSData(payload, this.config.checksumKey);
    const data = await this.send<PayOSPayoutRecord>("POST", "/v1/payouts", {
      body: payload,
      headers: {
        "x-signature": signature,
        "x-idempotency-key": idempotencyKey,
      },
      requireResponseSignature: true,
    });
    return this.checkedPayoutRecord(data);
  }

  async getPayoutById(payoutId: string): Promise<PayOSPayoutRecord> {
    const data = await this.send<PayOSPayoutRecord>(
      "GET",
      `/v1/payouts/${encodeURIComponent(payoutId)}`,
      { requireResponseSignature: true },
    );
    return this.checkedPayoutRecord(data);
  }

  async findPayoutByReferenceId(
    referenceId: string,
  ): Promise<PayOSPayoutRecord | null> {
    const data = await this.send<{ payouts?: unknown }>(
      "GET",
      `/v1/payouts?referenceId=${encodeURIComponent(referenceId)}&limit=10&offset=0`,
      { requireResponseSignature: true },
    );
    if (!data || typeof data !== "object" || !Array.isArray(data.payouts)) {
      throw new BadGatewayException("PAYOS_INVALID_RESPONSE");
    }
    const matches = data.payouts.filter(
      (item): item is PayOSPayoutRecord =>
        Boolean(item) &&
        typeof item === "object" &&
        (item as { referenceId?: unknown }).referenceId === referenceId,
    );
    if (matches.length > 1) {
      throw new BadGatewayException("PAYOS_DUPLICATE_MATCHING_PAYOUTS");
    }
    return matches[0] ? this.checkedPayoutRecord(matches[0]) : null;
  }

  async getAccountBalance(): Promise<PayOSAccountBalance> {
    const data = await this.send<{
      accountNumber?: unknown;
      accountName?: unknown;
      currency?: unknown;
      balance?: unknown;
    }>("GET", "/v1/payouts-account/balance", {
      requireResponseSignature: true,
    });
    if (!data || typeof data !== "object" || Array.isArray(data)) {
      throw new BadGatewayException("PAYOS_INVALID_RESPONSE");
    }
    const { balance, rawBalance } = parseStrictPayOSBalance(data.balance);
    return {
      ...(typeof data.accountNumber === "string"
        ? { accountNumber: data.accountNumber }
        : {}),
      ...(typeof data.accountName === "string"
        ? { accountName: data.accountName }
        : {}),
      ...(typeof data.currency === "string" ? { currency: data.currency } : {}),
      balance,
      rawBalance,
    };
  }

  async estimateCredit(
    request: PayOSEstimateCreditRequest,
  ): Promise<PayOSEstimateCreditResult> {
    const payload: Record<string, unknown> = {
      referenceId: request.referenceId,
      payouts: request.payouts,
      ...(request.category ? { category: request.category } : {}),
      ...(request.validateDestination !== undefined
        ? { validateDestination: request.validateDestination }
        : {}),
    };
    const signature = signPayOSData(payload, this.config.checksumKey);
    const data = await this.send<PayOSEstimateCreditResult>(
      "POST",
      "/v1/payouts/estimate-credit",
      {
        body: payload,
        headers: { "x-signature": signature },
      },
    );
    if (
      !data ||
      typeof data !== "object" ||
      typeof data.estimateCredit !== "number"
    ) {
      throw new BadGatewayException("PAYOS_INVALID_RESPONSE");
    }
    return data;
  }

  private checkedPayoutRecord(value: unknown): PayOSPayoutRecord {
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      throw new BadGatewayException("PAYOS_INVALID_RESPONSE");
    }
    const row = value as Partial<PayOSPayoutRecord>;
    if (
      typeof row.id !== "string" ||
      !row.id ||
      typeof row.referenceId !== "string" ||
      !row.referenceId ||
      typeof row.approvalState !== "string" ||
      !Array.isArray(row.transactions)
    ) {
      throw new BadGatewayException("PAYOS_INVALID_RESPONSE");
    }
    return row as PayOSPayoutRecord;
  }

  private async send<T>(
    method: "GET" | "POST",
    path: string,
    options: {
      body?: Record<string, unknown>;
      headers?: Record<string, string>;
      requireResponseSignature?: boolean;
    } = {},
  ): Promise<T> {
    if (!this.breaker.allow()) {
      throw new ServiceUnavailableException("UPSTREAM_CIRCUIT_OPEN:payos");
    }
    if (this.inFlight >= this.maxConcurrent) {
      throw new ServiceUnavailableException("UPSTREAM_BUSY:payos");
    }
    this.inFlight++;
    try {
      const response = await fetch(`${this.config.baseUrl}${path}`, {
        method,
        redirect: "error",
        headers: {
          accept: "application/json",
          "x-client-id": this.config.clientId,
          "x-api-key": this.config.apiKey,
          ...(options.body ? { "content-type": "application/json" } : {}),
          ...options.headers,
        },
        body: options.body ? JSON.stringify(options.body) : undefined,
        signal: AbortSignal.timeout(this.config.timeoutMs),
      });

      if (response.status === 429) {
        this.breaker.failure();
        throw new ServiceUnavailableException("PAYOS_RATE_LIMITED");
      }

      const rawText = await response.text();
      let json:
        | {
            code?: unknown;
            desc?: unknown;
            data?: unknown;
            signature?: unknown;
          }
        | undefined;
      try {
        json = JSON.parse(rawText) as typeof json;
      } catch {
        json = undefined;
      }

      if (response.status >= 500) {
        this.breaker.failure();
        throw new BadGatewayException(
          json ? `PAYOS_UPSTREAM_${response.status}` : "PAYOS_CLOUDFLARE_ERROR",
        );
      }

      const providerRequestId =
        response.headers.get("x-request-id") ??
        response.headers.get("x-trace-id") ??
        response.headers.get("cf-ray") ??
        null;

      if (!response.ok) {
        this.breaker.success();
        const payosCode =
          json && typeof json.code === "string" ? json.code : null;
        const payosDesc =
          json && typeof json.desc === "string"
            ? json.desc.slice(0, 200)
            : null;
        this.logger.warn(
          JSON.stringify({
            event: "PAYOS_HTTP_ERROR",
            httpStatus: response.status,
            payosCode,
            payosDesc,
            providerRequestId,
          }),
        );
        if (response.status === 404) {
          throw new NotFoundException("PAYOS_HTTP_404");
        }
        if (response.status === 401 || response.status === 403) {
          throw new BadGatewayException(`PAYOS_HTTP_${response.status}`);
        }
        const message = payosCode
          ? `PAYOS_ERROR_${payosCode}`
          : `PAYOS_HTTP_${response.status}`;
        throw new BadGatewayException({
          message,
          httpStatus: response.status,
          payosCode,
          payosDesc,
          providerRequestId,
        });
      }

      if (!json || typeof json !== "object") {
        this.breaker.failure();
        throw new BadGatewayException("PAYOS_INVALID_JSON");
      }

      if (json.code !== "00") {
        this.breaker.success();
        const payosCode = typeof json.code === "string" ? json.code : null;
        const payosDesc =
          typeof json.desc === "string" ? json.desc.slice(0, 200) : null;
        this.logger.warn(
          JSON.stringify({
            event: "PAYOS_API_ERROR",
            httpStatus: response.status,
            payosCode,
            payosDesc,
            providerRequestId,
          }),
        );
        const message = payosCode
          ? `PAYOS_ERROR_${payosCode}`
          : "PAYOS_UNEXPECTED_CODE";
        throw new BadGatewayException({
          message,
          httpStatus: response.status,
          payosCode,
          payosDesc,
          providerRequestId,
          ...(payosCode === "605"
            ? { errorCategory: "INVALID_PROVIDER_IDEMPOTENCY_KEY" }
            : {}),
        });
      }

      const mustVerifySignature =
        Boolean(options.requireResponseSignature) &&
        this.config.requireResponseSignature !== false;
      const headerSignature = response.headers.get("x-signature");

      if (mustVerifySignature || headerSignature !== null) {
        if (!headerSignature) {
          this.breaker.failure();
          throw new BadGatewayException("PAYOS_MISSING_RESPONSE_SIGNATURE");
        }
        if (
          !json.data ||
          typeof json.data !== "object" ||
          Array.isArray(json.data)
        ) {
          this.breaker.failure();
          throw new BadGatewayException("PAYOS_INVALID_RESPONSE");
        }
        const valid = verifyPayOSSignature(
          json.data as Record<string, unknown>,
          headerSignature,
          this.config.checksumKey,
        );
        if (!valid) {
          this.breaker.failure();
          throw new BadGatewayException("PAYOS_INVALID_RESPONSE_SIGNATURE");
        }
      }

      this.breaker.success();
      return json.data as T;
    } catch (error) {
      if (error instanceof HttpException) throw error;
      this.breaker.failure();
      if (error instanceof Error && error.name === "TimeoutError") {
        throw new GatewayTimeoutException("UPSTREAM_TIMEOUT");
      }
      throw new ServiceUnavailableException("PAYOS_UNREACHABLE");
    } finally {
      this.inFlight--;
    }
  }
}
