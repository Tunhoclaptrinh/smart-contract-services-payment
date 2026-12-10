// Shared test setup: the real service (guards, pipes, filter, envelope) on a free port, with file
// storage or, when DATABASE_URL is set, PostgreSQL in a throwaway schema.
import "reflect-metadata";
import { randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { Repository, signActorToken } from "@sc/nest-common";
import appModule from "../dist/app.js";
import sourceModule from "../dist/payment-orders/payable-milestone-source.js";

export const { startPaymentService } = appModule;
export const { PayableMilestoneSource } = sourceModule;
export const databaseUrl = process.env.DATABASE_URL;

export async function sandbox() {
  const dir = await mkdtemp(join(tmpdir(), "payment-"));
  const schema = `payment_test_${randomBytes(6).toString("hex")}`;
  Object.assign(process.env, {
    REPO_ROOT: fileURLToPath(new URL("../..", import.meta.url)),
    DATA_DIR: dir,
    STORAGE_DRIVER: databaseUrl ? "postgres" : "file",
    PG_SCHEMA: schema,
    API_PORT: "0",
    API_HOST: "127.0.0.1",
  });
  delete process.env.PORT;
  delete process.env.BUS_URL;
  return {
    schema,
    async drop() {
      await rm(dir, { recursive: true, force: true });
      if (!databaseUrl) return;
      const client = new pg.Client({ connectionString: databaseUrl });
      await client.connect();
      await client.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      await client.end();
    },
  };
}

/** A repository opened now on the service's storage (file storage is read once, at opening). */
export async function storage() {
  const repo = new Repository();
  await repo.init();
  return repo;
}

/** The rows of a collection as they are stored at this moment. */
export async function stored(collection) {
  const repo = await storage();
  try {
    return await repo.list(collection);
  } finally {
    await repo.onModuleDestroy();
  }
}

export function actor(
  role = "FINANCE_APPROVER",
  organizationId = "org-buyer",
  id = "u-finance",
) {
  return {
    id,
    email: `${id}@example.test`,
    displayName: id,
    role,
    organizationId,
    roleChipOrganization: organizationId,
    partyId: null,
    title: "",
    permissions: [],
  };
}

export const DIGEST = "a".repeat(64);

export function payable(milestoneId, over = {}) {
  const { decision, ...rest } = over;
  return {
    milestoneId,
    contractId: "contract-1",
    organizationId: "org-buyer",
    members: [
      { userId: "u-finance", side: "BUYER", duty: "FINANCE" },
      { userId: "u-owner", side: "BUYER" },
    ],
    decision: {
      evaluationId: `eval-${milestoneId}`,
      decision: "RELEASE",
      decisionSha256: DIGEST,
      payableVnd: "891900000",
      ...decision,
    },
    ...rest,
  };
}

/** A stand-in for execution and decision: `answer` says what each milestone confirms as. */
export class FakeSource extends PayableMilestoneSource {
  calls = [];
  constructor(answer = (id) => payable(id)) {
    super();
    this.answer = answer;
  }
  async confirm(request) {
    this.calls.push(request);
    return this.answer(request.milestoneId, request);
  }
}

export async function serve(
  source,
  bank,
  recipients,
  beneficiaries,
  collectionClient,
) {
  const app = await startPaymentService(
    source,
    bank,
    recipients,
    beneficiaries,
    collectionClient,
  );
  const base = `${await app.getUrl()}/api/v1`;
  const call = async (
    path,
    { as = actor(), method = "GET", body, key, headers = {} } = {},
  ) => {
    const res = await fetch(`${base}${path}`, {
      method,
      headers: {
        ...(as ? { authorization: `Bearer ${signActorToken(as)}` } : {}),
        ...(body ? { "content-type": "application/json" } : {}),
        ...(key ? { "idempotency-key": key } : {}),
        ...headers,
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, headers: res.headers, body: await res.json() };
  };
  const create = (milestoneId, key, options = {}) =>
    call("/payment-orders", {
      method: "POST",
      key,
      body: { milestoneId },
      ...options,
    });
  // Tests close the app twice (inline and in cleanup); a Postgres pool may only be ended once.
  let closing;
  return { app, base, call, create, close: () => (closing ??= app.close()) };
}
