import crypto from "crypto";
import type Database from "better-sqlite3";
import type { AuthenticatedContext } from "../middleware/auth.js";
import { decryptLegacyCompatible, SENSITIVE_CLIENT_PHI_FIELDS } from "./crypto.js";

const initializedDbs = new WeakSet<Database.Database>();

function ensureColumnSafe(db: Database.Database, table: string, columnDef: string): void {
  try {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${columnDef}`);
  } catch {
    // Column already exists
  }
}

/**
 * Idempotent schema upgrade helper for caseload isolation (`Case_Assignments`),
 * client status/caseload metadata, HMIS client linkage, and human-confirmed
 * outreach tracking. Keeps `server/db/sqlite.ts` untouched to avoid parallel
 * workstream merge conflicts.
 */
export function ensureCaseloadSchema(db: Database.Database): void {
  if (initializedDbs.has(db)) {
    return;
  }

  db.exec(`
    CREATE TABLE IF NOT EXISTS Case_Assignments (
      id TEXT PRIMARY KEY,
      organization_id TEXT NOT NULL,
      client_id TEXT NOT NULL,
      staff_user_id TEXT NOT NULL,
      facility_id TEXT,
      role_in_case TEXT NOT NULL DEFAULT 'primary',
      active INTEGER NOT NULL DEFAULT 1,
      assigned_by TEXT,
      assigned_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      unassigned_at DATETIME,
      FOREIGN KEY (client_id) REFERENCES Clients(id) ON DELETE CASCADE,
      FOREIGN KEY (staff_user_id) REFERENCES Users(id) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS idx_case_assignments_org
      ON Case_Assignments(organization_id);
    CREATE INDEX IF NOT EXISTS idx_case_assignments_client_active
      ON Case_Assignments(client_id, active);
    CREATE INDEX IF NOT EXISTS idx_case_assignments_staff_active
      ON Case_Assignments(staff_user_id, active);
  `);

  ensureColumnSafe(db, "Clients", "assigned_case_manager_id TEXT");
  ensureColumnSafe(db, "Clients", "primary_facility_id TEXT");
  ensureColumnSafe(db, "Clients", "status TEXT DEFAULT 'active'");

  ensureColumnSafe(db, "HMIS_Records", "client_id TEXT");
  ensureColumnSafe(db, "HMIS_Records", "facility_id TEXT");
  ensureColumnSafe(db, "HMIS_Records", "encryption_key_version TEXT DEFAULT 'v1'");

  ensureColumnSafe(db, "Outreach_Interactions", "ai_assisted INTEGER NOT NULL DEFAULT 0");
  ensureColumnSafe(db, "Outreach_Interactions", "confirmed_by TEXT");
  ensureColumnSafe(db, "Outreach_Interactions", "confirmed_at DATETIME");

  initializedDbs.add(db);
}

/**
 * Returns true if the caller holds an explicit org-wide clinical/admin override
 * capability (`org:manage`, `clients:read_all`, `admin:*`, or org-wide role).
 */
export function hasOrgWideClientOverride(authContext: AuthenticatedContext): boolean {
  const caps = authContext.capabilities as readonly string[];
  return (
    authContext.isOrgWide ||
    caps.includes("org:manage") ||
    caps.includes("clients:read_all") ||
    caps.includes("admin:*")
  );
}

export interface ClientAccessCheck {
  ok: boolean;
  status?: 403 | 404;
  code?: "NOT_FOUND" | "FORBIDDEN_TENANT" | "FORBIDDEN_CASELOAD";
  error?: string;
  client?: Record<string, unknown> & {
    id: string;
    organization_id: string;
    firstName: string;
    lastName: string;
    assigned_case_manager_id?: string | null;
    primary_facility_id?: string | null;
    status?: string | null;
  };
}

/**
 * Verifies tenant ownership and tiered caseload assignment for a specific client (`DEC-09`).
 */
export function verifyClientCaseloadAccess(
  db: Database.Database,
  authContext: AuthenticatedContext,
  clientId: string
): ClientAccessCheck {
  ensureCaseloadSchema(db);

  const client = db
    .prepare("SELECT * FROM Clients WHERE id = ?")
    .get(clientId) as
    | (Record<string, unknown> & {
        id: string;
        organization_id: string;
        firstName: string;
        lastName: string;
        assigned_case_manager_id?: string | null;
        primary_facility_id?: string | null;
        status?: string | null;
      })
    | undefined;

  if (!client) {
    return {
      ok: false,
      status: 404,
      code: "NOT_FOUND",
      error: "Client not found.",
    };
  }

  if (client.organization_id !== authContext.organizationId) {
    return {
      ok: false,
      status: 403,
      code: "FORBIDDEN_TENANT",
      error: "Access denied: client belongs to a different organization.",
    };
  }

  if (hasOrgWideClientOverride(authContext)) {
    return { ok: true, client };
  }

  if (client.assigned_case_manager_id === authContext.userId) {
    return { ok: true, client };
  }

  const assignment = db
    .prepare(
      `
      SELECT id FROM Case_Assignments
      WHERE organization_id = ?
        AND client_id = ?
        AND staff_user_id = ?
        AND active = 1
      LIMIT 1
    `
    )
    .get(authContext.organizationId, clientId, authContext.userId) as { id: string } | undefined;

  if (!assignment) {
    return {
      ok: false,
      status: 403,
      code: "FORBIDDEN_CASELOAD",
      error:
        "Access denied: this client is not assigned to your caseload. Use minimal intake lookup or request a caseload transfer.",
    };
  }

  return { ok: true, client };
}

/**
 * Assigns a staff member to a client's active caseload idempotently.
 */
export function assignClientToCaseload(
  db: Database.Database,
  params: {
    organizationId: string;
    clientId: string;
    staffUserId: string;
    facilityId?: string | null;
    roleInCase?: string;
    assignedBy?: string | null;
    replacePrimary?: boolean;
  }
): string {
  ensureCaseloadSchema(db);

  const roleInCase = params.roleInCase ?? "primary";

  if (params.replacePrimary && roleInCase === "primary") {
    db.prepare(
      `
      UPDATE Case_Assignments
      SET active = 0, unassigned_at = CURRENT_TIMESTAMP
      WHERE organization_id = ? AND client_id = ? AND role_in_case = 'primary' AND active = 1
    `
    ).run(params.organizationId, params.clientId);
  }

  const existing = db
    .prepare(
      `
      SELECT id FROM Case_Assignments
      WHERE organization_id = ? AND client_id = ? AND staff_user_id = ? AND active = 1
      LIMIT 1
    `
    )
    .get(params.organizationId, params.clientId, params.staffUserId) as { id: string } | undefined;

  let assignmentId: string;
  if (existing) {
    assignmentId = existing.id;
  } else {
    assignmentId = crypto.randomUUID();
    db.prepare(
      `
      INSERT INTO Case_Assignments (
        id, organization_id, client_id, staff_user_id, facility_id,
        role_in_case, active, assigned_by
      ) VALUES (?, ?, ?, ?, ?, ?, 1, ?)
    `
    ).run(
      assignmentId,
      params.organizationId,
      params.clientId,
      params.staffUserId,
      params.facilityId ?? null,
      roleInCase,
      params.assignedBy ?? params.staffUserId
    );
  }

  if (roleInCase === "primary") {
    db.prepare(
      "UPDATE Clients SET assigned_case_manager_id = ? WHERE id = ? AND organization_id = ?"
    ).run(params.staffUserId, params.clientId, params.organizationId);
  }

  return assignmentId;
}

/**
 * Decrypts all protected PHI fields on a client record before returning it to
 * an authorized caller.
 */
export function decryptClientRecord<T extends Record<string, unknown>>(row: T): T {
  const result: Record<string, unknown> = { ...row };
  for (const field of SENSITIVE_CLIENT_PHI_FIELDS) {
    if (field in result && typeof result[field] === "string") {
      result[field] = decryptLegacyCompatible(result[field] as string).plaintext;
    }
  }
  return result as T;
}

/**
 * Formats minimal non-PHI intake lookup display fields (`DEC-09`):
 * first name + last initial (never full last name, medical notes, or contact info).
 */
export function formatMinimalClientLookupRow(row: {
  id: string;
  firstName: string;
  lastName: string;
  status?: string | null;
  facility_id?: string | null;
  facility_name?: string | null;
  assigned_to_me?: number | boolean;
}) {
  const first = (row.firstName || "").trim();
  const last = (row.lastName || "").trim();
  const firstInitial = first ? first[0].toUpperCase() : "";
  const lastInitial = last ? last[0].toUpperCase() : "";
  const displayName = first
    ? lastInitial
      ? `${first} ${lastInitial}.`
      : first
    : "Unnamed Client";

  return {
    id: row.id,
    display_name: displayName,
    initials: `${firstInitial}${lastInitial}` || "?",
    status: row.status || "active",
    facility_id: row.facility_id ?? null,
    facility_name: row.facility_name ?? null,
    assigned_to_me: Boolean(row.assigned_to_me),
  };
}
