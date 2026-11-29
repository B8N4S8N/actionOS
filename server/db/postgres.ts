import { sql } from "drizzle-orm";
import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres";
import { Pool, type PoolConfig } from "pg";
import { schema } from "./schema.js";

export type PostgresDb = NodePgDatabase<typeof schema>;

export interface TenantTransactionLike {
  execute: (query: ReturnType<typeof sql>) => Promise<unknown>;
}

export interface TenantCapableDb<TTx extends TenantTransactionLike = TenantTransactionLike> {
  transaction: <T>(fn: (tx: TTx) => Promise<T>) => Promise<T>;
}

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isValidUuid(value: string): boolean {
  return UUID_REGEX.test(value.trim());
}

export function assertValidOrgId(orgId: string): string {
  const normalized = typeof orgId === "string" ? orgId.trim() : "";
  if (!normalized || !isValidUuid(normalized)) {
    throw new Error(
      `withTenantContext requires a valid organization UUID, received: ${JSON.stringify(orgId)}`
    );
  }
  return normalized;
}

export class DatabaseUnavailableError extends Error {
  readonly code = "DATABASE_UNREACHABLE";
  readonly statusCode = 503;

  constructor(message: string, options?: { cause?: unknown }) {
    super(message);
    this.name = "DatabaseUnavailableError";
    if (options && "cause" in options) {
      (this as { cause?: unknown }).cause = options.cause;
    }
  }
}

const DB_CONNECTION_ERROR_CODES = new Set([
  "ECONNREFUSED",
  "ECONNRESET",
  "ETIMEDOUT",
  "ENOTFOUND",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "EPIPE",
  "08000",
  "08001",
  "08003",
  "08004",
  "08006",
  "57P01",
  "57P02",
  "57P03",
]);

export function isDatabaseConnectionError(error: unknown): boolean {
  if (error instanceof DatabaseUnavailableError) {
    return true;
  }
  if (!error || typeof error !== "object") {
    return false;
  }
  const err = error as { code?: unknown; message?: unknown; cause?: unknown };
  if (typeof err.code === "string" && DB_CONNECTION_ERROR_CODES.has(err.code)) {
    return true;
  }
  if (typeof err.message === "string") {
    const msg = err.message.toLowerCase();
    if (
      msg.includes("connection terminated") ||
      msg.includes("timeout exceeded when trying to connect") ||
      msg.includes("connect econnrefused") ||
      msg.includes("getaddrinfo enotfound") ||
      msg.includes("the database system is starting up") ||
      msg.includes("cannot connect to database")
    ) {
      return true;
    }
  }
  if (err.cause && err.cause !== error) {
    return isDatabaseConnectionError(err.cause);
  }
  return false;
}

let cachedPool: Pool | null = null;
let cachedDb: PostgresDb | null = null;
let cachedConnectionString: string | null = null;

export function createPostgresPool(connectionString: string, config?: Partial<PoolConfig>): Pool {
  return new Pool({
    connectionString,
    max: config?.max ?? 10,
    idleTimeoutMillis: config?.idleTimeoutMillis ?? 30_000,
    connectionTimeoutMillis: config?.connectionTimeoutMillis ?? 10_000,
    ...config,
  });
}

export function getPostgresDb(connectionString?: string | null): PostgresDb | null {
  const url = (connectionString ?? process.env.DATABASE_URL)?.trim();
  if (!url) {
    return null;
  }

  if (!cachedDb || cachedConnectionString !== url) {
    if (cachedPool) {
      void cachedPool.end().catch(() => {});
    }
    cachedPool = createPostgresPool(url);
    cachedDb = drizzle(cachedPool, { schema });
    cachedConnectionString = url;
  }

  return cachedDb;
}

export async function closePostgresPool(): Promise<void> {
  if (cachedPool) {
    const pool = cachedPool;
    cachedPool = null;
    cachedDb = null;
    cachedConnectionString = null;
    await pool.end();
  }
}

/**
 * Executes `fn` inside a database transaction with `app.current_org_id` bound
 * strictly to that transaction via `set_config('app.current_org_id', orgId, true)`
 * (the parameterized equivalent of `SET LOCAL app.current_org_id = ...`).
 *
 * PostgreSQL automatically clears the setting on COMMIT or ROLLBACK, keeping
 * pooled connections isolated across tenants.
 */
export async function withTenantContext<
  T,
  TTx extends TenantTransactionLike = Parameters<Parameters<PostgresDb["transaction"]>[0]>[0],
>(
  orgId: string,
  fn: (tx: TTx) => Promise<T>,
  dbInstance?: TenantCapableDb<TTx>
): Promise<T> {
  const normalizedOrgId = assertValidOrgId(orgId);
  const db = (dbInstance ?? getPostgresDb()) as TenantCapableDb<TTx> | null;

  if (!db) {
    throw new Error(
      "PostgreSQL database is not configured. Set DATABASE_URL before calling withTenantContext()."
    );
  }

  return db.transaction(async (tx) => {
    await tx.execute(sql`SELECT set_config('app.current_org_id', ${normalizedOrgId}, true)`);
    return fn(tx);
  });
}

/**
 * Verifies PostgreSQL connectivity by executing a lightweight `SELECT 1`.
 * Throws `DatabaseUnavailableError` if the configured database is unreachable
 * so callers fail honestly instead of silently falling back to ephemeral SQLite.
 */
export async function verifyPostgresConnection(
  dbInstance?: Pick<PostgresDb, "execute"> | null
): Promise<void> {
  const db = dbInstance ?? getPostgresDb();
  if (!db) {
    throw new DatabaseUnavailableError(
      "PostgreSQL database is not configured (DATABASE_URL is unset)."
    );
  }

  try {
    await db.execute(sql`SELECT 1 AS ok`);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new DatabaseUnavailableError(
      `Configured PostgreSQL database (DATABASE_URL) is unreachable: ${reason}. Refusing to fall back to ephemeral local SQLite.`,
      { cause: error }
    );
  }
}

/**
 * Executes a read-only pre-tenant user membership lookup with transaction-local
 * `app.current_user_id` bound via `set_config(..., true)`.
 */
export async function withUserLookupContext<
  T,
  TTx extends TenantTransactionLike = Parameters<Parameters<PostgresDb["transaction"]>[0]>[0],
>(
  userId: string,
  fn: (tx: TTx) => Promise<T>,
  dbInstance?: TenantCapableDb<TTx>
): Promise<T> {
  const normalizedUserId = typeof userId === "string" ? userId.trim() : "";
  if (!normalizedUserId || !isValidUuid(normalizedUserId)) {
    throw new Error(
      `withUserLookupContext requires a valid user UUID, received: ${JSON.stringify(userId)}`
    );
  }

  const db = (dbInstance ?? getPostgresDb()) as TenantCapableDb<TTx> | null;
  if (!db) {
    throw new Error(
      "PostgreSQL database is not configured. Set DATABASE_URL before calling withUserLookupContext()."
    );
  }

  return db.transaction(async (tx) => {
    await tx.execute(sql`SELECT set_config('app.current_user_id', ${normalizedUserId}, true)`);
    return fn(tx);
  });
}

/**
 * Executes a read-only invitation lookup by SHA-256 token hash with
 * transaction-local `app.invite_token_hash` bound via `set_config(..., true)`.
 */
export async function withInviteTokenContext<
  T,
  TTx extends TenantTransactionLike = Parameters<Parameters<PostgresDb["transaction"]>[0]>[0],
>(
  tokenHash: string,
  fn: (tx: TTx) => Promise<T>,
  dbInstance?: TenantCapableDb<TTx>
): Promise<T> {
  const normalizedHash = typeof tokenHash === "string" ? tokenHash.trim() : "";
  if (!/^[a-f0-9]{64}$/i.test(normalizedHash)) {
    throw new Error("withInviteTokenContext requires a valid 64-character SHA-256 hex token hash.");
  }

  const db = (dbInstance ?? getPostgresDb()) as TenantCapableDb<TTx> | null;
  if (!db) {
    throw new Error(
      "PostgreSQL database is not configured. Set DATABASE_URL before calling withInviteTokenContext()."
    );
  }

  return db.transaction(async (tx) => {
    await tx.execute(sql`SELECT set_config('app.invite_token_hash', ${normalizedHash}, true)`);
    return fn(tx);
  });
}
