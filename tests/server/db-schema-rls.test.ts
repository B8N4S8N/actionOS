import fs from "fs";
import path from "path";
import { getTableConfig } from "drizzle-orm/pg-core";
import { describe, expect, it, vi } from "vitest";
import {
  assertValidOrgId,
  isValidUuid,
  withTenantContext,
  type TenantCapableDb,
  type TenantTransactionLike,
} from "../../server/db/postgres";
import { schema, TENANT_SCOPED_TABLES } from "../../server/db/schema";

const projectRoot = path.resolve(__dirname, "../..");
const drizzleDir = path.join(projectRoot, "drizzle");

describe("PostgreSQL Drizzle schema integrity", () => {
  const requiredFoundationTables = [
    "organizations",
    "facilities",
    "users",
    "role_definitions",
    "permissions",
    "role_permissions",
    "organization_memberships",
    "membership_roles",
    "facility_assignments",
    "module_entitlements",
    "organization_invitations",
    "dashboard_templates",
    "dashboard_widget_grants",
    "user_dashboard_layouts",
  ];

  const requiredOperationalTables = [
    "staff",
    "hr_documents",
    "clients",
    "case_assignments",
    "rooms",
    "client_roster",
    "case_notes",
    "outreach_interactions",
    "inventory_items",
    "inventory_transactions",
    "maintenance_requests",
    "sos_alerts",
    "activity_logs",
    "tasks_work_orders",
    "hmis_records",
    "audit_logs",
    "portal_preferences",
    "portal_requests",
    "portal_messages",
    "portal_documents",
  ];

  const tablesBySqlName = new Map(
    Object.values(schema).map((table) => {
      const cfg = getTableConfig(table);
      return [cfg.name, cfg] as const;
    })
  );

  it("defines every required multi-tenant foundation and operational table", () => {
    for (const tableName of [...requiredFoundationTables, ...requiredOperationalTables]) {
      expect(tablesBySqlName.has(tableName), `Missing table ${tableName}`).toBe(true);
    }
  });

  it("uses UUID primary keys on all entity tables and composite UUID keys on join tables", () => {
    const compositeJoinTables = new Set(["role_permissions", "membership_roles"]);

    for (const [name, cfg] of tablesBySqlName.entries()) {
      if (compositeJoinTables.has(name)) {
        expect(cfg.primaryKeys.length, `${name} should define composite PK`).toBe(1);
        for (const pkCol of cfg.primaryKeys[0].columns) {
          const realCol = cfg.columns.find((c) => c.name === pkCol.name);
          expect(realCol, `${name}.${pkCol.name} should exist on table`).toBeDefined();
          expect(realCol?.dataType, `${name}.${pkCol.name} should be uuid`).toBe("string");
          expect(realCol?.getSQLType(), `${name}.${pkCol.name} SQL type`).toBe("uuid");
        }
      } else {
        const idCol = cfg.columns.find((c) => c.name === "id");
        expect(idCol, `${name} should have id column`).toBeDefined();
        expect(idCol?.primary, `${name}.id should be primary key`).toBe(true);
        expect(idCol?.getSQLType(), `${name}.id should be uuid`).toBe("uuid");
      }
    }
  });

  it("scopes every tenant table (except organizations itself) with an organization_id foreign key", () => {
    for (const tableName of TENANT_SCOPED_TABLES) {
      if (tableName === "organizations") continue;

      const cfg = tablesBySqlName.get(tableName);
      expect(cfg, `Missing config for ${tableName}`).toBeDefined();

      const orgCol = cfg!.columns.find((c) => c.name === "organization_id");
      expect(orgCol, `${tableName} must have organization_id column`).toBeDefined();
      expect(orgCol?.getSQLType()).toBe("uuid");

      const hasOrgFk = cfg!.foreignKeys.some((fk) => {
        const ref = fk.reference();
        return (
          ref.columns.some((c) => c.name === "organization_id") &&
          getTableConfig(ref.foreignTable).name === "organizations"
        );
      });
      expect(hasOrgFk, `${tableName}.organization_id must reference organizations.id`).toBe(true);
    }
  });
});

describe("Drizzle SQL migrations, RLS policies, and audit immutability trigger", () => {
  const journalPath = path.join(drizzleDir, "meta", "_journal.json");
  const rlsSqlPath = path.join(drizzleDir, "0001_rls_and_audit_immutability.sql");

  const readAllMigrationSql = () => {
    const journal = JSON.parse(fs.readFileSync(journalPath, "utf8")) as {
      entries: Array<{ tag: string }>;
    };
    return journal.entries
      .map((entry) => fs.readFileSync(path.join(drizzleDir, `${entry.tag}.sql`), "utf8"))
      .join("\n\n");
  };

  it("registers schema, RLS/audit, DEC-15, INFRA-01, and RLS hardening migrations in Drizzle journal", () => {
    expect(fs.existsSync(journalPath)).toBe(true);
    const journal = JSON.parse(fs.readFileSync(journalPath, "utf8")) as {
      entries: Array<{ tag: string }>;
    };
    const tags = journal.entries.map((e) => e.tag);
    expect(tags).toContain("0000_init_multi_tenant_schema");
    expect(tags).toContain("0001_rls_and_audit_immutability");
    expect(tags).toContain("0002_org_invitations_and_plan_tier");
    expect(tags).toContain("0003_auth_tenant_dashboard_persistence");
    expect(tags).toContain("0004_rls_security_hardening");
    expect(tags).toContain("0005_phase3_operational_persistence");
  });

  it("hardens Supabase PostgREST roles, global table RLS, function search_path, and RLS initplans in 0004 and 0005", () => {
    const m0004 = fs.readFileSync(
      path.join(drizzleDir, "0004_rls_security_hardening.sql"),
      "utf8"
    );
    const m0005 = fs.readFileSync(
      path.join(drizzleDir, "0005_phase3_operational_persistence.sql"),
      "utf8"
    );
    const hardenedSql = `${m0004}\n\n${m0005}`;

    // Guarded anon/authenticated privilege lockdown for both Supabase and vanilla Postgres
    expect(m0004).toContain("pg_catalog.pg_roles");
    expect(m0004).toContain("ARRAY['anon', 'authenticated']");
    expect(m0004).toContain("REVOKE ALL ON SCHEMA public FROM %I");
    expect(m0004).toContain("REVOKE ALL ON ALL TABLES IN SCHEMA public FROM %I");
    expect(m0004).toContain("REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM %I");
    expect(m0004).toContain("ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON TABLES FROM %I");
    expect(m0004).toContain("ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON SEQUENCES FROM %I");

    // Global identity/RBAC tables enable & force RLS with backend-only policy
    for (const globalTable of ["users", "permissions", "role_permissions"]) {
      expect(m0004).toContain(`ALTER TABLE "public"."${globalTable}" ENABLE ROW LEVEL SECURITY;`);
      expect(m0004).toContain(`ALTER TABLE "public"."${globalTable}" FORCE ROW LEVEL SECURITY;`);
      expect(m0004).toContain(`ON "public"."${globalTable}"`);
    }
    expect(m0004).toContain("(SELECT current_user) NOT IN ('anon', 'authenticated')");

    // Immutable search_path on functions
    expect(m0004).toMatch(/CREATE OR REPLACE FUNCTION "public"\."app_current_org_id"\(\)[\s\S]*SET search_path = ''/);
    expect(m0004).toMatch(/CREATE OR REPLACE FUNCTION "public"\."prevent_audit_log_mutation"\(\)[\s\S]*SET search_path = ''/);
    expect(m0004).toContain("pg_catalog.current_setting('app.current_org_id', true)");

    // Initplan-wrapped current_setting across all tenant & bootstrap policies
    for (const tableName of TENANT_SCOPED_TABLES) {
      expect(hardenedSql, `Missing initplan-hardened policy for ${tableName}`).toMatch(
        new RegExp(`ON (?:"public"\\.)?"${tableName}"`)
      );
    }
    expect(m0004).toContain("NULLIF((SELECT current_setting('app.current_org_id', true)), '')::uuid");
    expect(m0004).toContain("NULLIF((SELECT current_setting('app.current_user_id', true)), '')::uuid");
    expect(m0004).toContain("NULLIF((SELECT current_setting('app.invite_token_hash', true)), '')");
    expect(m0004).not.toMatch(/DISABLE ROW LEVEL SECURITY/i);

    // Phase 3 operational parity & resident portal RLS in 0005
    for (const portalTable of [
      "portal_preferences",
      "portal_requests",
      "portal_messages",
      "portal_documents",
    ]) {
      expect(m0005).toContain(`CREATE TABLE "${portalTable}"`);
      expect(m0005).toContain(`ALTER TABLE "${portalTable}" ENABLE ROW LEVEL SECURITY;`);
      expect(m0005).toContain(`ALTER TABLE "${portalTable}" FORCE ROW LEVEL SECURITY;`);
      expect(m0005).toContain(`ON "${portalTable}"`);
    }
    expect(m0005).toContain("NULLIF((SELECT current_setting('app.current_org_id', true)), '')::uuid");
    expect(m0005).not.toMatch(/DISABLE ROW LEVEL SECURITY/i);
  });

  it("avoids concurrent Promise.all queries on a single pg transaction client in Postgres stores", () => {
    const pgTenantStoreSource = fs.readFileSync(
      path.join(projectRoot, "server", "db", "tenant-store-postgres.ts"),
      "utf8"
    );
    expect(pgTenantStoreSource).not.toMatch(/Promise\.(all|allSettled|race|any)\s*\(/);

    const pgOperationalStoreSource = fs.readFileSync(
      path.join(projectRoot, "server", "db", "operational-store-postgres.ts"),
      "utf8"
    );
    expect(pgOperationalStoreSource).not.toMatch(/Promise\.(all|allSettled|race|any)\s*\(/);
  });

  it("keeps 0003 migration aligned with schema columns, system roles seed, and narrow pre-tenant SELECT RLS", () => {
    const m0003 = fs.readFileSync(
      path.join(drizzleDir, "0003_auth_tenant_dashboard_persistence.sql"),
      "utf8"
    );

    // New columns aligned with server/db/schema.ts
    expect(m0003).toContain('"organization_type"');
    expect(m0003).toContain('"timezone"');
    expect(m0003).toContain('"created_by"');
    expect(m0003).toContain('"role_key"');
    expect(m0003).toContain('"description"');
    expect(m0003).toContain("user_dashboard_layouts_org_user_uq");
    expect(m0003).toContain("role_definitions_system_key_uq");

    // Canonical system roles seeded idempotently
    for (const roleKey of [
      "org_admin",
      "admin",
      "director",
      "case_manager",
      "facilities",
      "hr",
      "outreach",
      "resident",
    ]) {
      expect(m0003).toContain(`'${roleKey}'`);
    }

    // Narrow SELECT-only bootstrap policies (never weaken writes or tenant isolation)
    expect(m0003).toContain("organization_memberships_self_select");
    expect(m0003).toContain("current_setting('app.current_user_id', true)");
    expect(m0003).toContain("organization_invitations_token_select");
    expect(m0003).toContain("current_setting('app.invite_token_hash', true)");
    expect(m0003).not.toMatch(/DISABLE ROW LEVEL SECURITY/i);
  });

  it("creates all tenant-scoped tables and foreign keys across registered migrations", () => {
    const combinedSql = readAllMigrationSql();
    for (const tableName of TENANT_SCOPED_TABLES) {
      expect(combinedSql).toContain(`CREATE TABLE "${tableName}"`);
    }
    expect(combinedSql).toContain("FOREIGN KEY");
    expect(combinedSql).toContain("free_full_access");
    expect(combinedSql).toContain("subscription_status");
  });

  it("enables and forces PostgreSQL RLS with current_setting('app.current_org_id', true) on every tenant table", () => {
    const combinedSql = readAllMigrationSql();

    for (const tableName of TENANT_SCOPED_TABLES) {
      expect(combinedSql, `Missing ENABLE RLS for ${tableName}`).toContain(
        `ALTER TABLE "${tableName}" ENABLE ROW LEVEL SECURITY;`
      );
      expect(combinedSql, `Missing FORCE RLS for ${tableName}`).toContain(
        `ALTER TABLE "${tableName}" FORCE ROW LEVEL SECURITY;`
      );
      expect(combinedSql, `Missing RLS policy for ${tableName}`).toMatch(
        new RegExp(`CREATE POLICY "[a-z0-9_]+" ON "${tableName}"`, "i")
      );
    }

    expect(combinedSql).toContain("current_setting('app.current_org_id', true)");
  });

  it("enforces append-only immutability on audit_logs via BEFORE UPDATE OR DELETE trigger", () => {
    const rlsSql = fs.readFileSync(rlsSqlPath, "utf8");

    expect(rlsSql).toContain("CREATE OR REPLACE FUNCTION prevent_audit_log_mutation()");
    expect(rlsSql).toContain("CREATE TRIGGER trg_audit_logs_immutable");
    expect(rlsSql).toContain('BEFORE UPDATE OR DELETE ON "audit_logs"');
    expect(rlsSql).toContain("audit_logs_tenant_select");
    expect(rlsSql).toContain("audit_logs_tenant_insert");
    expect(rlsSql).not.toMatch(/CREATE POLICY .* ON "audit_logs"[\s\S]*FOR (UPDATE|DELETE)/i);
  });
});

describe("withTenantContext transaction scoping", () => {
  it("validates organization UUIDs strictly before opening a transaction", async () => {
    expect(isValidUuid("550e8400-e29b-41d4-a716-446655440000")).toBe(true);
    expect(isValidUuid("not-a-uuid")).toBe(false);
    expect(() => assertValidOrgId("'; DROP TABLE organizations; --")).toThrow(/valid organization UUID/i);

    const mockTx: TenantTransactionLike = { execute: vi.fn() };
    const mockDb: TenantCapableDb = {
      transaction: vi.fn(async (cb) => cb(mockTx)),
    };

    await expect(
      withTenantContext("invalid-org-id", async () => "nope", mockDb)
    ).rejects.toThrow(/valid organization UUID/i);
    expect(mockDb.transaction).not.toHaveBeenCalled();
  });

  it("sets transaction-local app.current_org_id via set_config(..., true) before executing callback", async () => {
    const orgId = "550e8400-e29b-41d4-a716-446655440000";
    const callOrder: string[] = [];

    const mockTx: TenantTransactionLike = {
      execute: vi.fn(async (query) => {
        callOrder.push("set_config");
        const queryChunks = (query as { queryChunks?: Array<{ value?: string[] } | string> }).queryChunks ?? [];
        const rendered = queryChunks
          .map((chunk) => (typeof chunk === "string" ? chunk : (chunk.value ?? []).join("")))
          .join("");
        expect(rendered).toContain("set_config('app.current_org_id'");
        expect(rendered).toContain(", true)");
        expect(queryChunks).toContain(orgId);
        return { rows: [{ set_config: orgId }] };
      }),
    };

    const mockDb: TenantCapableDb = {
      transaction: vi.fn(async (cb) => {
        callOrder.push("begin");
        const result = await cb(mockTx);
        callOrder.push("commit");
        return result;
      }),
    };

    const result = await withTenantContext(
      orgId,
      async (tx) => {
        expect(tx).toBe(mockTx);
        callOrder.push("query");
        return { scopedOrg: orgId };
      },
      mockDb
    );

    expect(result).toEqual({ scopedOrg: orgId });
    expect(callOrder).toEqual(["begin", "set_config", "query", "commit"]);
    expect(mockTx.execute).toHaveBeenCalledTimes(1);
  });

  it("throws a clear error when DATABASE_URL is unset and no db instance is supplied", async () => {
    const prev = process.env.DATABASE_URL;
    delete process.env.DATABASE_URL;

    try {
      await expect(
        withTenantContext("550e8400-e29b-41d4-a716-446655440000", async () => "ok")
      ).rejects.toThrow(/DATABASE_URL/i);
    } finally {
      if (prev !== undefined) {
        process.env.DATABASE_URL = prev;
      }
    }
  });
});
