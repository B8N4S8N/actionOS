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
