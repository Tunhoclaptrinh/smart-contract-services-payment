import pg from "pg";

/**
 * The database's own guard of "one payment order per milestone" (BR-B10), beside the check inside
 * the write transaction. The chassis creates `records`; the index on this service's collection is
 * the service's to add, in its own database. A refused insert reaches callers as `ORDER_EXISTS`.
 * File storage (development and tests only; production refuses it) has no database to guard.
 */
export async function ensurePaymentStorage(
  env: NodeJS.ProcessEnv = process.env,
) {
  const driver = env.STORAGE_DRIVER ?? "file";
  if (driver === "file") return;
  if (driver !== "postgres")
    throw new Error("payment requires STORAGE_DRIVER=postgres");
  const schema = env.PG_SCHEMA ?? "app";
  if (!/^[a-z_][a-z0-9_]{0,40}$/.test(schema))
    throw new Error("PG_SCHEMA must be a plain lower-case identifier");
  const client = new pg.Client({ connectionString: env.DATABASE_URL });
  await client.connect();
  try {
    await client.query(
      `CREATE UNIQUE INDEX IF NOT EXISTS records_payment_milestone
         ON "${schema}".records ((doc->>'milestoneId')) WHERE collection = 'payments'`,
    );
    await client.query(
      `CREATE UNIQUE INDEX IF NOT EXISTS records_payment_active_reservation
         ON "${schema}".records ((doc->>'milestoneId'))
         WHERE collection = 'payment-reservation-intents' AND doc->>'state' <> 'CANCELLED'`,
    );
    await client.query(
      `CREATE UNIQUE INDEX IF NOT EXISTS records_payment_bank_order
         ON "${schema}".records ((doc->>'orderId'))
         WHERE collection = 'bank-transfer-intents'`,
    );
    await client.query(
      `CREATE UNIQUE INDEX IF NOT EXISTS records_payment_bank_key
         ON "${schema}".records ((doc->>'idempotencyKey'))
         WHERE collection = 'bank-transfer-intents'`,
    );
    await client.query(
      `CREATE UNIQUE INDEX IF NOT EXISTS records_payment_qr_ordercode
         ON "${schema}".records ((doc->>'orderCode'))
         WHERE collection = 'bank-transfer-intents' AND doc->>'orderCode' IS NOT NULL`,
    );
  } finally {
    await client.end();
  }
}
