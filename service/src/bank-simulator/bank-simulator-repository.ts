import { createHash } from "node:crypto";
import pg from "pg";

export type TransferState = "PROCESSING" | "SETTLED" | "FAILED";
export type FinalTransferState = Exclude<TransferState, "PROCESSING">;

export interface BankTransferRecord {
  transferId: string;
  idempotencyKey: string;
  requestHash: string;
  orderId: string;
  amountVnd: string;
  status: TransferState;
  finalStatus: FinalTransferState;
  bankReference: string;
  createdAt: string;
  scheduledCompleteAt: string;
  completedAt: string | null;
  finalizationCount: number;
}

export interface CreateTransferInput {
  idempotencyKey: string;
  requestHash: string;
  orderId: string;
  amountVnd: string;
  transferId: string;
  bankReference: string;
  finalStatus: FinalTransferState;
  createdAt: string;
  scheduledCompleteAt: string;
}

export type CreateOrReplayResult =
  | { kind: "created"; record: BankTransferRecord }
  | { kind: "replay"; record: BankTransferRecord }
  | { kind: "conflict_key"; record: BankTransferRecord }
  | { kind: "conflict_order"; record: BankTransferRecord };

export interface BankTransferStats {
  uniqueTransfers: number;
  bankSuccesses: number;
  bankFailures: number;
  pendingTransfers: number;
}

export interface BankSimulatorRepository {
  init(): Promise<void>;
  close(): Promise<void>;
  findByIdempotencyKey(key: string): Promise<BankTransferRecord | null>;
  createOrReplay(input: CreateTransferInput): Promise<CreateOrReplayResult>;
  finalize(
    transferId: string,
    completedAt: string,
  ): Promise<{ finalized: boolean; record: BankTransferRecord | null }>;
  listPending(): Promise<BankTransferRecord[]>;
  countStats(): Promise<BankTransferStats>;
}

export function hashTransferRequest(
  orderId: string,
  amountVnd: string,
): string {
  return createHash("sha256")
    .update(JSON.stringify({ orderId, amountVnd }))
    .digest("hex");
}

export class MemoryBankSimulatorRepository implements BankSimulatorRepository {
  private readonly byKey = new Map<string, BankTransferRecord>();
  private readonly byOrder = new Map<string, string>();
  private readonly byTransferId = new Map<string, string>();

  async init(): Promise<void> {}

  async close(): Promise<void> {}

  async findByIdempotencyKey(key: string): Promise<BankTransferRecord | null> {
    const row = this.byKey.get(key);
    return row ? { ...row } : null;
  }

  async createOrReplay(
    input: CreateTransferInput,
  ): Promise<CreateOrReplayResult> {
    const existingByKey = this.byKey.get(input.idempotencyKey);
    if (existingByKey) {
      if (existingByKey.requestHash !== input.requestHash) {
        return { kind: "conflict_key", record: { ...existingByKey } };
      }
      return { kind: "replay", record: { ...existingByKey } };
    }
    const existingOrderKey = this.byOrder.get(input.orderId);
    if (existingOrderKey) {
      const existingByOrder = this.byKey.get(existingOrderKey)!;
      return { kind: "conflict_order", record: { ...existingByOrder } };
    }
    const record: BankTransferRecord = {
      transferId: input.transferId,
      idempotencyKey: input.idempotencyKey,
      requestHash: input.requestHash,
      orderId: input.orderId,
      amountVnd: input.amountVnd,
      status: "PROCESSING",
      finalStatus: input.finalStatus,
      bankReference: input.bankReference,
      createdAt: input.createdAt,
      scheduledCompleteAt: input.scheduledCompleteAt,
      completedAt: null,
      finalizationCount: 0,
    };
    this.byKey.set(input.idempotencyKey, record);
    this.byOrder.set(input.orderId, input.idempotencyKey);
    this.byTransferId.set(input.transferId, input.idempotencyKey);
    return { kind: "created", record: { ...record } };
  }

  async finalize(
    transferId: string,
    completedAt: string,
  ): Promise<{ finalized: boolean; record: BankTransferRecord | null }> {
    const key = this.byTransferId.get(transferId);
    if (!key) return { finalized: false, record: null };
    const record = this.byKey.get(key);
    if (!record) return { finalized: false, record: null };
    if (record.status !== "PROCESSING" || record.finalizationCount > 0) {
      return { finalized: false, record: { ...record } };
    }
    record.finalizationCount++;
    record.status = record.finalStatus;
    record.completedAt = completedAt;
    return { finalized: true, record: { ...record } };
  }

  async listPending(): Promise<BankTransferRecord[]> {
    const pending: BankTransferRecord[] = [];
    for (const row of this.byKey.values()) {
      if (row.status === "PROCESSING") pending.push({ ...row });
    }
    return pending;
  }

  countStatsSync(): BankTransferStats {
    let bankSuccesses = 0;
    let bankFailures = 0;
    let pendingTransfers = 0;
    for (const transfer of this.byKey.values()) {
      if (transfer.status === "SETTLED") bankSuccesses++;
      else if (transfer.status === "FAILED") bankFailures++;
      else pendingTransfers++;
    }
    return {
      uniqueTransfers: this.byKey.size,
      bankSuccesses,
      bankFailures,
      pendingTransfers,
    };
  }

  async countStats(): Promise<BankTransferStats> {
    return this.countStatsSync();
  }
}

const DEFAULT_SCHEMA = "bank_simulator";

function validatedSchema(schema: string): string {
  if (!/^[a-z_][a-z0-9_]{0,40}$/.test(schema)) {
    throw new Error(
      "BANK_SIMULATOR_PG_SCHEMA must be a plain lower-case identifier",
    );
  }
  return schema;
}

interface DbRow {
  transfer_id: string;
  idempotency_key: string;
  request_hash: string;
  order_id: string;
  amount_vnd: string;
  status: TransferState;
  final_status: FinalTransferState;
  bank_reference: string;
  created_at: Date | string;
  scheduled_complete_at: Date | string;
  completed_at: Date | string | null;
  finalization_count: number;
}

function toIso(value: Date | string): string {
  return value instanceof Date
    ? value.toISOString()
    : new Date(value).toISOString();
}

function fromRow(row: DbRow): BankTransferRecord {
  return {
    transferId: row.transfer_id,
    idempotencyKey: row.idempotency_key,
    requestHash: row.request_hash,
    orderId: row.order_id,
    amountVnd: row.amount_vnd,
    status: row.status,
    finalStatus: row.final_status,
    bankReference: row.bank_reference,
    createdAt: toIso(row.created_at),
    scheduledCompleteAt: toIso(row.scheduled_complete_at),
    completedAt: row.completed_at === null ? null : toIso(row.completed_at),
    finalizationCount: Number(row.finalization_count),
  };
}

/**
 * Durable PostgreSQL repository for Bank Simulator in its own dedicated schema.
 * Never falls back to memory when PostgreSQL fails.
 */
export class PostgresBankSimulatorRepository implements BankSimulatorRepository {
  private readonly pool: pg.Pool;
  readonly schema: string;
  private closed = false;

  constructor(options: { connectionString: string; schema?: string }) {
    if (!options.connectionString) {
      throw new Error(
        "DATABASE_URL is required for PostgresBankSimulatorRepository",
      );
    }
    this.schema = validatedSchema(options.schema ?? DEFAULT_SCHEMA);
    this.pool = new pg.Pool({ connectionString: options.connectionString });
  }

  async init(): Promise<void> {
    await this.pool.query(`CREATE SCHEMA IF NOT EXISTS "${this.schema}"`);
    await this.pool.query(`
      CREATE TABLE IF NOT EXISTS "${this.schema}".bank_transfers (
        transfer_id TEXT PRIMARY KEY,
        idempotency_key TEXT NOT NULL,
        request_hash TEXT NOT NULL,
        order_id TEXT NOT NULL,
        amount_vnd TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('PROCESSING', 'SETTLED', 'FAILED')),
        final_status TEXT NOT NULL CHECK (final_status IN ('SETTLED', 'FAILED')),
        bank_reference TEXT NOT NULL,
        created_at TIMESTAMPTZ NOT NULL,
        scheduled_complete_at TIMESTAMPTZ NOT NULL,
        completed_at TIMESTAMPTZ NULL,
        finalization_count INTEGER NOT NULL DEFAULT 0,
        CONSTRAINT bank_transfers_idempotency_key_uq UNIQUE (idempotency_key),
        CONSTRAINT bank_transfers_order_id_uq UNIQUE (order_id)
      )
    `);
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    await this.pool.end();
  }

  async findByIdempotencyKey(key: string): Promise<BankTransferRecord | null> {
    const res = await this.pool.query<DbRow>(
      `SELECT * FROM "${this.schema}".bank_transfers WHERE idempotency_key = $1`,
      [key],
    );
    return res.rows[0] ? fromRow(res.rows[0]) : null;
  }

  async createOrReplay(
    input: CreateTransferInput,
  ): Promise<CreateOrReplayResult> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const inserted = await client.query<DbRow>(
        `INSERT INTO "${this.schema}".bank_transfers (
           transfer_id, idempotency_key, request_hash, order_id, amount_vnd,
           status, final_status, bank_reference, created_at, scheduled_complete_at,
           completed_at, finalization_count
         )
         VALUES ($1, $2, $3, $4, $5, 'PROCESSING', $6, $7, $8, $9, NULL, 0)
         ON CONFLICT DO NOTHING
         RETURNING *`,
        [
          input.transferId,
          input.idempotencyKey,
          input.requestHash,
          input.orderId,
          input.amountVnd,
          input.finalStatus,
          input.bankReference,
          input.createdAt,
          input.scheduledCompleteAt,
        ],
      );
      if (inserted.rows[0]) {
        await client.query("COMMIT");
        return { kind: "created", record: fromRow(inserted.rows[0]) };
      }

      const byKey = await client.query<DbRow>(
        `SELECT * FROM "${this.schema}".bank_transfers WHERE idempotency_key = $1 FOR UPDATE`,
        [input.idempotencyKey],
      );
      if (byKey.rows[0]) {
        const record = fromRow(byKey.rows[0]);
        await client.query("COMMIT");
        if (record.requestHash !== input.requestHash) {
          return { kind: "conflict_key", record };
        }
        return { kind: "replay", record };
      }

      const byOrder = await client.query<DbRow>(
        `SELECT * FROM "${this.schema}".bank_transfers WHERE order_id = $1 FOR UPDATE`,
        [input.orderId],
      );
      await client.query("COMMIT");
      if (!byOrder.rows[0]) {
        throw new Error("BANK_SIMULATOR_CONFLICT_UNRESOLVED");
      }
      return { kind: "conflict_order", record: fromRow(byOrder.rows[0]) };
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {});
      throw error;
    } finally {
      client.release();
    }
  }

  async finalize(
    transferId: string,
    completedAt: string,
  ): Promise<{ finalized: boolean; record: BankTransferRecord | null }> {
    const updated = await this.pool.query<DbRow>(
      `UPDATE "${this.schema}".bank_transfers
       SET status = final_status,
           completed_at = $2,
           finalization_count = finalization_count + 1
       WHERE transfer_id = $1
         AND status = 'PROCESSING'
         AND finalization_count = 0
       RETURNING *`,
      [transferId, completedAt],
    );
    if (updated.rows[0]) {
      return { finalized: true, record: fromRow(updated.rows[0]) };
    }
    const existing = await this.pool.query<DbRow>(
      `SELECT * FROM "${this.schema}".bank_transfers WHERE transfer_id = $1`,
      [transferId],
    );
    return {
      finalized: false,
      record: existing.rows[0] ? fromRow(existing.rows[0]) : null,
    };
  }

  async listPending(): Promise<BankTransferRecord[]> {
    const res = await this.pool.query<DbRow>(
      `SELECT * FROM "${this.schema}".bank_transfers WHERE status = 'PROCESSING' ORDER BY created_at ASC`,
    );
    return res.rows.map(fromRow);
  }

  async countStats(): Promise<BankTransferStats> {
    const res = await this.pool.query<{
      unique_transfers: string;
      bank_successes: string;
      bank_failures: string;
      pending_transfers: string;
    }>(
      `SELECT
         COUNT(*)::text AS unique_transfers,
         COUNT(*) FILTER (WHERE status = 'SETTLED')::text AS bank_successes,
         COUNT(*) FILTER (WHERE status = 'FAILED')::text AS bank_failures,
         COUNT(*) FILTER (WHERE status = 'PROCESSING')::text AS pending_transfers
       FROM "${this.schema}".bank_transfers`,
    );
    const row = res.rows[0];
    return {
      uniqueTransfers: Number(row?.unique_transfers ?? 0),
      bankSuccesses: Number(row?.bank_successes ?? 0),
      bankFailures: Number(row?.bank_failures ?? 0),
      pendingTransfers: Number(row?.pending_transfers ?? 0),
    };
  }
}

export function createBankSimulatorRepositoryFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): BankSimulatorRepository {
  const driver = env.BANK_SIMULATOR_STORAGE ?? env.STORAGE_DRIVER ?? "memory";
  if (driver === "memory") return new MemoryBankSimulatorRepository();
  if (driver === "postgres") {
    if (!env.DATABASE_URL) {
      throw new Error(
        "DATABASE_URL is required when BANK_SIMULATOR_STORAGE=postgres",
      );
    }
    return new PostgresBankSimulatorRepository({
      connectionString: env.DATABASE_URL,
      schema: env.BANK_SIMULATOR_PG_SCHEMA,
    });
  }
  throw new Error("INVALID_BANK_SIMULATOR_STORAGE");
}
