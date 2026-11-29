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
  "active",
  "is_sensitive",
  "ai_assisted",
  "needs_sync",
  "contains_phi",
]);
const JSON_COLUMNS = new Set([
  "settings_json",
  "config_json",
  "facility_ids",
  "layout_json",
  "metadata",
  "certifications_json",
  "tags_json",
  "items_json",
  "delivery_receipts_json",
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

  // Strip PostgreSQL type casts such as ::uuid, ::text, ::jsonb, ::numeric, ::timestamptz
  workingSql = workingSql.replace(
    /::\s*(?:uuid|text|jsonb|json|boolean|integer|bigint|numeric|real|double\s+precision|timestamptz|timestamp(?:\s+with(?:out)?\s+time\s+zone)?)/gi,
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

      CREATE TABLE "clients" (
        "id" TEXT PRIMARY KEY,
        "organization_id" TEXT NOT NULL REFERENCES "organizations"("id") ON DELETE CASCADE,
        "primary_facility_id" TEXT REFERENCES "facilities"("id") ON DELETE SET NULL,
        "assigned_case_manager_id" TEXT REFERENCES "users"("id") ON DELETE SET NULL,
        "first_name" TEXT NOT NULL,
        "last_name" TEXT NOT NULL,
        "image_url" TEXT,
        "animal_info" TEXT,
        "summary" TEXT,
        "dob" TEXT,
        "gender" TEXT,
        "identity" TEXT,
        "phone" TEXT,
        "email" TEXT,
        "medical_issues" TEXT,
        "addictions" TEXT,
        "medications" TEXT,
        "hmis_id" TEXT,
        "roi_status" TEXT NOT NULL DEFAULT 'none',
        "roi_url" TEXT,
        "tags" TEXT,
        "status" TEXT NOT NULL DEFAULT 'active',
        "created_at" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
        "updated_at" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
      );

      CREATE TABLE "case_assignments" (
        "id" TEXT PRIMARY KEY,
        "organization_id" TEXT NOT NULL REFERENCES "organizations"("id") ON DELETE CASCADE,
        "client_id" TEXT NOT NULL REFERENCES "clients"("id") ON DELETE CASCADE,
        "staff_user_id" TEXT NOT NULL REFERENCES "users"("id") ON DELETE CASCADE,
        "facility_id" TEXT REFERENCES "facilities"("id") ON DELETE SET NULL,
        "role_in_case" TEXT NOT NULL DEFAULT 'primary',
        "active" INTEGER NOT NULL DEFAULT 1,
        "assigned_by" TEXT REFERENCES "users"("id") ON DELETE SET NULL,
        "assigned_at" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
        "unassigned_at" TEXT
      );

      CREATE TABLE "rooms" (
        "id" TEXT PRIMARY KEY,
        "organization_id" TEXT NOT NULL REFERENCES "organizations"("id") ON DELETE CASCADE,
        "facility_id" TEXT NOT NULL REFERENCES "facilities"("id") ON DELETE CASCADE,
        "room_number" TEXT NOT NULL,
        "room_type" TEXT NOT NULL DEFAULT 'standard',
        "capacity" INTEGER NOT NULL DEFAULT 1,
        "status" TEXT NOT NULL DEFAULT 'available',
        "created_at" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
        "updated_at" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
        UNIQUE("facility_id", "room_number")
      );

      CREATE TABLE "client_roster" (
        "id" TEXT PRIMARY KEY,
        "organization_id" TEXT NOT NULL REFERENCES "organizations"("id") ON DELETE CASCADE,
        "client_id" TEXT REFERENCES "clients"("id") ON DELETE CASCADE,
        "facility_id" TEXT NOT NULL REFERENCES "facilities"("id") ON DELETE CASCADE,
        "room_id" TEXT REFERENCES "rooms"("id") ON DELETE SET NULL,
        "check_in_date" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
        "check_out_date" TEXT,
        "created_at" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
      );

      CREATE TABLE "case_notes" (
        "id" TEXT PRIMARY KEY,
        "organization_id" TEXT NOT NULL REFERENCES "organizations"("id") ON DELETE CASCADE,
        "client_id" TEXT NOT NULL REFERENCES "clients"("id") ON DELETE CASCADE,
        "facility_id" TEXT REFERENCES "facilities"("id") ON DELETE SET NULL,
        "author_id" TEXT REFERENCES "users"("id") ON DELETE SET NULL,
        "note" TEXT NOT NULL,
        "is_sensitive" INTEGER NOT NULL DEFAULT 1,
        "created_at" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
        "updated_at" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
      );

      CREATE TABLE "outreach_interactions" (
        "id" TEXT PRIMARY KEY,
        "organization_id" TEXT NOT NULL REFERENCES "organizations"("id") ON DELETE CASCADE,
        "facility_id" TEXT REFERENCES "facilities"("id") ON DELETE SET NULL,
        "client_id" TEXT REFERENCES "clients"("id") ON DELETE SET NULL,
        "user_id" TEXT REFERENCES "users"("id") ON DELETE SET NULL,
        "location_desc" TEXT,
        "services_provided" TEXT,
        "notes" TEXT NOT NULL,
        "ai_assisted" INTEGER NOT NULL DEFAULT 0,
        "confirmed_by" TEXT REFERENCES "users"("id") ON DELETE SET NULL,
        "confirmed_at" TEXT,
        "created_at" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
      );

      CREATE TABLE "inventory_items" (
        "id" TEXT PRIMARY KEY,
        "organization_id" TEXT NOT NULL REFERENCES "organizations"("id") ON DELETE CASCADE,
        "facility_id" TEXT NOT NULL REFERENCES "facilities"("id") ON DELETE CASCADE,
        "category" TEXT NOT NULL DEFAULT 'general',
        "item_name" TEXT NOT NULL,
        "quantity" REAL NOT NULL DEFAULT 0,
        "unit" TEXT NOT NULL DEFAULT 'units',
        "min_threshold" REAL,
        "low_stock_limit" INTEGER NOT NULL DEFAULT 10,
        "qr_data" TEXT,
        "brought_by" TEXT,
        "brand" TEXT,
        "sku_upc" TEXT,
        "unit_size" TEXT,
        "storage_notes" TEXT,
        "description" TEXT,
        "tags_json" TEXT NOT NULL DEFAULT '[]',
        "profile_source" TEXT NOT NULL DEFAULT 'manual',
        "updated_by" TEXT REFERENCES "users"("id") ON DELETE SET NULL,
        "last_updated" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
        "created_at" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
      );

      CREATE TABLE "inventory_transactions" (
        "id" TEXT PRIMARY KEY,
        "organization_id" TEXT NOT NULL REFERENCES "organizations"("id") ON DELETE CASCADE,
        "facility_id" TEXT NOT NULL REFERENCES "facilities"("id") ON DELETE CASCADE,
        "item_id" TEXT REFERENCES "inventory_items"("id") ON DELETE SET NULL,
        "staff_id" TEXT REFERENCES "users"("id") ON DELETE SET NULL,
        "client_id" TEXT REFERENCES "clients"("id") ON DELETE SET NULL,
        "use_case" TEXT,
        "transaction_type" TEXT NOT NULL,
        "quantity_delta" REAL,
        "items_json" TEXT NOT NULL DEFAULT '[]',
        "image_url" TEXT,
        "created_at" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
      );

      CREATE TABLE "maintenance_requests" (
        "id" TEXT PRIMARY KEY,
        "organization_id" TEXT NOT NULL REFERENCES "organizations"("id") ON DELETE CASCADE,
        "facility_id" TEXT NOT NULL REFERENCES "facilities"("id") ON DELETE CASCADE,
        "room_id" TEXT REFERENCES "rooms"("id") ON DELETE SET NULL,
        "requester_id" TEXT REFERENCES "users"("id") ON DELETE SET NULL,
        "assigned_to" TEXT REFERENCES "users"("id") ON DELETE SET NULL,
        "description" TEXT NOT NULL,
        "status" TEXT NOT NULL DEFAULT 'open',
        "priority" TEXT NOT NULL DEFAULT 'medium',
        "resolved_at" TEXT,
        "created_at" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
        "updated_at" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
      );

      CREATE TABLE "sos_alerts" (
        "id" TEXT PRIMARY KEY,
        "organization_id" TEXT NOT NULL REFERENCES "organizations"("id") ON DELETE CASCADE,
        "facility_id" TEXT REFERENCES "facilities"("id") ON DELETE SET NULL,
        "triggered_by" TEXT REFERENCES "users"("id") ON DELETE SET NULL,
        "acknowledged_by" TEXT REFERENCES "users"("id") ON DELETE SET NULL,
        "resolved_by" TEXT REFERENCES "users"("id") ON DELETE SET NULL,
        "severity" TEXT NOT NULL DEFAULT 'HIGH',
        "location_description" TEXT,
        "description" TEXT,
        "status" TEXT NOT NULL DEFAULT 'ACTIVE',
        "delivery_status" TEXT NOT NULL DEFAULT 'QUEUED',
        "delivery_receipts_json" TEXT NOT NULL DEFAULT '[]',
        "delivery_warning" TEXT,
        "acknowledgment_note" TEXT,
        "response_notes" TEXT,
        "triggered_at" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
        "acknowledged_at" TEXT,
        "resolved_at" TEXT
      );

      CREATE TABLE "activity_logs" (
        "id" TEXT PRIMARY KEY,
        "organization_id" TEXT NOT NULL REFERENCES "organizations"("id") ON DELETE CASCADE,
        "facility_id" TEXT REFERENCES "facilities"("id") ON DELETE SET NULL,
        "user_id" TEXT REFERENCES "users"("id") ON DELETE SET NULL,
        "raw_content" TEXT,
        "ai_summary" TEXT,
        "tags_json" TEXT NOT NULL DEFAULT '[]',
        "needs_sync" INTEGER NOT NULL DEFAULT 0,
        "created_at" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
      );

      CREATE TABLE "tasks_work_orders" (
        "id" TEXT PRIMARY KEY,
        "organization_id" TEXT NOT NULL REFERENCES "organizations"("id") ON DELETE CASCADE,
        "facility_id" TEXT REFERENCES "facilities"("id") ON DELETE SET NULL,
        "created_by" TEXT REFERENCES "users"("id") ON DELETE SET NULL,
        "assigned_to" TEXT REFERENCES "users"("id") ON DELETE SET NULL,
        "assigned_to_role" TEXT,
        "category" TEXT,
        "priority" TEXT NOT NULL DEFAULT 'medium',
        "title" TEXT,
        "description" TEXT NOT NULL,
        "status" TEXT NOT NULL DEFAULT 'open',
        "due_date" TEXT,
        "completed_at" TEXT,
        "linked_client_id" TEXT REFERENCES "clients"("id") ON DELETE SET NULL,
        "linked_log_id" TEXT REFERENCES "activity_logs"("id") ON DELETE SET NULL,
        "created_at" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
        "updated_at" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
      );

      CREATE TABLE "hmis_records" (
        "id" TEXT PRIMARY KEY,
        "organization_id" TEXT NOT NULL REFERENCES "organizations"("id") ON DELETE CASCADE,
        "facility_id" TEXT REFERENCES "facilities"("id") ON DELETE SET NULL,
        "client_id" TEXT REFERENCES "clients"("id") ON DELETE SET NULL,
        "client_name_hash" TEXT NOT NULL,
        "encrypted_payload" TEXT NOT NULL,
        "encryption_key_version" TEXT NOT NULL DEFAULT 'v1',
        "created_by" TEXT REFERENCES "users"("id") ON DELETE SET NULL,
        "created_at" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
        "updated_at" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
      );

      CREATE TABLE "portal_preferences" (
        "id" TEXT PRIMARY KEY,
        "organization_id" TEXT NOT NULL REFERENCES "organizations"("id") ON DELETE CASCADE,
        "user_id" TEXT NOT NULL REFERENCES "users"("id") ON DELETE CASCADE,
        "language" TEXT NOT NULL DEFAULT 'en',
        "updated_at" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
        UNIQUE("organization_id", "user_id")
      );

      CREATE TABLE "portal_requests" (
        "id" TEXT PRIMARY KEY,
        "organization_id" TEXT NOT NULL REFERENCES "organizations"("id") ON DELETE CASCADE,
        "user_id" TEXT NOT NULL REFERENCES "users"("id") ON DELETE CASCADE,
        "facility_id" TEXT REFERENCES "facilities"("id") ON DELETE SET NULL,
        "category" TEXT NOT NULL,
        "title" TEXT NOT NULL,
        "description" TEXT NOT NULL,
        "preferred_time" TEXT,
        "priority" TEXT NOT NULL DEFAULT 'normal',
        "status" TEXT NOT NULL DEFAULT 'submitted',
        "created_at" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
        "updated_at" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
      );

      CREATE TABLE "portal_messages" (
        "id" TEXT PRIMARY KEY,
        "organization_id" TEXT NOT NULL REFERENCES "organizations"("id") ON DELETE CASCADE,
        "user_id" TEXT NOT NULL REFERENCES "users"("id") ON DELETE CASCADE,
        "request_id" TEXT REFERENCES "portal_requests"("id") ON DELETE SET NULL,
        "sender_type" TEXT NOT NULL,
        "sender_id" TEXT REFERENCES "users"("id") ON DELETE SET NULL,
        "subject" TEXT,
        "body" TEXT NOT NULL,
        "created_at" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
      );

      CREATE TABLE "portal_documents" (
        "id" TEXT PRIMARY KEY,
        "organization_id" TEXT NOT NULL REFERENCES "organizations"("id") ON DELETE CASCADE,
        "user_id" TEXT NOT NULL REFERENCES "users"("id") ON DELETE CASCADE,
        "facility_id" TEXT REFERENCES "facilities"("id") ON DELETE SET NULL,
        "category" TEXT NOT NULL DEFAULT 'general',
        "contains_phi" INTEGER NOT NULL DEFAULT 0,
        "file_name" TEXT NOT NULL,
        "mime_type" TEXT NOT NULL,
        "file_size_bytes" INTEGER NOT NULL,
        "storage_bucket" TEXT NOT NULL,
        "storage_key" TEXT NOT NULL UNIQUE,
        "upload_status" TEXT NOT NULL DEFAULT 'ready',
        "notes" TEXT,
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
