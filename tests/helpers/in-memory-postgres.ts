import crypto from "crypto";
import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/node-postgres";
import type { Pool } from "pg";
import type { PostgresDb } from "../../server/db/postgres.js";
import { schema } from "../../server/db/schema.js";
import { CANONICAL_SYSTEM_ROLES } from "../../server/db/tenant-store.js";

const BOOLEAN_COLUMNS = new Set([
  "is_system",
  "is_meta",
  "is_primary",
  "enabled",
  "is_default",
]);
const JSON_COLUMNS = new Set([
  "settings_json",
  "config_json",
  "facility_ids",
  "layout_json",
  "metadata",
]);

export interface RecordedRlsSetting {
  key: string;
  value: string;
  isLocal: boolean;
}

interface QueryConfigLike {
  text: string;
  values?: unknown[];
  rowMode?: "array";
}

function normalizeSqlParam(value: unknown): unknown {
  if (value === undefined) return null;
  if (typeof value === "boolean") return value ? 1 : 0;
  if (value instanceof Date) return value.toISOString();
  if (value !== null && typeof value === "object") {
    return JSON.stringify(value);
  }
  return value;
}

function splitTopLevelCsv(input: string): string[] {
  const parts: string[] = [];
  let current = "";
  let depth = 0;
  let inSingle = false;
  let inDouble = false;

  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i];
    if (ch === "'" && !inDouble) {
      if (inSingle && input[i + 1] === "'") {
        current += "''";
        i += 1;
        continue;
      }
      inSingle = !inSingle;
      current += ch;
      continue;
    }
    if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
      current += ch;
      continue;
    }
    if (!inSingle && !inDouble) {
      if (ch === "(") depth += 1;
      else if (ch === ")") depth -= 1;
      else if (ch === "," && depth === 0) {
        parts.push(current.trim());
        current = "";
        continue;
      }
    }
    current += ch;
  }

  if (current.trim().length > 0) {
    parts.push(current.trim());
  }
  return parts;
}

/**
 * Rewrites Drizzle-generated `INSERT INTO "tbl" ("c1", "c2", ...) VALUES (..., default, ...)`
 * so SQLite evaluates column defaults (or generates a UUID for `id`) instead of rejecting
 * Postgres's `default` keyword in VALUES.
 */
function rewriteInsertDefaults(
  sqlText: string,
  params: unknown[]
): { sql: string; params: unknown[] } {
  const match = sqlText.match(
    /^(\s*insert\s+into\s+"[^"]+"\s*)\(([^)]+)\)\s*values\s*\(([\s\S]+?)\)(\s*(?:on\s+conflict[\s\S]*|returning[\s\S]*)?)$/i
  );
  if (!match) {
    return { sql: sqlText, params };
  }

  const [, prefix, rawCols, rawVals, suffix] = match;
  const cols = splitTopLevelCsv(rawCols);
  const vals = splitTopLevelCsv(rawVals);
  if (cols.length !== vals.length) {
    return { sql: sqlText, params };
  }

  const keptCols: string[] = [];
  const keptVals: string[] = [];
  const nextParams = [...params];

  for (let i = 0; i < cols.length; i += 1) {
    const col = cols[i];
    const val = vals[i];
    const bareCol = col.replace(/"/g, "").trim().toLowerCase();

    if (/^default$/i.test(val)) {
      if (bareCol === "id") {
        keptCols.push(col);
        nextParams.push(crypto.randomUUID());
        keptVals.push(`$${nextParams.length}`);
      }
      // Omit other `default` columns so SQLite applies the column's DEFAULT expression
      continue;
    }

    keptCols.push(col);
    keptVals.push(val);
  }

  return {
    sql: `${prefix}(${keptCols.join(", ")}) values (${keptVals.join(", ")})${suffix ?? ""}`,
    params: nextParams,
  };
}

function translatePgToSqlite(
  rawSql: string,
  rawParams: unknown[]
): { sql: string; params: unknown[] } {
  let workingSql = rawSql.trim();
  let workingParams = [...rawParams];

  // Rewrite `default` placeholders in Drizzle INSERT statements
  if (/^\s*insert\s+into\b/i.test(workingSql) && /\bdefault\b/i.test(workingSql)) {
    const rewritten = rewriteInsertDefaults(workingSql, workingParams);
    workingSql = rewritten.sql;
    workingParams = rewritten.params;
  }

  // Strip PostgreSQL type casts such as ::uuid, ::text, ::jsonb, ::timestamptz
  workingSql = workingSql.replace(
    /::\s*(?:uuid|text|jsonb|json|boolean|integer|bigint|timestamptz|timestamp(?:\s+with(?:out)?\s+time\s+zone)?)/gi,
    ""
  );

  // Translate PG `now()` to SQLite ISO-8601 UTC string expression
  workingSql = workingSql.replace(
    /\bnow\(\)/gi,
    "strftime('%Y-%m-%dT%H:%M:%fZ', 'now')"
  );

  // Translate PG `ON CONFLICT DO NOTHING` / `ON CONFLICT (...) DO UPDATE` (already valid in SQLite 3.24+)
  // Replace positional `$N` placeholders with `?` in order of appearance
  const sqliteParams: unknown[] = [];
  const sqliteSql = workingSql.replace(/\$(\d+)/g, (_m, idxStr) => {
    const index = Number(idxStr) - 1;
    sqliteParams.push(normalizeSqlParam(workingParams[index]));
    return "?";
  });

  return { sql: sqliteSql, params: sqliteParams };
}

function deserializeColumnValue(colName: string, value: unknown): unknown {
  if (value === null || value === undefined) return value;
  const normalized = colName.toLowerCase();
  if (BOOLEAN_COLUMNS.has(normalized)) {
    return value === 1 || value === true || value === "true" || value === "t";
  }
  if (JSON_COLUMNS.has(normalized) && typeof value === "string") {
    try {
      return JSON.parse(value);
    } catch {
      return value;
    }
  }
  return value;
}

/**
 * Stateful in-memory PostgreSQL test double for Drizzle (`drizzle-orm/node-postgres`).
 *
 * Because no PostgreSQL daemon runs inside the CI/test sandbox, this test double
 * executes real Drizzle-generated SQL against an in-memory relational store mirroring
 * `server/db/schema.ts` and migrations `0000`–`0003`, tracks transaction-local
 * `set_config('app.current_*', ..., true)` RLS context calls, maps unique constraint
 * violations to PG code `23505`, and supports simulating an unreachable database.
 */
export class InMemoryPgPool {
  readonly sqlite: Database.Database;
  readonly rlsSettings: RecordedRlsSetting[] = [];
  readonly executedQueries: string[] = [];
  private unreachable = false;
  private activeTxDepth = 0;

  constructor() {
    this.sqlite = new Database(":memory:");
    this.sqlite.pragma("foreign_keys = ON");
    this.initPostgresMirrorSchema();
  }

  private initPostgresMirrorSchema(): void {
    this.sqlite.exec(`
      CREATE TABLE "organizations" (
        "id" TEXT PRIMARY KEY,
        "name" TEXT NOT NULL,
        "slug" TEXT NOT NULL UNIQUE,
        "status" TEXT NOT NULL DEFAULT 'active',
        "plan_tier" TEXT NOT NULL DEFAULT 'free_full_access',
        "subscription_status" TEXT NOT NULL DEFAULT 'active',
        "organization_type" TEXT,
        "timezone" TEXT NOT NULL DEFAULT 'UTC',
        "settings_json" TEXT NOT NULL DEFAULT '{}',
        "created_by" TEXT,
        "created_at" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
        "updated_at" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
      );

      CREATE TABLE "facilities" (
        "id" TEXT PRIMARY KEY,
        "organization_id" TEXT NOT NULL REFERENCES "organizations"("id") ON DELETE CASCADE,
        "name" TEXT NOT NULL,
        "address" TEXT,
        "facility_type" TEXT NOT NULL DEFAULT 'facility',
        "timezone" TEXT NOT NULL DEFAULT 'UTC',
        "capacity" INTEGER NOT NULL DEFAULT 0,
        "status" TEXT NOT NULL DEFAULT 'active',
        "created_at" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
        "updated_at" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
      );

      CREATE TABLE "users" (
        "id" TEXT PRIMARY KEY,
        "clerk_user_id" TEXT UNIQUE,
        "email" TEXT NOT NULL UNIQUE,
        "first_name" TEXT,
        "last_name" TEXT,
        "status" TEXT NOT NULL DEFAULT 'pending',
        "created_at" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
        "updated_at" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
      );

      CREATE TABLE "role_definitions" (
        "id" TEXT PRIMARY KEY,
        "organization_id" TEXT REFERENCES "organizations"("id") ON DELETE CASCADE,
        "key" TEXT NOT NULL,
        "name" TEXT NOT NULL,
        "description" TEXT,
        "is_system" INTEGER NOT NULL DEFAULT 0,
        "is_meta" INTEGER NOT NULL DEFAULT 0,
        "created_at" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
        "updated_at" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
      );
      CREATE UNIQUE INDEX "role_definitions_org_key_uq"
        ON "role_definitions" ("organization_id", "key");
      CREATE UNIQUE INDEX "role_definitions_system_key_uq"
        ON "role_definitions" ("key") WHERE "organization_id" IS NULL;

      CREATE TABLE "organization_memberships" (
        "id" TEXT PRIMARY KEY,
        "organization_id" TEXT NOT NULL REFERENCES "organizations"("id") ON DELETE CASCADE,
        "user_id" TEXT NOT NULL REFERENCES "users"("id") ON DELETE CASCADE,
        "role_id" TEXT NOT NULL REFERENCES "role_definitions"("id") ON DELETE RESTRICT,
        "status" TEXT NOT NULL DEFAULT 'active',
        "invited_by" TEXT REFERENCES "users"("id") ON DELETE SET NULL,
        "joined_at" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
        "created_at" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
        "updated_at" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
        UNIQUE("organization_id", "user_id")
      );

      CREATE TABLE "membership_roles" (
        "organization_id" TEXT NOT NULL REFERENCES "organizations"("id") ON DELETE CASCADE,
        "membership_id" TEXT NOT NULL REFERENCES "organization_memberships"("id") ON DELETE CASCADE,
        "role_id" TEXT NOT NULL REFERENCES "role_definitions"("id") ON DELETE CASCADE,
        PRIMARY KEY ("membership_id", "role_id")
      );

      CREATE TABLE "facility_assignments" (
        "id" TEXT PRIMARY KEY,
        "organization_id" TEXT NOT NULL REFERENCES "organizations"("id") ON DELETE CASCADE,
        "membership_id" TEXT NOT NULL REFERENCES "organization_memberships"("id") ON DELETE CASCADE,
        "facility_id" TEXT NOT NULL REFERENCES "facilities"("id") ON DELETE CASCADE,
        "role_id" TEXT REFERENCES "role_definitions"("id") ON DELETE SET NULL,
        "is_primary" INTEGER NOT NULL DEFAULT 0,
        "created_at" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
        UNIQUE("membership_id", "facility_id")
      );

      CREATE TABLE "module_entitlements" (
        "id" TEXT PRIMARY KEY,
        "organization_id" TEXT NOT NULL REFERENCES "organizations"("id") ON DELETE CASCADE,
        "module_key" TEXT NOT NULL,
        "enabled" INTEGER NOT NULL DEFAULT 1,
        "config_json" TEXT NOT NULL DEFAULT '{}',
        "granted_by" TEXT REFERENCES "users"("id") ON DELETE SET NULL,
        "created_at" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
        "updated_at" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
        UNIQUE("organization_id", "module_key")
      );

      CREATE TABLE "organization_invitations" (
        "id" TEXT PRIMARY KEY,
        "organization_id" TEXT NOT NULL REFERENCES "organizations"("id") ON DELETE CASCADE,
        "email" TEXT NOT NULL,
        "role" TEXT NOT NULL,
        "facility_ids" TEXT NOT NULL DEFAULT '[]',
        "token_hash" TEXT NOT NULL UNIQUE,
        "invited_by" TEXT REFERENCES "users"("id") ON DELETE SET NULL,
        "status" TEXT NOT NULL DEFAULT 'pending',
        "expires_at" TEXT NOT NULL,
        "accepted_at" TEXT,
        "created_at" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
      );

      CREATE TABLE "dashboard_templates" (
        "id" TEXT PRIMARY KEY,
        "organization_id" TEXT NOT NULL REFERENCES "organizations"("id") ON DELETE CASCADE,
        "name" TEXT NOT NULL,
        "description" TEXT,
        "role_id" TEXT REFERENCES "role_definitions"("id") ON DELETE SET NULL,
        "role_key" TEXT,
        "facility_id" TEXT REFERENCES "facilities"("id") ON DELETE SET NULL,
        "layout_json" TEXT NOT NULL DEFAULT '[]',
        "is_default" INTEGER NOT NULL DEFAULT 0,
        "created_by" TEXT REFERENCES "users"("id") ON DELETE SET NULL,
        "created_at" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
        "updated_at" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
      );

      CREATE TABLE "dashboard_widget_grants" (
        "id" TEXT PRIMARY KEY,
        "organization_id" TEXT NOT NULL REFERENCES "organizations"("id") ON DELETE CASCADE,
        "user_id" TEXT NOT NULL REFERENCES "users"("id") ON DELETE CASCADE,
        "widget_key" TEXT NOT NULL,
        "effect" TEXT NOT NULL,
        "granted_by" TEXT REFERENCES "users"("id") ON DELETE SET NULL,
        "created_at" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
        "updated_at" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
        UNIQUE("organization_id", "user_id", "widget_key")
      );

      CREATE TABLE "user_dashboard_layouts" (
        "id" TEXT PRIMARY KEY,
        "organization_id" TEXT NOT NULL REFERENCES "organizations"("id") ON DELETE CASCADE,
        "user_id" TEXT NOT NULL REFERENCES "users"("id") ON DELETE CASCADE,
        "facility_id" TEXT REFERENCES "facilities"("id") ON DELETE SET NULL,
        "template_id" TEXT REFERENCES "dashboard_templates"("id") ON DELETE SET NULL,
        "layout_json" TEXT NOT NULL DEFAULT '[]',
        "created_at" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
        "updated_at" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
        UNIQUE("organization_id", "user_id")
      );

      CREATE TABLE "audit_logs" (
        "id" TEXT PRIMARY KEY,
        "organization_id" TEXT REFERENCES "organizations"("id") ON DELETE SET NULL,
        "facility_id" TEXT REFERENCES "facilities"("id") ON DELETE SET NULL,
        "actor_id" TEXT NOT NULL,
        "resource_type" TEXT NOT NULL,
        "resource_id" TEXT,
        "action" TEXT NOT NULL,
        "ip_address" TEXT,
        "user_agent" TEXT,
        "metadata" TEXT NOT NULL DEFAULT '{}',
        "created_at" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
      );
    `);

    const insertRole = this.sqlite.prepare(
      `INSERT INTO "role_definitions" ("id", "organization_id", "key", "name", "description", "is_system", "is_meta")
       VALUES (?, NULL, ?, ?, ?, 1, ?)`
    );
    for (const role of CANONICAL_SYSTEM_ROLES) {
      insertRole.run(
        crypto.randomUUID(),
        role.key,
        role.name,
        role.description,
        role.isMeta ? 1 : 0
      );
    }
  }

  setUnreachable(value: boolean): void {
    this.unreachable = value;
  }

  close(): void {
    this.sqlite.close();
  }

  async connect() {
    if (this.unreachable) {
      throw Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:5432"), {
        code: "ECONNREFUSED",
      });
    }
    return {
      query: (configOrText: string | QueryConfigLike, params?: unknown[]) =>
        this.executeQuery(configOrText, params),
      release: () => undefined,
    };
  }

  async query(configOrText: string | QueryConfigLike, params?: unknown[]) {
    return this.executeQuery(configOrText, params);
  }

  async end(): Promise<void> {
    this.sqlite.close();
  }

  private async executeQuery(
    configOrText: string | QueryConfigLike,
    explicitParams?: unknown[]
  ): Promise<{ rows: unknown[]; rowCount: number }> {
    if (this.unreachable) {
      throw Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:5432"), {
        code: "ECONNREFUSED",
      });
    }

    const text = typeof configOrText === "string" ? configOrText : configOrText.text;
    const params =
      explicitParams ??
      (typeof configOrText === "string" ? [] : (configOrText.values ?? []));
    const rowMode = typeof configOrText === "string" ? undefined : configOrText.rowMode;
    const trimmed = text.trim();

    this.executedQueries.push(trimmed);

    // Transaction control statements
    if (/^begin\b/i.test(trimmed)) {
      if (this.activeTxDepth === 0) {
        this.sqlite.exec("BEGIN");
      } else {
        this.sqlite.exec(`SAVEPOINT tx_${this.activeTxDepth}`);
      }
      this.activeTxDepth += 1;
      return { rows: [], rowCount: 0 };
    }
    if (/^commit\b/i.test(trimmed)) {
      this.activeTxDepth = Math.max(0, this.activeTxDepth - 1);
      if (this.activeTxDepth === 0) {
        this.sqlite.exec("COMMIT");
      } else {
        this.sqlite.exec(`RELEASE SAVEPOINT tx_${this.activeTxDepth}`);
      }
      return { rows: [], rowCount: 0 };
    }
    if (/^rollback\s+to\s+savepoint\b/i.test(trimmed)) {
      this.sqlite.exec(trimmed);
      return { rows: [], rowCount: 0 };
    }
    if (/^rollback\b/i.test(trimmed)) {
      this.activeTxDepth = Math.max(0, this.activeTxDepth - 1);
      if (this.activeTxDepth === 0) {
        this.sqlite.exec("ROLLBACK");
      } else {
        this.sqlite.exec(`ROLLBACK TO SAVEPOINT tx_${this.activeTxDepth}`);
      }
      return { rows: [], rowCount: 0 };
    }
    if (/^(?:savepoint|release\s+savepoint)\b/i.test(trimmed)) {
      this.sqlite.exec(trimmed);
      return { rows: [], rowCount: 0 };
    }

    // PostgreSQL RLS `set_config('app.current_*', $1, true)`
    const setConfigMatch = trimmed.match(
      /^select\s+set_config\(\s*'([^']+)'\s*,\s*\$1\s*,\s*(true|false)\s*\)/i
    );
    if (setConfigMatch) {
      const [, key, isLocalRaw] = setConfigMatch;
      const value = String(params[0] ?? "");
      this.rlsSettings.push({
        key,
        value,
        isLocal: isLocalRaw.toLowerCase() === "true",
      });
      return {
        rows: rowMode === "array" ? [[value]] : [{ set_config: value }],
        rowCount: 1,
      };
    }

    const translated = translatePgToSqlite(trimmed, params);

    try {
      const stmt = this.sqlite.prepare(translated.sql);
      const returnsRows = stmt.reader;

      if (!returnsRows) {
        const info = stmt.run(...translated.params);
        return { rows: [], rowCount: info.changes };
      }

      const columns = stmt.columns();
      if (rowMode === "array") {
        const rawRows = stmt.raw(true).all(...translated.params) as unknown[][];
        const converted = rawRows.map((arr) =>
          arr.map((val, idx) => deserializeColumnValue(columns[idx]?.name ?? "", val))
        );
        return { rows: converted, rowCount: converted.length };
      }

      const objRows = stmt.all(...translated.params) as Array<Record<string, unknown>>;
      const converted = objRows.map((row) => {
        const next: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(row)) {
          next[k] = deserializeColumnValue(k, v);
        }
        return next;
      });
      return { rows: converted, rowCount: converted.length };
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      if (/UNIQUE constraint failed/i.test(message)) {
        throw Object.assign(new Error(message), { code: "23505" });
      }
      throw err;
    }
  }
}

export function createInMemoryPostgresHarness(): {
  pool: InMemoryPgPool;
  pgDb: PostgresDb;
  close: () => void;
} {
  const pool = new InMemoryPgPool();
  const pgDb = drizzle(pool as unknown as Pool, { schema });
  return {
    pool,
    pgDb,
    close: () => pool.close(),
  };
}
