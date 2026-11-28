import Database from "better-sqlite3";
import fs from "fs";
import os from "os";
import path from "path";
import { resolveDatabasePath } from "../config/env.js";

export interface InitSqliteOptions {
  dbPath?: string;
  /**
   * Seeds generic default roles and a single neutral starter facility when empty
   * so legacy local dev endpoints and smoke tests work out of the box without
   * hardcoding any customer/nonprofit branding (DEC-12).
   */
  seedDefaults?: boolean;
}

export const DEFAULT_ORG_ID = "00000000-0000-4000-8000-000000000001";

export const CORE_WORKSPACE_MODULE_KEYS = [
  "inventory",
  "facilities",
  "operations",
  "case_management",
  "outreach",
  "maintenance",
  "hr",
  "incidents",
  "hmis",
] as const;

export type WorkspaceModuleKey = (typeof CORE_WORKSPACE_MODULE_KEYS)[number];

export const DEFAULT_ROLES = [
  { id: "org_admin", name: "Organization Admin", description: "Full organization administrator", is_meta: 1 },
  { id: "admin", name: "Super Admin", description: "Full organization administrator", is_meta: 1 },
  { id: "director", name: "Director", description: "Program and operations director", is_meta: 1 },
  { id: "case_manager", name: "Case Manager", description: "Client casework and care plans", is_meta: 0 },
  { id: "facilities", name: "Facilities Manager", description: "Sites, rooms, maintenance, and inventory", is_meta: 0 },
  { id: "hr", name: "HR Manager", description: "Staff roster and HR records", is_meta: 0 },
  { id: "outreach", name: "Outreach Worker", description: "Field outreach and intake logging", is_meta: 0 },
  { id: "resident", name: "Resident", description: "Resident self-service portal access only", is_meta: 0 },
] as const;

export function ensureSystemRoles(db: Database.Database): void {
  const insertRole = db.prepare(
    "INSERT OR IGNORE INTO Roles (id, name, description, is_meta) VALUES (?, ?, ?, ?)"
  );
  for (const role of DEFAULT_ROLES) {
    insertRole.run(role.id, role.name, role.description, role.is_meta);
  }
}

function ensureColumn(db: Database.Database, table: string, columnDef: string): void {
  try {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${columnDef}`);
  } catch {
    // Column already exists
  }
}

function openDatabaseWithFallback(explicitPath?: string): Database.Database {
  const resolvedPath = resolveDatabasePath(explicitPath);

  const openPath = (targetPath: string): Database.Database => {
    if (targetPath !== ":memory:") {
      const parentDir = path.dirname(targetPath);
      if (parentDir && parentDir !== ".") {
        fs.mkdirSync(parentDir, { recursive: true });
      }
    }
    return new Database(targetPath);
  };

  try {
    return openPath(resolvedPath);
  } catch (primaryError) {
    if (explicitPath && explicitPath.trim().length > 0) {
      throw primaryError;
    }

    const tmpDbPath = path.join(os.tmpdir(), "actionos.db");
    if (resolvedPath !== tmpDbPath && resolvedPath !== ":memory:") {
      try {
        console.warn(
          `[DB] Failed to open SQLite at "${resolvedPath}"; retrying at "${tmpDbPath}".`,
          primaryError
        );
        return openPath(tmpDbPath);
      } catch (tmpError) {
        console.warn(
          `[DB] Failed to open SQLite at "${tmpDbPath}"; falling back to in-memory database.`,
          tmpError
        );
        return new Database(":memory:");
      }
    }

    console.warn(
      `[DB] Failed to open SQLite at "${resolvedPath}"; falling back to in-memory database.`,
      primaryError
    );
    return new Database(":memory:");
  }
}

export function initDatabase(
  dbPathOrOptions?: string | InitSqliteOptions
): Database.Database {
  const options: InitSqliteOptions =
    typeof dbPathOrOptions === "string"
      ? { dbPath: dbPathOrOptions }
      : (dbPathOrOptions ?? {});

  const seedDefaults = options.seedDefaults ?? true;
  const db = openDatabaseWithFallback(options.dbPath);
  db.pragma("foreign_keys = ON");

  db.exec(`
  CREATE TABLE IF NOT EXISTS Organizations (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    slug TEXT UNIQUE NOT NULL,
    status TEXT DEFAULT 'active',
    plan_tier TEXT NOT NULL DEFAULT 'free_full_access',
    subscription_status TEXT NOT NULL DEFAULT 'active',
    organization_type TEXT,
    timezone TEXT NOT NULL DEFAULT 'UTC',
    settings_json TEXT NOT NULL DEFAULT '{}',
    created_by TEXT,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS Module_Entitlements (
    id TEXT PRIMARY KEY,
    organization_id TEXT NOT NULL,
    module_key TEXT NOT NULL,
    enabled INTEGER NOT NULL DEFAULT 1,
    config_json TEXT NOT NULL DEFAULT '{}',
    granted_by TEXT,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    UNIQUE(organization_id, module_key),
    FOREIGN KEY (organization_id) REFERENCES Organizations(id) ON DELETE CASCADE
  );

  CREATE TABLE IF NOT EXISTS Organization_Invitations (
    id TEXT PRIMARY KEY,
    organization_id TEXT NOT NULL,
    email TEXT NOT NULL,
    role TEXT NOT NULL,
    facility_ids TEXT NOT NULL DEFAULT '[]',
    token_hash TEXT UNIQUE NOT NULL,
    invited_by TEXT,
    status TEXT NOT NULL DEFAULT 'pending',
    expires_at DATETIME NOT NULL,
    accepted_at DATETIME,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (organization_id) REFERENCES Organizations(id) ON DELETE CASCADE
  );

  CREATE INDEX IF NOT EXISTS idx_module_entitlements_org
    ON Module_Entitlements(organization_id);
  CREATE INDEX IF NOT EXISTS idx_org_invitations_org
    ON Organization_Invitations(organization_id);
  CREATE INDEX IF NOT EXISTS idx_org_invitations_email
    ON Organization_Invitations(organization_id, email);
  CREATE INDEX IF NOT EXISTS idx_org_invitations_status
    ON Organization_Invitations(status);

  CREATE TABLE IF NOT EXISTS Locations (
    id TEXT PRIMARY KEY,
    organization_id TEXT NOT NULL DEFAULT '${DEFAULT_ORG_ID}',
    name TEXT NOT NULL,
    address TEXT,
    type TEXT
  );

  CREATE TABLE IF NOT EXISTS Roles (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    description TEXT,
    is_meta INTEGER DEFAULT 0
  );

  CREATE TABLE IF NOT EXISTS Users (
    id TEXT PRIMARY KEY,
    organization_id TEXT NOT NULL DEFAULT '${DEFAULT_ORG_ID}',
    email TEXT UNIQUE NOT NULL,
    firstName TEXT,
    lastName TEXT,
    status TEXT DEFAULT 'Pending'
  );

  CREATE TABLE IF NOT EXISTS User_Access (
    user_id TEXT,
    role_id TEXT,
    location_id TEXT,
    organization_id TEXT NOT NULL DEFAULT '${DEFAULT_ORG_ID}',
    PRIMARY KEY (user_id, role_id, location_id),
    FOREIGN KEY (user_id) REFERENCES Users(id) ON DELETE CASCADE,
    FOREIGN KEY (role_id) REFERENCES Roles(id) ON DELETE RESTRICT,
    FOREIGN KEY (location_id) REFERENCES Locations(id) ON DELETE CASCADE
  );

  CREATE TABLE IF NOT EXISTS Inventory (
    id TEXT PRIMARY KEY,
    organization_id TEXT NOT NULL DEFAULT '${DEFAULT_ORG_ID}',
    location_id TEXT,
    category TEXT,
    item_name TEXT NOT NULL,
    quantity REAL DEFAULT 0,
    unit TEXT,
    min_threshold REAL,
    qr_data TEXT,
    brought_by TEXT,
    low_stock_limit INTEGER DEFAULT 10,
    last_updated DATETIME DEFAULT CURRENT_TIMESTAMP,
    updated_by TEXT,
    FOREIGN KEY (location_id) REFERENCES Locations(id)
  );

  CREATE TABLE IF NOT EXISTS Inventory_Transactions (
    id TEXT PRIMARY KEY,
    organization_id TEXT NOT NULL DEFAULT '${DEFAULT_ORG_ID}',
    location_id TEXT,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    staff_id TEXT NOT NULL,
    client_id TEXT,
    use_case TEXT,
    type TEXT NOT NULL,
    items_json TEXT NOT NULL,
    image_url TEXT
  );

  CREATE TABLE IF NOT EXISTS Maintenance_Requests (
    id TEXT PRIMARY KEY,
    organization_id TEXT NOT NULL DEFAULT '${DEFAULT_ORG_ID}',
    location_id TEXT,
    requester_id TEXT,
    description TEXT NOT NULL,
    status TEXT DEFAULT 'Open',
    priority TEXT DEFAULT 'Medium',
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (location_id) REFERENCES Locations(id),
    FOREIGN KEY (requester_id) REFERENCES Users(id)
  );

  CREATE TABLE IF NOT EXISTS HMIS_Records (
    id TEXT PRIMARY KEY,
    organization_id TEXT NOT NULL DEFAULT '${DEFAULT_ORG_ID}',
    client_name_hash TEXT,
    data_json TEXT,
    created_by TEXT,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS Audit_Logs (
    id TEXT PRIMARY KEY,
    actor_id TEXT NOT NULL DEFAULT 'system',
    user_id TEXT,
    organization_id TEXT,
    facility_id TEXT,
    action TEXT NOT NULL,
    resource_type TEXT NOT NULL DEFAULT 'unknown',
    resource TEXT,
    resource_id TEXT,
    ip_address TEXT,
    user_agent TEXT,
    metadata_json TEXT NOT NULL DEFAULT '{}',
    timestamp DATETIME DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS Clients (
    id TEXT PRIMARY KEY,
    organization_id TEXT NOT NULL DEFAULT '${DEFAULT_ORG_ID}',
    firstName TEXT NOT NULL,
    lastName TEXT NOT NULL,
    image_url TEXT,
    animal_info TEXT,
    summary TEXT,
    dob TEXT,
    gender TEXT,
    identity TEXT,
    phone TEXT,
    email TEXT,
    medical_issues TEXT,
    addictions TEXT,
    medications TEXT,
    hmis_id TEXT,
    roi_status TEXT DEFAULT 'None',
    roi_url TEXT,
    tags TEXT,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS Outreach_Interactions (
    id TEXT PRIMARY KEY,
    organization_id TEXT NOT NULL DEFAULT '${DEFAULT_ORG_ID}',
    client_id TEXT,
    user_id TEXT,
    location_desc TEXT,
    services_provided TEXT,
    notes TEXT,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (client_id) REFERENCES Clients(id)
  );

  CREATE TABLE IF NOT EXISTS Rooms (
    id TEXT PRIMARY KEY,
    organization_id TEXT NOT NULL DEFAULT '${DEFAULT_ORG_ID}',
    location_id TEXT,
    room_number TEXT NOT NULL,
    capacity INTEGER DEFAULT 1,
    status TEXT DEFAULT 'Available',
    FOREIGN KEY (location_id) REFERENCES Locations(id)
  );

  CREATE TABLE IF NOT EXISTS Client_Roster (
    id TEXT PRIMARY KEY,
    organization_id TEXT NOT NULL DEFAULT '${DEFAULT_ORG_ID}',
    client_id TEXT,
    location_id TEXT,
    room_id TEXT,
    check_in_date DATETIME DEFAULT CURRENT_TIMESTAMP,
    check_out_date DATETIME,
    FOREIGN KEY (client_id) REFERENCES Clients(id),
    FOREIGN KEY (location_id) REFERENCES Locations(id),
    FOREIGN KEY (room_id) REFERENCES Rooms(id)
  );

  CREATE TABLE IF NOT EXISTS Case_Notes (
    id TEXT PRIMARY KEY,
    organization_id TEXT NOT NULL DEFAULT '${DEFAULT_ORG_ID}',
    client_id TEXT,
    author_id TEXT,
    note TEXT NOT NULL,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (client_id) REFERENCES Clients(id)
  );

  CREATE TABLE IF NOT EXISTS Logs (
    id TEXT PRIMARY KEY,
    organization_id TEXT NOT NULL DEFAULT '${DEFAULT_ORG_ID}',
    user_id TEXT NOT NULL,
    site_id TEXT,
    raw_content TEXT,
    ai_summary TEXT,
    tags TEXT,
    needs_sync INTEGER DEFAULT 0,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS Tasks_WorkOrders (
    id TEXT PRIMARY KEY,
    organization_id TEXT NOT NULL DEFAULT '${DEFAULT_ORG_ID}',
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    created_by TEXT,
    assigned_to TEXT,
    assigned_to_role TEXT,
    site_id TEXT,
    category TEXT,
    priority TEXT DEFAULT 'Medium',
    title TEXT,
    description TEXT,
    status TEXT DEFAULT 'Open',
    due_date DATETIME,
    completed_at DATETIME,
    linked_client_id TEXT,
    linked_log_id TEXT,
    FOREIGN KEY (linked_client_id) REFERENCES Clients(id)
  );

  CREATE TABLE IF NOT EXISTS Incidents_SOS (
    id TEXT PRIMARY KEY,
    organization_id TEXT NOT NULL DEFAULT '${DEFAULT_ORG_ID}',
    triggered_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    resolved_at DATETIME,
    triggered_by TEXT NOT NULL,
    site_id TEXT,
    severity TEXT DEFAULT 'HIGH',
    location_description TEXT,
    status TEXT DEFAULT 'ACTIVE',
    response_notes TEXT
  );
  `);

  ensureColumn(db, "Organizations", "plan_tier TEXT NOT NULL DEFAULT 'free_full_access'");
  ensureColumn(db, "Organizations", "subscription_status TEXT NOT NULL DEFAULT 'active'");
  ensureColumn(db, "Organizations", "organization_type TEXT");
  ensureColumn(db, "Organizations", "timezone TEXT NOT NULL DEFAULT 'UTC'");
  ensureColumn(db, "Organizations", "settings_json TEXT NOT NULL DEFAULT '{}'");

  // Idempotent column upgrades for pre-existing local SQLite databases
  const tenantTables = [
    "Locations",
    "Users",
    "User_Access",
    "Inventory",
    "Inventory_Transactions",
    "Maintenance_Requests",
    "HMIS_Records",
    "Clients",
    "Outreach_Interactions",
    "Rooms",
    "Client_Roster",
    "Case_Notes",
    "Logs",
    "Tasks_WorkOrders",
    "Incidents_SOS",
  ];
  for (const table of tenantTables) {
    ensureColumn(db, table, `organization_id TEXT NOT NULL DEFAULT '${DEFAULT_ORG_ID}'`);
  }
  ensureColumn(db, "Inventory_Transactions", "location_id TEXT");
  ensureColumn(db, "Inventory", "brought_by TEXT");
  ensureColumn(db, "Inventory", "low_stock_limit INTEGER DEFAULT 10");
  ensureColumn(db, "Inventory", "qr_data TEXT");

  const clientCols = [
    "dob TEXT",
    "gender TEXT",
    "identity TEXT",
    "phone TEXT",
    "email TEXT",
    "medical_issues TEXT",
    "addictions TEXT",
    "medications TEXT",
    "hmis_id TEXT",
    "roi_status TEXT DEFAULT 'None'",
    "roi_url TEXT",
    "tags TEXT",
  ];
  for (const col of clientCols) {
    ensureColumn(db, "Clients", col);
  }

  const auditCols = [
    "actor_id TEXT DEFAULT 'system'",
    "organization_id TEXT",
    "facility_id TEXT",
    "resource_type TEXT DEFAULT 'unknown'",
    "ip_address TEXT",
    "user_agent TEXT",
    "metadata_json TEXT DEFAULT '{}'",
  ];
  for (const col of auditCols) {
    ensureColumn(db, "Audit_Logs", col);
  }
  ensureColumn(db, "Organizations", "created_by TEXT");

  // Enforce append-only immutability on SQLite Audit_Logs matching PostgreSQL
  db.exec(`
  CREATE TRIGGER IF NOT EXISTS trg_sqlite_audit_logs_no_update
  BEFORE UPDATE ON Audit_Logs
  BEGIN
    SELECT RAISE(ABORT, 'Audit_Logs is append-only: UPDATE operations are forbidden');
  END;

  CREATE TRIGGER IF NOT EXISTS trg_sqlite_audit_logs_no_delete
  BEFORE DELETE ON Audit_Logs
  BEGIN
    SELECT RAISE(ABORT, 'Audit_Logs is append-only: DELETE operations are forbidden');
  END;
  `);

  // System role definitions are required for onboarding, invitations, and RBAC
  // regardless of whether starter tenant/facility seed data is enabled.
  ensureSystemRoles(db);

  if (seedDefaults) {
    db.prepare(
      "INSERT OR IGNORE INTO Organizations (id, name, slug, status, plan_tier, subscription_status) VALUES (?, ?, ?, ?, ?, ?)"
    ).run(DEFAULT_ORG_ID, "Default Organization", "default", "active", "free_full_access", "active");

    const insertEntitlement = db.prepare(
      "INSERT OR IGNORE INTO Module_Entitlements (id, organization_id, module_key, enabled, config_json) VALUES (?, ?, ?, 1, '{}')"
    );
    for (const moduleKey of CORE_WORKSPACE_MODULE_KEYS) {
      insertEntitlement.run(`ent-${DEFAULT_ORG_ID}-${moduleKey}`, DEFAULT_ORG_ID, moduleKey);
    }

    const locationCount = db
      .prepare("SELECT COUNT(*) as count FROM Locations")
      .get() as { count: number };

    if (locationCount.count === 0) {
      db.prepare(
        "INSERT INTO Locations (id, organization_id, name, address, type) VALUES (?, ?, ?, ?, ?)"
      ).run("loc1", DEFAULT_ORG_ID, "Primary Facility", null, "Facility");
    }
  }

  return db;
}
