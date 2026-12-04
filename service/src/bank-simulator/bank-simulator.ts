import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import { randomUUID } from "node:crypto";
import { isStorableAmount } from "../payment-orders/payment-order";

export type TransferState = "PROCESSING" | "SETTLED" | "FAILED";
export interface BankSimulatorConfig {
  port: number;
  delayMs: number;
  failureRate: number;
  seed: string;
}
export interface BankTransfer {
  transferId: string;
  orderId: string;
  amountVnd: string;
  status: TransferState;
  createdAt: string;
  completedAt: string | null;
  replayed?: boolean;
}
export interface BankSimulatorMetrics {
  totalRequests: number;
  transferAttempts: number;
  reconciliationRequests: number;
  uniqueTransfers: number;
  duplicateAttempts: number;
  duplicateSettlements: number;
  bankSuccesses: number;
  bankFailures: number;
  pendingTransfers: number;
  clientDisconnects: number;
}

interface TransferEntry {
  transferId: string;
  orderId: string;
  amountVnd: string;
  status: TransferState;
  finalStatus: Exclude<TransferState, "PROCESSING">;
  createdAt: string;
  completedAt: string | null;
  finalizationCount: number;
}

class RequestProblem extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
  ) {
    super(code);
  }
}

const MAX_BODY_BYTES = 16 * 1024;
const DEFAULT_PORT = 3999;
const DEFAULT_DELAY_MS = 5000;
const DEFAULT_FAILURE_RATE = 0.3;
const DEFAULT_SEED = "tv5-f2-seed-2026-12-04";

function boundedInteger(
  value: string | undefined,
  fallback: number,
  min: number,
  max: number,
) {
  const parsed = value === undefined ? fallback : Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max)
    throw new Error("INVALID_BANK_SIMULATOR_CONFIG");
  return parsed;
}

export function bankSimulatorConfigFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): BankSimulatorConfig {
  const failureRate =
    env.BANK_SIMULATOR_FAILURE_RATE === undefined
      ? DEFAULT_FAILURE_RATE
      : Number(env.BANK_SIMULATOR_FAILURE_RATE);
  const seed = env.BANK_SIMULATOR_SEED ?? DEFAULT_SEED;
  if (!Number.isFinite(failureRate) || failureRate < 0 || failureRate > 1)
    throw new Error("INVALID_BANK_SIMULATOR_CONFIG");
  if (!seed.trim()) throw new Error("INVALID_BANK_SIMULATOR_CONFIG");
  return {
    port: boundedInteger(env.BANK_SIMULATOR_PORT, DEFAULT_PORT, 1, 65535),
    delayMs: boundedInteger(
      env.BANK_SIMULATOR_DELAY_MS,
      DEFAULT_DELAY_MS,
      0,
      120_000,
    ),
    failureRate,
    seed,
  };
}

function seededRandom(seed: string): () => number {
  let state = 2_166_136_261;
  for (const char of seed) {
    state = Math.imul(state ^ char.charCodeAt(0), 16_777_619) >>> 0;
  }
  if (state === 0) state = 2_654_435_761;
  return () => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return (state >>> 0) / 4_294_967_296;
  };
}

async function readJson(
  request: IncomingMessage,
): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buffer.length;
    if (size > MAX_BODY_BYTES)
      throw new RequestProblem(413, "PAYLOAD_TOO_LARGE");
    chunks.push(buffer);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new RequestProblem(400, "INVALID_JSON");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
    throw new RequestProblem(400, "INVALID_TRANSFER");
  return parsed as Record<string, unknown>;
}

function sendJson(response: ServerResponse, status: number, value: unknown) {
  if (response.destroyed || response.writableEnded) return;
  response.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
  });
  response.end(JSON.stringify(value));
}

function problem(response: ServerResponse, status: number, code: string) {
  sendJson(response, status, {
    type: `urn:problem:${code.toLowerCase().replaceAll("_", "-")}`,
    title: status >= 500 ? "Bank simulator error" : "Invalid request",
    status,
    detail: code,
    code,
  });
}

export function createBankSimulator(config: BankSimulatorConfig): {
  server: Server;
  snapshot: () => BankSimulatorMetrics;
} {
  const transfers = new Map<string, TransferEntry>();
  const random = seededRandom(config.seed);
  let transferAttempts = 0;
  let reconciliationRequests = 0;
  let duplicateAttempts = 0;
  let duplicateSettlements = 0;
  let clientDisconnects = 0;

  const snapshot = (): BankSimulatorMetrics => {
    let bankSuccesses = 0;
    let bankFailures = 0;
    let pendingTransfers = 0;
    for (const transfer of transfers.values()) {
      if (transfer.status === "SETTLED") bankSuccesses++;
      else if (transfer.status === "FAILED") bankFailures++;
      else pendingTransfers++;
    }
    return {
      totalRequests: transferAttempts + reconciliationRequests,
      transferAttempts,
      reconciliationRequests,
      uniqueTransfers: transfers.size,
      duplicateAttempts,
      duplicateSettlements,
      bankSuccesses,
      bankFailures,
      pendingTransfers,
      clientDisconnects,
    };
  };

  const server = createServer((request, response) => {
    void (async () => {
      const url = new URL(request.url ?? "/", "http://bank-simulator.local");
      if (request.method === "GET" && url.pathname === "/health") {
        sendJson(response, 200, {
          success: true,
          data: { status: "ok", service: "bank-simulator" },
        });
        return;
      }
      if (request.method === "GET" && url.pathname === "/api/v1/__f2/metrics") {
        sendJson(response, 200, { success: true, data: snapshot() });
        return;
      }
      if (request.method === "POST" && url.pathname === "/api/v1/transfers") {
        transferAttempts++;
        const rawKey = request.headers["idempotency-key"];
        if (
          typeof rawKey !== "string" ||
          !rawKey.trim() ||
          rawKey !== rawKey.trim() ||
          Buffer.byteLength(rawKey) > 200
        )
          throw new RequestProblem(400, "IDEMPOTENCY_KEY_REQUIRED");
        const body = await readJson(request);
        if (
          Object.keys(body).some(
            (key) => !["orderId", "amountVnd"].includes(key),
          ) ||
          typeof body.orderId !== "string" ||
          !body.orderId.trim() ||
          body.orderId !== body.orderId.trim() ||
          !isStorableAmount(body.amountVnd)
        )
          throw new RequestProblem(400, "INVALID_TRANSFER");

        const existing = transfers.get(rawKey);
        if (existing) {
          duplicateAttempts++;
          if (
            existing.orderId !== body.orderId ||
            existing.amountVnd !== body.amountVnd
          )
            throw new RequestProblem(409, "IDEMPOTENCY_KEY_REUSED");
          sendJson(response, existing.status === "PROCESSING" ? 202 : 200, {
            success: true,
            data: {
              transferId: existing.transferId,
              orderId: existing.orderId,
              amountVnd: existing.amountVnd,
              status:
                existing.status === "PROCESSING" ? "PENDING" : existing.status,
              replayed: true,
            },
          });
          return;
        }

        const transfer: TransferEntry = {
          transferId: randomUUID(),
          orderId: body.orderId,
          amountVnd: body.amountVnd,
          status: "PROCESSING",
          finalStatus: random() < config.failureRate ? "FAILED" : "SETTLED",
          createdAt: new Date().toISOString(),
          completedAt: null,
          finalizationCount: 0,
        };
        transfers.set(rawKey, transfer);
        response.on("close", () => {
          if (!response.writableEnded && transfer.status === "PROCESSING")
            clientDisconnects++;
        });
        setTimeout(() => {
          if (
            transfer.status !== "PROCESSING" ||
            transfer.finalizationCount > 0
          ) {
            duplicateSettlements++;
            return;
          }
          transfer.finalizationCount++;
          transfer.status = transfer.finalStatus;
          transfer.completedAt = new Date().toISOString();
          sendJson(response, 200, {
            success: true,
            data: {
              transferId: transfer.transferId,
              orderId: transfer.orderId,
              amountVnd: transfer.amountVnd,
              status: transfer.status,
              replayed: false,
            },
          });
        }, config.delayMs);
        return;
      }

      const keyMatch = url.pathname.match(
        /^\/api\/v1\/transfers\/by-idempotency-key\/(.+)$/,
      );
      if (request.method === "GET" && keyMatch) {
        reconciliationRequests++;
        let key: string;
        try {
          key = decodeURIComponent(keyMatch[1]);
        } catch {
          throw new RequestProblem(400, "INVALID_IDEMPOTENCY_KEY");
        }
        const transfer = transfers.get(key);
        if (!transfer) throw new RequestProblem(404, "TRANSFER_NOT_FOUND");
        sendJson(response, 200, {
          success: true,
          data: {
            transferId: transfer.transferId,
            orderId: transfer.orderId,
            amountVnd: transfer.amountVnd,
            status: transfer.status,
            createdAt: transfer.createdAt,
            completedAt: transfer.completedAt,
          },
        });
        return;
      }
      throw new RequestProblem(404, "NOT_FOUND");
    })().catch((error: unknown) => {
      if (error instanceof RequestProblem) {
        problem(response, error.status, error.code);
        return;
      }
      problem(response, 500, "BANK_SIMULATOR_ERROR");
    });
  });
  return { server, snapshot };
}

export const BANK_SIMULATOR_DEFAULTS = {
  port: DEFAULT_PORT,
  delayMs: DEFAULT_DELAY_MS,
  failureRate: DEFAULT_FAILURE_RATE,
  seed: DEFAULT_SEED,
} as const;
