import crypto from "crypto";
import type Database from "better-sqlite3";
import {
  computeRoomStatus,
  type ActivityLogItem,
  type FacilityRoom,
  type HrStaffAssignment,
  type HrStaffMember,
  type MaintenancePriority,
  type MaintenanceRequestItem,
  type MaintenanceStatus,
  type OccupancySummary,
  type RoomOccupant,
  type WorkOrderTaskItem,
} from "../../shared/contracts.js";
import {
  verifyFacilityAccess,
  type AuthenticatedContext,
  type FacilityAccessCheckResult,
} from "../middleware/auth.js";
import {
  assignClientToCaseload as assignClientToCaseloadSqlite,
  ensureCaseloadSchema,
  verifyClientCaseloadAccess as verifyClientCaseloadAccessSqlite,
} from "../services/caseload.js";
import {
  ensureInventoryProfileColumns,
  InventoryServiceError,
  type CommitProductProfilesInput,
  type CreateItemInput,
  type InventoryItemRecord,
  type InventoryMovementType,
  type InventoryProfileSource,
  type InventoryTransactionItemDetail,
  type InventoryTransactionRecord,
  type ListInventoryOptions,
  type ListTransactionsOptions,
  type RecordTransactionInput,
  type UpdateItemMetadataInput,
} from "../services/inventory.js";
import {
  OperationalStoreError,
  type AcknowledgeSosInput,
  type AssignCaseloadInput,
  type AssignClientRoomInput,
  type CheckInRoomInput,
  type CheckInRoomResult,
  type CheckOutRoomInput,
  type CheckOutRoomResult,
  type ClientAccessCheckResult,
  type ClientCaseloadAssignmentRow,
  type ClientDetailExtra,
  type CommitActionPlanInput,
  type CommitActionPlanResult,
  type CommitProductProfilesStoreResult,
  type CreateClientInput,
  type CreateHmisInput,
  type CreateMaintenanceInput,
  type CreateOutreachInput,
  type CreateRoomInput,
  type CreateSosAlertInput,
  type InventoryTransactionCommitResult,
  type ListHrStaffOptions,
  type ListLogsOptions,
  type ListMaintenanceOptions,
  type ListSosAlertsOptions,
  type ListTasksOptions,
  type MinimalClientLookupSourceRow,
  type OperationalStore,
  type OrgUserSummary,
  type PortalDocumentRow,
  type PortalMeData,
  type PortalMessageRow,
  type PortalRequestRow,
  type ResolveSosInput,
  type StoredCaseNoteRow,
  type StoredClientRow,
  type StoredHmisRow,
  type StoredOutreachRow,
  type StoredSosIncidentRow,
  type UpdateClientFields,
  type UpdateMaintenanceInput,
  type UpdateMaintenanceResult,
  type UpdateRoomStatusInput,
  type UpdateSosDeliveryInput,
} from "./operational-store.js";

// ============================================================================
// Idempotent SQLite Schema Upgrades (Preserved from Route Initializers)
// ============================================================================

const SOS_EXTRA_COLUMNS: ReadonlyArray<{ name: string; definition: string }> = [
  { name: "facility_id", definition: "facility_id TEXT" },
  { name: "reported_by", definition: "reported_by TEXT" },
  { name: "location_note", definition: "location_note TEXT" },
  { name: "description", definition: "description TEXT" },
  { name: "lifecycle_status", definition: "lifecycle_status TEXT DEFAULT 'ACTIVE'" },
  { name: "acknowledged_by", definition: "acknowledged_by TEXT" },
  { name: "acknowledged_at", definition: "acknowledged_at DATETIME" },
  { name: "acknowledgment_note", definition: "acknowledgment_note TEXT" },
  { name: "resolved_by", definition: "resolved_by TEXT" },
  { name: "resolution_notes", definition: "resolution_notes TEXT" },
  {
    name: "delivery_status",
    definition: "delivery_status TEXT NOT NULL DEFAULT 'unconfigured'",
  },
  {
    name: "delivery_receipts_json",
    definition: "delivery_receipts_json TEXT NOT NULL DEFAULT '[]'",
  },
  { name: "delivery_warning", definition: "delivery_warning TEXT" },
];

function ensureSqliteOperationalSchema(db: Database.Database): void {
  ensureInventoryProfileColumns(db);
  ensureCaseloadSchema(db);

  try {
    db.exec("ALTER TABLE Maintenance_Requests ADD COLUMN room_id TEXT");
  } catch {
    // Column already exists
  }

  const sosCols = db
    .prepare("PRAGMA table_info(Incidents_SOS)")
    .all() as Array<{ name: string }>;
  const existingSosCols = new Set(sosCols.map((c) => c.name));
  for (const col of SOS_EXTRA_COLUMNS) {
    if (!existingSosCols.has(col.name)) {
      try {
        db.exec(`ALTER TABLE Incidents_SOS ADD COLUMN ${col.definition}`);
      } catch {
        // Ignore concurrent add
      }
    }
  }
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_incidents_sos_org_status
      ON Incidents_SOS(organization_id, status, triggered_at);
  `);

  db.exec(`
  CREATE TABLE IF NOT EXISTS Portal_Preferences (
    organization_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    language TEXT NOT NULL DEFAULT 'en',
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (organization_id, user_id),
    FOREIGN KEY (organization_id) REFERENCES Organizations(id) ON DELETE CASCADE,
    FOREIGN KEY (user_id) REFERENCES Users(id) ON DELETE CASCADE
  );

  CREATE TABLE IF NOT EXISTS Portal_Requests (
    id TEXT PRIMARY KEY,
    organization_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    facility_id TEXT,
    category TEXT NOT NULL,
    title TEXT NOT NULL,
    description TEXT NOT NULL,
    preferred_time TEXT,
    priority TEXT NOT NULL DEFAULT 'normal',
    status TEXT NOT NULL DEFAULT 'submitted',
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (organization_id) REFERENCES Organizations(id) ON DELETE CASCADE,
    FOREIGN KEY (user_id) REFERENCES Users(id) ON DELETE CASCADE,
    FOREIGN KEY (facility_id) REFERENCES Locations(id) ON DELETE SET NULL
  );

  CREATE INDEX IF NOT EXISTS idx_portal_requests_org_user
    ON Portal_Requests(organization_id, user_id, created_at DESC);

  CREATE TABLE IF NOT EXISTS Portal_Messages (
    id TEXT PRIMARY KEY,
    organization_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    request_id TEXT,
    sender_type TEXT NOT NULL DEFAULT 'resident',
    sender_id TEXT NOT NULL,
    subject TEXT,
    body TEXT NOT NULL,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (organization_id) REFERENCES Organizations(id) ON DELETE CASCADE,
    FOREIGN KEY (user_id) REFERENCES Users(id) ON DELETE CASCADE,
    FOREIGN KEY (request_id) REFERENCES Portal_Requests(id) ON DELETE SET NULL
  );

  CREATE INDEX IF NOT EXISTS idx_portal_messages_org_user
    ON Portal_Messages(organization_id, user_id, created_at DESC);

  CREATE TABLE IF NOT EXISTS Portal_Documents (
    id TEXT PRIMARY KEY,
    organization_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    facility_id TEXT,
    category TEXT NOT NULL,
    contains_phi INTEGER NOT NULL DEFAULT 0,
    file_name TEXT NOT NULL,
    mime_type TEXT NOT NULL,
    file_size_bytes INTEGER NOT NULL,
    storage_bucket TEXT NOT NULL,
    storage_key TEXT UNIQUE NOT NULL,
    upload_status TEXT NOT NULL DEFAULT 'uploaded',
    notes TEXT,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (organization_id) REFERENCES Organizations(id) ON DELETE CASCADE,
    FOREIGN KEY (user_id) REFERENCES Users(id) ON DELETE CASCADE,
    FOREIGN KEY (facility_id) REFERENCES Locations(id) ON DELETE SET NULL
  );

  CREATE INDEX IF NOT EXISTS idx_portal_documents_org_user
    ON Portal_Documents(organization_id, user_id, created_at DESC);
  `);
}

// ============================================================================
// Internal Row Types & Helpers
// ============================================================================

interface RawHrStaffRow {
  id: string;
  organization_id: string;
  email: string;
  firstName: string | null;
  lastName: string | null;
  status: string;
  role_id: string | null;
  role_name: string | null;
  location_id: string | null;
  location_name: string | null;
}

interface RoomDbRow {
  id: string;
  organization_id: string;
  location_id: string;
  room_number: string;
  capacity: number;
  status: string | null;
}

interface RosterOccupantRow {
  roster_id: string;
  client_id: string | null;
  firstName: string | null;
  lastName: string | null;
  check_in_date: string;
}

interface MaintenanceDbRow {
  id: string;
  organization_id: string;
  location_id: string;
  location_name: string | null;
  room_id: string | null;
  room_number: string | null;
  requester_id: string;
  firstName: string | null;
  lastName: string | null;
  description: string;
  status: string;
  priority: string;
  created_at: string;
}

interface RawInventoryRow {
  id: string;
  organization_id: string;
  location_id: string | null;
  location_name?: string | null;
  category: string | null;
  item_name: string;
  quantity: number;
  unit: string | null;
  min_threshold: number | null;
  low_stock_limit: number | null;
  qr_data: string | null;
  brought_by: string | null;
  brand?: string | null;
  sku_upc?: string | null;
  unit_size?: string | null;
  storage_notes?: string | null;
  description?: string | null;
  tags_json?: string | null;
  profile_source?: string | null;
  last_updated: string | null;
  updated_by: string | null;
}

interface RawTransactionRow {
  id: string;
  organization_id: string;
  location_id: string | null;
  location_name?: string | null;
  created_at: string;
  staff_id: string;
  staff_first_name?: string | null;
  staff_last_name?: string | null;
  client_id: string | null;
  client_first_name?: string | null;
  client_last_name?: string | null;
  use_case: string | null;
  type: string;
  items_json: string;
  image_url: string | null;
}

interface SqlitePortalDocumentRow {
  id: string;
  organization_id: string;
  user_id: string;
  facility_id: string | null;
  category: string;
  contains_phi: number;
  file_name: string;
  mime_type: string;
  file_size_bytes: number;
  storage_bucket: string;
  storage_key: string;
  upload_status: string;
  notes: string | null;
  created_at: string;
}

const INCIDENT_SELECT_SQL = `
  SELECT
    i.id,
    i.organization_id,
    i.facility_id,
    i.site_id,
    loc.name AS facility_name,
    i.reported_by,
    i.triggered_by,
    rep.firstName AS reported_first_name,
    rep.lastName AS reported_last_name,
    rep.email AS reported_email,
    i.severity,
    i.location_note,
    i.location_description,
    i.description,
    i.status,
    i.lifecycle_status,
    i.triggered_at,
    i.acknowledged_by,
    ack.firstName AS acknowledged_first_name,
    ack.lastName AS acknowledged_last_name,
    ack.email AS acknowledged_email,
    i.acknowledged_at,
    i.acknowledgment_note,
    i.resolved_by,
    resv.firstName AS resolved_first_name,
    resv.lastName AS resolved_last_name,
    resv.email AS resolved_email,
    i.resolved_at,
    i.resolution_notes,
    i.response_notes,
    i.delivery_status,
    i.delivery_receipts_json,
    i.delivery_warning
  FROM Incidents_SOS i
  LEFT JOIN Locations loc ON loc.id = COALESCE(i.facility_id, i.site_id)
  LEFT JOIN Users rep ON rep.id = COALESCE(i.reported_by, i.triggered_by)
  LEFT JOIN Users ack ON ack.id = i.acknowledged_by
  LEFT JOIN Users resv ON resv.id = i.resolved_by
`;

function formatPersonName(first?: string | null, last?: string | null): string | null {
  const combined = [first?.trim(), last?.trim()].filter(Boolean).join(" ").trim();
  return combined.length > 0 ? combined : null;
}

function resolveThreshold(row: {
  low_stock_limit: number | null;
  min_threshold: number | null;
}): number {
  if (typeof row.low_stock_limit === "number" && Number.isFinite(row.low_stock_limit)) {
    return row.low_stock_limit;
  }
  if (typeof row.min_threshold === "number" && Number.isFinite(row.min_threshold)) {
    return row.min_threshold;
  }
  return 10;
}

function parseTagsJson(raw?: string | null): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((entry): entry is string => typeof entry === "string")
      .map((entry) => entry.trim())
      .filter((entry) => entry.length > 0);
  } catch {
    return [];
  }
}

function normalizeTags(tags?: string[] | null): string[] {
  if (!Array.isArray(tags)) return [];
  const seen = new Set<string>();
  const normalized: string[] = [];
  for (const tag of tags) {
    if (typeof tag !== "string") continue;
    const trimmed = tag.trim();
    if (!trimmed) continue;
    const key = trimmed.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      normalized.push(trimmed.slice(0, 50));
    }
    if (normalized.length >= 15) break;
  }
  return normalized;
}

function normalizeProfileSource(raw?: string | null): InventoryProfileSource {
  if (raw === "ai_camera" || raw === "ai_upload" || raw === "ai_enriched" || raw === "manual") {
    return raw;
  }
  return "manual";
}

function mapInventoryRow(row: RawInventoryRow): InventoryItemRecord {
  const threshold = resolveThreshold(row);
  const quantity = Number(row.quantity ?? 0);
  return {
    id: row.id,
    organization_id: row.organization_id,
    location_id: row.location_id,
    facility_id: row.location_id,
    location_name: row.location_name ?? null,
    category: row.category ?? "Facility",
    item_name: row.item_name,
    quantity,
    unit: row.unit ?? "pcs",
    min_threshold: threshold,
    low_stock_limit: threshold,
    is_low_stock: quantity <= threshold,
    qr_data: row.qr_data ?? null,
    brought_by: row.brought_by ?? null,
    brand: row.brand ?? null,
    sku_upc: row.sku_upc ?? null,
    unit_size: row.unit_size ?? null,
    storage_notes: row.storage_notes ?? null,
    description: row.description ?? null,
    tags: parseTagsJson(row.tags_json),
    profile_source: normalizeProfileSource(row.profile_source),
    last_updated: row.last_updated ?? null,
    updated_by: row.updated_by ?? null,
  };
}

function parseTransactionItems(rawJson: string): InventoryTransactionItemDetail[] {
  try {
    const parsed = JSON.parse(rawJson);
    if (!Array.isArray(parsed)) return [];
    return parsed.map((entry) => {
      const obj = (entry ?? {}) as Record<string, unknown>;
      const qtyChange = Number(obj.quantity_change ?? obj.qty ?? 0);
      return {
        id: String(obj.id ?? ""),
        item_name: typeof obj.item_name === "string" ? obj.item_name : "",
        quantity_change: qtyChange,
        delta: typeof obj.delta === "number" ? obj.delta : qtyChange,
        previous_quantity:
          typeof obj.previous_quantity === "number" ? obj.previous_quantity : 0,
        new_quantity: typeof obj.new_quantity === "number" ? obj.new_quantity : 0,
        unit: typeof obj.unit === "string" ? obj.unit : "",
        location_id: typeof obj.location_id === "string" ? obj.location_id : null,
      };
    });
  } catch {
    return [];
  }
}

function mapTransactionRow(row: RawTransactionRow): InventoryTransactionRecord {
  return {
    id: row.id,
    organization_id: row.organization_id,
    location_id: row.location_id,
    facility_id: row.location_id,
    location_name: row.location_name ?? null,
    created_at: row.created_at,
    staff_id: row.staff_id,
    staff_name: formatPersonName(row.staff_first_name, row.staff_last_name),
    client_id: row.client_id,
    client_name: formatPersonName(row.client_first_name, row.client_last_name),
    use_case: row.use_case,
    type: row.type as InventoryMovementType,
    items_json: row.items_json,
    items: parseTransactionItems(row.items_json),
    image_url: row.image_url,
  };
}

function hydrateMaintenanceItem(row: MaintenanceDbRow): MaintenanceRequestItem {
  return {
    id: row.id,
    organization_id: row.organization_id,
    location_id: row.location_id,
    location_name: row.location_name ?? null,
    room_id: row.room_id ?? null,
    room_number: row.room_number ?? null,
    requester_id: row.requester_id,
    firstName: row.firstName ?? null,
    lastName: row.lastName ?? null,
    description: row.description,
    issue_description: row.description,
    status: (row.status || "Open") as MaintenanceStatus,
    priority: (row.priority || "Medium") as MaintenancePriority,
    created_at: row.created_at,
  };
}

function mapPortalDoc(row: SqlitePortalDocumentRow): PortalDocumentRow {
  return {
    ...row,
    contains_phi: Boolean(row.contains_phi),
  };
}

// ============================================================================
// SQLite OperationalStore Implementation
// ============================================================================

export function createSqliteOperationalStore(db: Database.Database): OperationalStore {
  ensureSqliteOperationalSchema(db);

  function assertInventoryFacilityAuthorized(
    authContext: AuthenticatedContext,
    facilityId: string
  ): void {
    const check = verifyFacilityAccess(db, authContext, facilityId);
    if (!check.ok) {
      throw new InventoryServiceError(
        check.status ?? 403,
        check.code ?? "FORBIDDEN_FACILITY",
        check.error ?? "Access denied for the requested facility."
      );
    }
  }

  function getRoomOccupants(roomId: string, organizationId: string): RoomOccupant[] {
    const rows = db
      .prepare(
        `
        SELECT
          cr.id as roster_id,
          cr.client_id,
          c.firstName,
          c.lastName,
          cr.check_in_date
        FROM Client_Roster cr
        LEFT JOIN Clients c ON cr.client_id = c.id AND c.organization_id = ?
        WHERE cr.room_id = ? AND cr.organization_id = ? AND cr.check_out_date IS NULL
        ORDER BY cr.check_in_date ASC, cr.rowid ASC
      `
      )
      .all(organizationId, roomId, organizationId) as RosterOccupantRow[];

    return rows.map((row) => ({
      roster_id: row.roster_id,
      client_id: row.client_id ?? null,
      client_name: formatPersonName(row.firstName, row.lastName),
      check_in_date: row.check_in_date,
    }));
  }

  function hydrateRoom(row: RoomDbRow): FacilityRoom {
    const capacity = Math.max(1, Number(row.capacity) || 1);
    const occupants = getRoomOccupants(row.id, row.organization_id);
    const occupiedBeds = occupants.length;
    const status = computeRoomStatus(row.status, occupiedBeds, capacity);
    const availableBeds =
      status === "maintenance" ? 0 : Math.max(0, capacity - occupiedBeds);

    return {
      id: row.id,
      organization_id: row.organization_id,
      location_id: row.location_id,
      room_number: row.room_number,
      capacity,
      occupied_beds: occupiedBeds,
      current_occupancy: occupiedBeds,
      available_beds: availableBeds,
      status,
      occupants,
    };
  }

  function syncRoomStatusInDb(roomId: string, organizationId: string): void {
    const room = db
      .prepare(
        "SELECT id, organization_id, location_id, room_number, capacity, status FROM Rooms WHERE id = ? AND organization_id = ?"
      )
      .get(roomId, organizationId) as RoomDbRow | undefined;
    if (!room) return;

    const countRow = db
      .prepare(
        "SELECT COUNT(*) as occupied FROM Client_Roster WHERE room_id = ? AND organization_id = ? AND check_out_date IS NULL"
      )
      .get(roomId, organizationId) as { occupied: number };

    const nextStatus = computeRoomStatus(
      room.status,
      countRow.occupied,
      Math.max(1, Number(room.capacity) || 1)
    );
    db.prepare("UPDATE Rooms SET status = ? WHERE id = ? AND organization_id = ?").run(
      nextStatus,
      roomId,
      organizationId
    );
  }

  function fetchMaintenanceById(
    id: string,
    organizationId: string
  ): MaintenanceRequestItem | null {
    const row = db
      .prepare(
        `
        SELECT
          mr.id,
          mr.organization_id,
          mr.location_id,
          l.name as location_name,
          mr.room_id,
          r.room_number,
          mr.requester_id,
          u.firstName,
          u.lastName,
          mr.description,
          mr.status,
          mr.priority,
          mr.created_at
        FROM Maintenance_Requests mr
        LEFT JOIN Locations l ON mr.location_id = l.id
        LEFT JOIN Rooms r ON mr.room_id = r.id
        LEFT JOIN Users u ON mr.requester_id = u.id
        WHERE mr.id = ? AND mr.organization_id = ?
      `
      )
      .get(id, organizationId) as MaintenanceDbRow | undefined;

    return row ? hydrateMaintenanceItem(row) : null;
  }

  function getInventoryItemSync(
    authContext: AuthenticatedContext,
    itemId: string
  ): InventoryItemRecord {
    const row = db
      .prepare(
        `
        SELECT i.*, l.name as location_name
        FROM Inventory i
        LEFT JOIN Locations l ON i.location_id = l.id
        WHERE i.id = ?
      `
      )
      .get(itemId) as RawInventoryRow | undefined;

    if (!row) {
      throw new InventoryServiceError(404, "NOT_FOUND", "Inventory item not found");
    }
    if (row.organization_id !== authContext.organizationId) {
      throw new InventoryServiceError(
        403,
        "FORBIDDEN_TENANT",
        "Access denied: inventory item belongs to a different organization."
      );
    }
    if (row.location_id) {
      assertInventoryFacilityAuthorized(authContext, row.location_id);
    }
    return mapInventoryRow(row);
  }

  function getSosRowSync(id: string): StoredSosIncidentRow | undefined {
    return db
      .prepare(`${INCIDENT_SELECT_SQL} WHERE i.id = ?`)
      .get(id) as StoredSosIncidentRow | undefined;
  }

  return {
    backend: "sqlite",
    sqliteDb: db,

    async verifyFacilityAccess(
      authContext: AuthenticatedContext,
      facilityId: string | null | undefined
    ): Promise<FacilityAccessCheckResult> {
      return verifyFacilityAccess(db, authContext, facilityId);
    },

    async getOrganizationSettingsJson(organizationId: string): Promise<string | null> {
      const row = db
        .prepare("SELECT settings_json FROM Organizations WHERE id = ?")
        .get(organizationId) as { settings_json?: string | null } | undefined;
      return row?.settings_json ?? null;
    },

    async getOrganizationUserById(organizationId: string, userId: string) {
      const row = db
        .prepare("SELECT id, organization_id, firstName, lastName, email FROM Users WHERE id = ?")
        .get(userId) as OrgUserSummary | undefined;

      if (!row) {
        return { exists: false, inOrganization: false, user: null };
      }
      if (row.organization_id !== organizationId) {
        return { exists: true, inOrganization: false, user: null };
      }
      return { exists: true, inOrganization: true, user: row };
    },

    async getFacilityName(organizationId: string, facilityId: string): Promise<string | null> {
      const row = db
        .prepare("SELECT name FROM Locations WHERE id = ? AND organization_id = ?")
        .get(facilityId, organizationId) as { name?: string } | undefined;
      return row?.name ?? null;
    },

    // ========================================================================
    // Operations & HR
    // ========================================================================

    async commitActionPlan(input: CommitActionPlanInput): Promise<CommitActionPlanResult> {
      const runTx = db.transaction(() => {
        const logId = crypto.randomUUID();
        db.prepare(
          `
          INSERT INTO Logs (
            id, organization_id, user_id, site_id, raw_content, ai_summary, tags, needs_sync
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        `
        ).run(
          logId,
          input.organizationId,
          input.userId,
          input.siteId,
          input.rawContent,
          input.summary,
          JSON.stringify(input.tags ?? []),
          0
        );

        const taskIds: string[] = [];
        const insertTask = db.prepare(
          `
          INSERT INTO Tasks_WorkOrders (
            id, organization_id, created_by, assigned_to, assigned_to_role, site_id, category, priority, title, description, status, linked_log_id
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `
        );

        for (const task of input.tasks ?? []) {
          insertTask.run(
            task.id,
            input.organizationId,
            input.userId,
            task.assigned_to ?? null,
            task.assigned_to_role || "Facilities",
            input.siteId,
            task.category ?? null,
            task.priority,
            task.title ?? null,
            task.description,
            "Open",
            logId
          );
          taskIds.push(task.id);
        }

        const logRow = db
          .prepare("SELECT * FROM Logs WHERE id = ? AND organization_id = ?")
          .get(logId, input.organizationId) as ActivityLogItem;

        const taskRows =
          taskIds.length > 0
            ? (db
                .prepare(
                  "SELECT * FROM Tasks_WorkOrders WHERE linked_log_id = ? AND organization_id = ? ORDER BY rowid ASC"
                )
                .all(logId, input.organizationId) as WorkOrderTaskItem[])
            : [];

        return { logId, log: logRow, tasks: taskRows, taskIds };
      });
      return runTx();
    },

    async listHrStaff(
      organizationId: string,
      options: ListHrStaffOptions
    ): Promise<HrStaffMember[]> {
      const rows = db
        .prepare(
          `
          SELECT
            u.id,
            u.organization_id,
            u.email,
            u.firstName,
            u.lastName,
            u.status,
            ua.role_id,
            r.name as role_name,
            ua.location_id,
            l.name as location_name
          FROM Users u
          LEFT JOIN User_Access ua
            ON u.id = ua.user_id AND ua.organization_id = ?
          LEFT JOIN Roles r
            ON ua.role_id = r.id
          LEFT JOIN Locations l
            ON ua.location_id = l.id AND l.organization_id = ?
          WHERE u.organization_id = ?
          ORDER BY COALESCE(u.lastName, u.email) ASC, COALESCE(u.firstName, '') ASC
        `
        )
        .all(organizationId, organizationId, organizationId) as RawHrStaffRow[];

      const staffMap = new Map<string, HrStaffMember>();
      for (const row of rows) {
        let member = staffMap.get(row.id);
        if (!member) {
          member = {
            id: row.id,
            organization_id: row.organization_id,
            email: row.email,
            firstName: row.firstName ?? null,
            lastName: row.lastName ?? null,
            status: row.status || "Pending",
            role_id: null,
            role_name: null,
            location_id: null,
            location_name: null,
            assignments: [],
          };
          staffMap.set(row.id, member);
        }

        if (row.role_id && row.location_id) {
          const exists = member.assignments.some(
            (a) => a.role_id === row.role_id && a.location_id === row.location_id
          );
          if (!exists) {
            const assignment: HrStaffAssignment = {
              role_id: row.role_id,
              role_name: row.role_name ?? row.role_id,
              location_id: row.location_id,
              location_name: row.location_name ?? row.location_id,
            };
            member.assignments.push(assignment);
          }
        }
      }

      let staffList = Array.from(staffMap.values()).map((member) => {
        const primary = member.assignments[0] ?? null;
        return {
          ...member,
          role_id: primary?.role_id ?? null,
          role_name: primary?.role_name ?? null,
          location_id: primary?.location_id ?? null,
          location_name: primary?.location_name ?? null,
        };
      });

      if (!options.isOrgWide) {
        const allowedFacilities = new Set(options.facilityIds ?? []);
        staffList = staffList.filter(
          (u) =>
            u.assignments.length === 0 ||
            u.assignments.some((a) => allowedFacilities.has(a.location_id))
        );
      }

      if (options.locationId) {
        staffList = staffList.filter((u) =>
          u.assignments.some((a) => a.location_id === options.locationId)
        );
      }

      if (options.status) {
        staffList = staffList.filter((u) => u.status === options.status);
      }

      if (options.search && options.search.trim().length > 0) {
        const needle = options.search.trim().toLowerCase();
        staffList = staffList.filter((u) => {
          const haystack = [
            u.firstName,
            u.lastName,
            u.email,
            u.role_name,
            u.location_name,
            ...u.assignments.map((a) => `${a.role_name} ${a.location_name}`),
          ]
            .filter(Boolean)
            .join(" ")
            .toLowerCase();
          return haystack.includes(needle);
        });
      }

      return staffList;
    },

    async listActivityLogs(
      organizationId: string,
      options: ListLogsOptions
    ): Promise<ActivityLogItem[]> {
      const conditions: string[] = ["organization_id = ?"];
      const params: unknown[] = [organizationId];

      if (options.siteId) {
        conditions.push("site_id = ?");
        params.push(options.siteId);
      } else if (!options.isOrgWide) {
        if (options.facilityIds.length === 0) return [];
        const placeholders = options.facilityIds.map(() => "?").join(", ");
        conditions.push(`site_id IN (${placeholders})`);
        params.push(...options.facilityIds);
      }

      params.push(options.limit);
      return db
        .prepare(
          `SELECT * FROM Logs WHERE ${conditions.join(" AND ")} ORDER BY created_at DESC, rowid DESC LIMIT ?`
        )
        .all(...params) as ActivityLogItem[];
    },

    async listTasks(
      organizationId: string,
      options: ListTasksOptions
    ): Promise<WorkOrderTaskItem[]> {
      const conditions: string[] = ["organization_id = ?"];
      const params: unknown[] = [organizationId];

      if (options.siteId) {
        conditions.push("site_id = ?");
        params.push(options.siteId);
      } else if (!options.isOrgWide) {
        if (options.facilityIds.length === 0) return [];
        const placeholders = options.facilityIds.map(() => "?").join(", ");
        conditions.push(`site_id IN (${placeholders})`);
        params.push(...options.facilityIds);
      }
      if (options.status) {
        conditions.push("status = ?");
        params.push(options.status);
      }
      if (options.assignedToRole) {
        conditions.push("assigned_to_role = ?");
        params.push(options.assignedToRole);
      }

      params.push(options.limit);
      return db
        .prepare(
          `SELECT * FROM Tasks_WorkOrders WHERE ${conditions.join(" AND ")} ORDER BY created_at DESC, rowid DESC LIMIT ?`
        )
        .all(...params) as WorkOrderTaskItem[];
    },

    // ========================================================================
    // Facilities / Occupancy / Maintenance
    // ========================================================================

    async listFacilityRooms(organizationId: string, facilityId: string): Promise<FacilityRoom[]> {
      const roomRows = db
        .prepare(
          `
          SELECT id, organization_id, location_id, room_number, capacity, status
          FROM Rooms
          WHERE location_id = ? AND organization_id = ?
          ORDER BY room_number ASC
        `
        )
        .all(facilityId, organizationId) as RoomDbRow[];

      return roomRows.map((row) => hydrateRoom(row));
    },

    async createRoom(input: CreateRoomInput): Promise<FacilityRoom> {
      db.prepare(
        "INSERT INTO Rooms (id, organization_id, location_id, room_number, capacity, status) VALUES (?, ?, ?, ?, ?, ?)"
      ).run(
        input.id,
        input.organizationId,
        input.locationId,
        input.roomNumber,
        input.capacity,
        input.status
      );

      const createdRow = db
        .prepare(
          "SELECT id, organization_id, location_id, room_number, capacity, status FROM Rooms WHERE id = ?"
        )
        .get(input.id) as RoomDbRow;
      return hydrateRoom(createdRow);
    },

    async checkInRoom(input: CheckInRoomInput): Promise<CheckInRoomResult> {
      const runTx = db.transaction(() => {
        const roomRow = db
          .prepare(
            "SELECT id, organization_id, location_id, room_number, capacity, status FROM Rooms WHERE id = ?"
          )
          .get(input.roomId) as RoomDbRow | undefined;

        if (!roomRow) {
          throw new OperationalStoreError(404, "NOT_FOUND", "Room not found");
        }
        if (roomRow.organization_id !== input.organizationId) {
          throw new OperationalStoreError(
            403,
            "FORBIDDEN_TENANT",
            "Access denied: room belongs to a different organization."
          );
        }

        const facilityCheck = verifyFacilityAccess(db, input.authContext, roomRow.location_id);
        if (!facilityCheck.ok) {
          throw new OperationalStoreError(
            facilityCheck.status ?? 403,
            facilityCheck.code ?? "FORBIDDEN_FACILITY",
            facilityCheck.error ?? "Access denied for the requested facility."
          );
        }

        if (
          typeof roomRow.status === "string" &&
          roomRow.status.trim().toLowerCase() === "maintenance"
        ) {
          throw new OperationalStoreError(
            409,
            "ROOM_IN_MAINTENANCE",
            "Room is currently under maintenance and cannot accept check-ins."
          );
        }

        const normalizedClientId =
          typeof input.clientId === "string" && input.clientId.trim().length > 0
            ? input.clientId.trim()
            : null;

        let previousRoomId: string | null = null;
        if (normalizedClientId) {
          const clientRow = db
            .prepare("SELECT id, organization_id FROM Clients WHERE id = ?")
            .get(normalizedClientId) as
            | { id: string; organization_id: string }
            | undefined;
          if (!clientRow) {
            throw new OperationalStoreError(404, "CLIENT_NOT_FOUND", "Client not found");
          }
          if (clientRow.organization_id !== input.organizationId) {
            throw new OperationalStoreError(
              403,
              "FORBIDDEN_TENANT",
              "Access denied: client belongs to a different organization."
            );
          }

          const existingActive = db
            .prepare(
              "SELECT id, room_id FROM Client_Roster WHERE client_id = ? AND organization_id = ? AND check_out_date IS NULL"
            )
            .get(normalizedClientId, input.organizationId) as
            | { id: string; room_id: string | null }
            | undefined;

          if (existingActive) {
            if (existingActive.room_id === roomRow.id) {
              throw new OperationalStoreError(
                409,
                "CLIENT_ALREADY_CHECKED_IN",
                "Client is already checked into this room."
              );
            }
            previousRoomId = existingActive.room_id;
          }
        }

        const requestedBeds = normalizedClientId ? 1 : input.beds;
        const capacity = Math.max(1, Number(roomRow.capacity) || 1);
        const occupiedRow = db
          .prepare(
            "SELECT COUNT(*) as occupied FROM Client_Roster WHERE room_id = ? AND organization_id = ? AND check_out_date IS NULL"
          )
          .get(roomRow.id, input.organizationId) as { occupied: number };
        const currentOccupied = occupiedRow.occupied;

        if (currentOccupied + requestedBeds > capacity) {
          throw new OperationalStoreError(
            409,
            "ROOM_AT_CAPACITY",
            `Room ${roomRow.room_number} cannot accept ${requestedBeds} additional bed(s): ${currentOccupied}/${capacity} beds occupied.`,
            {
              capacity,
              occupied_beds: currentOccupied,
              available_beds: Math.max(0, capacity - currentOccupied),
            }
          );
        }

        if (normalizedClientId && previousRoomId) {
          db.prepare(
            "UPDATE Client_Roster SET check_out_date = CURRENT_TIMESTAMP WHERE client_id = ? AND organization_id = ? AND check_out_date IS NULL"
          ).run(normalizedClientId, input.organizationId);
          syncRoomStatusInDb(previousRoomId, input.organizationId);
        }

        const rosterIds: string[] = [];
        const insertStmt = db.prepare(
          "INSERT INTO Client_Roster (id, organization_id, client_id, location_id, room_id) VALUES (?, ?, ?, ?, ?)"
        );
        for (let i = 0; i < requestedBeds; i++) {
          const rosterId = crypto.randomUUID();
          insertStmt.run(
            rosterId,
            input.organizationId,
            normalizedClientId,
            roomRow.location_id,
            roomRow.id
          );
          rosterIds.push(rosterId);
        }

        const newOccupied = currentOccupied + requestedBeds;
        const nextStatus = computeRoomStatus(roomRow.status, newOccupied, capacity);
        db.prepare("UPDATE Rooms SET status = ? WHERE id = ? AND organization_id = ?").run(
          nextStatus,
          roomRow.id,
          input.organizationId
        );

        const updatedRow = db
          .prepare(
            "SELECT id, organization_id, location_id, room_number, capacity, status FROM Rooms WHERE id = ?"
          )
          .get(roomRow.id) as RoomDbRow;

        return {
          rosterIds,
          room: hydrateRoom(updatedRow),
          previousRoomId,
          requestedBeds,
          normalizedClientId,
        };
      });

      return runTx();
    },

    async checkOutRoom(input: CheckOutRoomInput): Promise<CheckOutRoomResult> {
      const runTx = db.transaction(() => {
        const roomRow = db
          .prepare(
            "SELECT id, organization_id, location_id, room_number, capacity, status FROM Rooms WHERE id = ?"
          )
          .get(input.roomId) as RoomDbRow | undefined;

        if (!roomRow) {
          throw new OperationalStoreError(404, "NOT_FOUND", "Room not found");
        }
        if (roomRow.organization_id !== input.organizationId) {
          throw new OperationalStoreError(
            403,
            "FORBIDDEN_TENANT",
            "Access denied: room belongs to a different organization."
          );
        }

        const facilityCheck = verifyFacilityAccess(db, input.authContext, roomRow.location_id);
        if (!facilityCheck.ok) {
          throw new OperationalStoreError(
            facilityCheck.status ?? 403,
            facilityCheck.code ?? "FORBIDDEN_FACILITY",
            facilityCheck.error ?? "Access denied for the requested facility."
          );
        }

        const activeRows = db
          .prepare(
            `
            SELECT id, client_id
            FROM Client_Roster
            WHERE room_id = ? AND organization_id = ? AND check_out_date IS NULL
            ORDER BY check_in_date ASC, rowid ASC
          `
          )
          .all(roomRow.id, input.organizationId) as Array<{
          id: string;
          client_id: string | null;
        }>;

        if (activeRows.length === 0) {
          throw new OperationalStoreError(
            409,
            "ROOM_EMPTY",
            `Room ${roomRow.room_number} has no occupied beds to check out.`,
            { occupied_beds: 0 }
          );
        }

        const normalizedRosterId =
          typeof input.rosterId === "string" && input.rosterId.trim().length > 0
            ? input.rosterId.trim()
            : null;
        const normalizedClientId =
          typeof input.clientId === "string" && input.clientId.trim().length > 0
            ? input.clientId.trim()
            : null;

        let targetIds: string[];
        if (normalizedRosterId) {
          const match = activeRows.find((r) => r.id === normalizedRosterId);
          if (!match) {
            throw new OperationalStoreError(
              404,
              "ROSTER_ENTRY_NOT_FOUND",
              "Active occupancy record not found in this room."
            );
          }
          targetIds = [match.id];
        } else if (normalizedClientId) {
          const matches = activeRows.filter((r) => r.client_id === normalizedClientId);
          if (matches.length === 0) {
            throw new OperationalStoreError(
              404,
              "CLIENT_NOT_IN_ROOM",
              "Specified client is not currently checked into this room."
            );
          }
          targetIds = matches.map((m) => m.id);
        } else {
          const requestedBeds = input.beds ?? 1;
          if (requestedBeds > activeRows.length) {
            throw new OperationalStoreError(
              409,
              "INSUFFICIENT_OCCUPANCY",
              `Cannot check out ${requestedBeds} bed(s); only ${activeRows.length} bed(s) currently occupied.`,
              { occupied_beds: activeRows.length }
            );
          }
          targetIds = activeRows.slice(0, requestedBeds).map((r) => r.id);
        }

        const checkoutStmt = db.prepare(
          "UPDATE Client_Roster SET check_out_date = CURRENT_TIMESTAMP WHERE id = ? AND organization_id = ? AND check_out_date IS NULL"
        );
        let checkedOutCount = 0;
        for (const targetId of targetIds) {
          const info = checkoutStmt.run(targetId, input.organizationId);
          checkedOutCount += info.changes;
        }

        const remainingRow = db
          .prepare(
            "SELECT COUNT(*) as occupied FROM Client_Roster WHERE room_id = ? AND organization_id = ? AND check_out_date IS NULL"
          )
          .get(roomRow.id, input.organizationId) as { occupied: number };

        const newOccupied = Math.max(0, remainingRow.occupied);
        const capacity = Math.max(1, Number(roomRow.capacity) || 1);
        const nextStatus = computeRoomStatus(roomRow.status, newOccupied, capacity);

        db.prepare("UPDATE Rooms SET status = ? WHERE id = ? AND organization_id = ?").run(
          nextStatus,
          roomRow.id,
          input.organizationId
        );

        const updatedRow = db
          .prepare(
            "SELECT id, organization_id, location_id, room_number, capacity, status FROM Rooms WHERE id = ?"
          )
          .get(roomRow.id) as RoomDbRow;

        return {
          checkedOutCount,
          checkedOutRosterIds: targetIds,
          room: hydrateRoom(updatedRow),
        };
      });

      return runTx();
    },

    async updateRoomStatus(input: UpdateRoomStatusInput): Promise<FacilityRoom> {
      const runTx = db.transaction(() => {
        const roomRow = db
          .prepare(
            "SELECT id, organization_id, location_id, room_number, capacity, status FROM Rooms WHERE id = ?"
          )
          .get(input.roomId) as RoomDbRow | undefined;

        if (!roomRow) {
          throw new OperationalStoreError(404, "NOT_FOUND", "Room not found");
        }
        if (roomRow.organization_id !== input.organizationId) {
          throw new OperationalStoreError(
            403,
            "FORBIDDEN_TENANT",
            "Access denied: room belongs to a different organization."
          );
        }

        const facilityCheck = verifyFacilityAccess(db, input.authContext, roomRow.location_id);
        if (!facilityCheck.ok) {
          throw new OperationalStoreError(
            facilityCheck.status ?? 403,
            facilityCheck.code ?? "FORBIDDEN_FACILITY",
            facilityCheck.error ?? "Access denied for the requested facility."
          );
        }

        const occupiedRow = db
          .prepare(
            "SELECT COUNT(*) as occupied FROM Client_Roster WHERE room_id = ? AND organization_id = ? AND check_out_date IS NULL"
          )
          .get(roomRow.id, input.organizationId) as { occupied: number };

        if (input.status === "maintenance" && occupiedRow.occupied > 0) {
          throw new OperationalStoreError(
            409,
            "ROOM_OCCUPIED",
            "Cannot place an occupied room into maintenance; check out occupants first."
          );
        }

        const nextStatus = computeRoomStatus(
          input.status,
          occupiedRow.occupied,
          Math.max(1, Number(roomRow.capacity) || 1)
        );
        db.prepare("UPDATE Rooms SET status = ? WHERE id = ? AND organization_id = ?").run(
          nextStatus,
          roomRow.id,
          input.organizationId
        );

        const refreshed = db
          .prepare(
            "SELECT id, organization_id, location_id, room_number, capacity, status FROM Rooms WHERE id = ?"
          )
          .get(roomRow.id) as RoomDbRow;
        return hydrateRoom(refreshed);
      });

      return runTx();
    },

    async listMaintenanceRequests(
      organizationId: string,
      options: ListMaintenanceOptions
    ): Promise<MaintenanceRequestItem[]> {
      const conditions: string[] = ["mr.organization_id = ?"];
      const params: unknown[] = [organizationId];

      if (options.locationId) {
        conditions.push("mr.location_id = ?");
        params.push(options.locationId);
      } else if (!options.isOrgWide) {
        if (options.facilityIds.length === 0) return [];
        const placeholders = options.facilityIds.map(() => "?").join(", ");
        conditions.push(`mr.location_id IN (${placeholders})`);
        params.push(...options.facilityIds);
      }

      if (options.status) {
        conditions.push("mr.status = ?");
        params.push(options.status);
      }
      if (options.priority) {
        conditions.push("mr.priority = ?");
        params.push(options.priority);
      }

      const rows = db
        .prepare(
          `
          SELECT
            mr.id,
            mr.organization_id,
            mr.location_id,
            l.name as location_name,
            mr.room_id,
            r.room_number,
            mr.requester_id,
            u.firstName,
            u.lastName,
            mr.description,
            mr.status,
            mr.priority,
            mr.created_at
          FROM Maintenance_Requests mr
          LEFT JOIN Locations l ON mr.location_id = l.id
          LEFT JOIN Rooms r ON mr.room_id = r.id
          LEFT JOIN Users u ON mr.requester_id = u.id
          WHERE ${conditions.join(" AND ")}
          ORDER BY mr.created_at DESC, mr.rowid DESC
        `
        )
        .all(...params) as MaintenanceDbRow[];

      return rows.map(hydrateMaintenanceItem);
    },

    async createMaintenanceRequest(
      input: CreateMaintenanceInput
    ): Promise<MaintenanceRequestItem> {
      const normalizedRoomId =
        typeof input.roomId === "string" && input.roomId.trim().length > 0
          ? input.roomId.trim()
          : null;

      if (normalizedRoomId) {
        const roomRow = db
          .prepare("SELECT id, organization_id, location_id FROM Rooms WHERE id = ?")
          .get(normalizedRoomId) as
          | { id: string; organization_id: string; location_id: string }
          | undefined;

        if (!roomRow) {
          throw new OperationalStoreError(404, "ROOM_NOT_FOUND", "Referenced room was not found.");
        }
        if (roomRow.organization_id !== input.organizationId) {
          throw new OperationalStoreError(
            403,
            "FORBIDDEN_TENANT",
            "Access denied: room belongs to a different organization."
          );
        }
        if (roomRow.location_id !== input.locationId) {
          throw new OperationalStoreError(
            400,
            "VALIDATION_ERROR",
            "Referenced room does not belong to the specified facility."
          );
        }
      }

      db.prepare(
        `
        INSERT INTO Maintenance_Requests (
          id, organization_id, location_id, room_id, requester_id, description, status, priority
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `
      ).run(
        input.id,
        input.organizationId,
        input.locationId,
        normalizedRoomId,
        input.requesterId,
        input.description,
        input.status,
        input.priority
      );

      const created = fetchMaintenanceById(input.id, input.organizationId);
      if (!created) {
        throw new OperationalStoreError(
          500,
          "MAINTENANCE_CREATE_ERROR",
          "Failed to load created maintenance request"
        );
      }
      return created;
    },

    async updateMaintenanceRequest(
      input: UpdateMaintenanceInput
    ): Promise<UpdateMaintenanceResult> {
      const existing = db
        .prepare(
          "SELECT id, organization_id, location_id, room_id, description, priority, status FROM Maintenance_Requests WHERE id = ?"
        )
        .get(input.requestId) as
        | {
            id: string;
            organization_id: string;
            location_id: string;
            room_id: string | null;
            description: string;
            priority: string;
            status: string;
          }
        | undefined;

      if (!existing) {
        throw new OperationalStoreError(404, "NOT_FOUND", "Maintenance request not found.");
      }
      if (existing.organization_id !== input.organizationId) {
        throw new OperationalStoreError(
          403,
          "FORBIDDEN_TENANT",
          "Access denied: maintenance request belongs to a different organization."
        );
      }

      const facilityCheck = verifyFacilityAccess(db, input.authContext, existing.location_id);
      if (!facilityCheck.ok) {
        throw new OperationalStoreError(
          facilityCheck.status ?? 403,
          facilityCheck.code ?? "FORBIDDEN_FACILITY",
          facilityCheck.error ?? "Access denied for the requested facility."
        );
      }

      let nextRoomId = existing.room_id;
      if (input.hasRoomIdField) {
        const normalizedRoomId =
          typeof input.roomId === "string" && input.roomId.trim().length > 0
            ? input.roomId.trim()
            : null;
        if (normalizedRoomId) {
          const roomRow = db
            .prepare("SELECT id, organization_id, location_id FROM Rooms WHERE id = ?")
            .get(normalizedRoomId) as
            | { id: string; organization_id: string; location_id: string }
            | undefined;
          if (!roomRow) {
            throw new OperationalStoreError(
              404,
              "ROOM_NOT_FOUND",
              "Referenced room was not found."
            );
          }
          if (roomRow.organization_id !== input.organizationId) {
            throw new OperationalStoreError(
              403,
              "FORBIDDEN_TENANT",
              "Access denied: room belongs to a different organization."
            );
          }
          if (roomRow.location_id !== existing.location_id) {
            throw new OperationalStoreError(
              400,
              "VALIDATION_ERROR",
              "Referenced room does not belong to this facility."
            );
          }
        }
        nextRoomId = normalizedRoomId;
      }

      const nextDescription = input.description ?? existing.description;
      const nextPriority = input.priority ?? existing.priority;
      const nextStatus = input.status ?? existing.status;

      db.prepare(
        `
        UPDATE Maintenance_Requests
        SET description = ?, priority = ?, status = ?, room_id = ?
        WHERE id = ? AND organization_id = ?
      `
      ).run(
        nextDescription,
        nextPriority,
        nextStatus,
        nextRoomId,
        input.requestId,
        input.organizationId
      );

      const updated = fetchMaintenanceById(input.requestId, input.organizationId);
      if (!updated) {
        throw new OperationalStoreError(
          500,
          "MAINTENANCE_UPDATE_ERROR",
          "Failed to reload updated maintenance request"
        );
      }

      return { previousStatus: existing.status, request: updated };
    },

    async getOccupancySummary(
      organizationId: string,
      siteId: string
    ): Promise<OccupancySummary> {
      const roomRows = db
        .prepare(
          `
          SELECT
            r.id,
            r.organization_id,
            r.location_id,
            r.room_number,
            r.capacity,
            r.status,
            COUNT(cr.id) as occupied_beds
          FROM Rooms r
          LEFT JOIN Client_Roster cr
            ON r.id = cr.room_id
            AND cr.check_out_date IS NULL
            AND cr.organization_id = ?
          WHERE r.location_id = ? AND r.organization_id = ?
          GROUP BY r.id
        `
        )
        .all(organizationId, siteId, organizationId) as Array<
        RoomDbRow & { occupied_beds: number }
      >;

      let totalBeds = 0;
      let occupiedBeds = 0;
      let availableBeds = 0;
      let availableRooms = 0;
      let partiallyOccupiedRooms = 0;
      let fullRooms = 0;
      let maintenanceRooms = 0;

      for (const row of roomRows) {
        const capacity = Math.max(1, Number(row.capacity) || 1);
        const occupied = Math.max(0, Number(row.occupied_beds) || 0);
        const status = computeRoomStatus(row.status, occupied, capacity);

        if (status === "maintenance") {
          maintenanceRooms += 1;
          continue;
        }

        totalBeds += capacity;
        occupiedBeds += occupied;
        availableBeds += Math.max(0, capacity - occupied);

        if (status === "available") {
          availableRooms += 1;
        } else if (status === "partially_occupied") {
          partiallyOccupiedRooms += 1;
        } else if (status === "full") {
          fullRooms += 1;
        }
      }

      return {
        site_id: siteId,
        total: totalBeds,
        occupied: occupiedBeds,
        available: availableBeds,
        total_beds: totalBeds,
        occupied_beds: occupiedBeds,
        available_beds: availableBeds,
        total_rooms: roomRows.length,
        available_rooms: availableRooms,
        partially_occupied_rooms: partiallyOccupiedRooms,
        full_rooms: fullRooms,
        maintenance_rooms: maintenanceRooms,
      };
    },

    // ========================================================================
    // Incidents / SOS
    // ========================================================================

    async createSosAlert(input: CreateSosAlertInput): Promise<void> {
      db.prepare(
        `INSERT INTO Incidents_SOS (
          id, organization_id, facility_id, site_id,
          reported_by, triggered_by, severity,
          location_note, location_description, description,
          status, lifecycle_status, triggered_at,
          delivery_status, delivery_receipts_json, delivery_warning
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(
        input.id,
        input.organizationId,
        input.facilityId,
        input.facilityId,
        input.triggeredBy,
        input.triggeredBy,
        input.severity,
        input.locationNote,
        input.locationNote,
        input.description,
        "ACTIVE",
        "ACTIVE",
        input.triggeredAt,
        "unconfigured",
        "[]",
        null
      );
    },

    async updateSosDeliveryResult(
      input: UpdateSosDeliveryInput
    ): Promise<StoredSosIncidentRow | null> {
      db.prepare(
        `UPDATE Incidents_SOS
         SET delivery_status = ?, delivery_receipts_json = ?, delivery_warning = ?
         WHERE id = ? AND organization_id = ?`
      ).run(
        input.deliveryStatus,
        input.deliveryReceiptsJson,
        input.deliveryWarning,
        input.alertId,
        input.organizationId
      );

      return getSosRowSync(input.alertId) ?? null;
    },

    async listSosAlerts(
      organizationId: string,
      options: ListSosAlertsOptions
    ): Promise<StoredSosIncidentRow[]> {
      const conditions: string[] = ["i.organization_id = ?"];
      const params: unknown[] = [organizationId];

      if (options.facilityId) {
        conditions.push("COALESCE(i.facility_id, i.site_id) = ?");
        params.push(options.facilityId);
      } else if (!options.isOrgWide) {
        if (options.facilityIds.length === 0) return [];
        const placeholders = options.facilityIds.map(() => "?").join(", ");
        conditions.push(`COALESCE(i.facility_id, i.site_id) IN (${placeholders})`);
        params.push(...options.facilityIds);
      }

      if (options.status) {
        conditions.push("UPPER(COALESCE(i.lifecycle_status, i.status)) = ?");
        params.push(options.status);
      }
      if (options.severity) {
        conditions.push("LOWER(i.severity) = ?");
        params.push(options.severity);
      }

      params.push(options.limit);
      return db
        .prepare(
          `${INCIDENT_SELECT_SQL} WHERE ${conditions.join(" AND ")} ORDER BY i.triggered_at DESC, i.rowid DESC LIMIT ?`
        )
        .all(...params) as StoredSosIncidentRow[];
    },

    async getSosAlertById(organizationId: string, alertId: string) {
      const row = getSosRowSync(alertId);
      if (!row) {
        return { exists: false, inOrganization: false, incident: null };
      }
      if (row.organization_id !== organizationId) {
        return { exists: true, inOrganization: false, incident: null };
      }
      return { exists: true, inOrganization: true, incident: row };
    },

    async acknowledgeSosAlert(input: AcknowledgeSosInput) {
      const result = db
        .prepare(
          `UPDATE Incidents_SOS
           SET status = 'ACKNOWLEDGED',
               lifecycle_status = 'ACKNOWLEDGED',
               acknowledged_by = ?,
               acknowledged_at = ?,
               acknowledgment_note = ?
           WHERE id = ?
             AND organization_id = ?
             AND UPPER(COALESCE(lifecycle_status, status)) = 'ACTIVE'`
        )
        .run(
          input.actorUserId,
          input.acknowledgedAt,
          input.note,
          input.alertId,
          input.organizationId
        );

      if (result.changes === 0) {
        return { updated: false, incident: null };
      }
      return { updated: true, incident: getSosRowSync(input.alertId) ?? null };
    },

    async resolveSosAlert(input: ResolveSosInput) {
      const result = db
        .prepare(
          `UPDATE Incidents_SOS
           SET status = 'RESOLVED',
               lifecycle_status = 'RESOLVED',
               resolved_by = ?,
               resolved_at = ?,
               resolution_notes = ?,
               response_notes = ?
           WHERE id = ?
             AND organization_id = ?
             AND UPPER(COALESCE(lifecycle_status, status)) IN ('ACTIVE', 'ACKNOWLEDGED')`
        )
        .run(
          input.actorUserId,
          input.resolvedAt,
          input.resolutionNotes,
          input.resolutionNotes,
          input.alertId,
          input.organizationId
        );

      if (result.changes === 0) {
        return { updated: false, incident: null };
      }
      return { updated: true, incident: getSosRowSync(input.alertId) ?? null };
    },

    // ========================================================================
    // Inventory
    // ========================================================================

    async listInventoryItems(
      authContext: AuthenticatedContext,
      options: ListInventoryOptions
    ): Promise<InventoryItemRecord[]> {
      const targetFacilityId = options.facilityId?.trim() || null;
      if (targetFacilityId) {
        assertInventoryFacilityAuthorized(authContext, targetFacilityId);
      }

      const conditions: string[] = ["i.organization_id = ?"];
      const params: unknown[] = [authContext.organizationId];

      if (options.category && options.category.trim().length > 0) {
        conditions.push("i.category = ?");
        params.push(options.category.trim());
      }

      if (targetFacilityId) {
        conditions.push("i.location_id = ?");
        params.push(targetFacilityId);
      } else if (!authContext.isOrgWide) {
        if (authContext.facilityIds.length === 0) return [];
        const placeholders = authContext.facilityIds.map(() => "?").join(", ");
        conditions.push(`i.location_id IN (${placeholders})`);
        params.push(...authContext.facilityIds);
      }

      if (options.lowStockOnly) {
        conditions.push("i.quantity <= COALESCE(i.low_stock_limit, i.min_threshold, 10)");
      }

      if (options.search && options.search.trim().length > 0) {
        const pattern = `%${options.search.trim().toLowerCase()}%`;
        conditions.push(
          "(LOWER(i.item_name) LIKE ? OR LOWER(COALESCE(i.category, '')) LIKE ? OR LOWER(COALESCE(i.qr_data, '')) LIKE ? OR LOWER(COALESCE(i.brand, '')) LIKE ? OR LOWER(COALESCE(i.sku_upc, '')) LIKE ? OR LOWER(COALESCE(i.unit_size, '')) LIKE ? OR LOWER(COALESCE(i.tags_json, '')) LIKE ?)"
        );
        params.push(pattern, pattern, pattern, pattern, pattern, pattern, pattern);
      }

      const rows = db
        .prepare(
          `
          SELECT i.*, l.name as location_name
          FROM Inventory i
          JOIN Locations l ON i.location_id = l.id AND l.organization_id = i.organization_id
          WHERE ${conditions.join(" AND ")}
          ORDER BY i.item_name ASC, i.last_updated DESC
        `
        )
        .all(...params) as RawInventoryRow[];

      return rows.map(mapInventoryRow);
    },

    async getInventoryItemById(
      authContext: AuthenticatedContext,
      itemId: string
    ): Promise<InventoryItemRecord> {
      return getInventoryItemSync(authContext, itemId);
    },

    async createInventoryItem(
      authContext: AuthenticatedContext,
      input: CreateItemInput
    ): Promise<{ item: InventoryItemRecord; initialTransactionId: string | null }> {
      assertInventoryFacilityAuthorized(authContext, input.facilityId);

      const id = crypto.randomUUID();
      const initialTxId = input.quantity > 0 ? crypto.randomUUID() : null;
      const cleanTags = normalizeTags(input.tags);
      const profileSource = normalizeProfileSource(input.profileSource);

      const createTx = db.transaction(() => {
        db.prepare(
          `
          INSERT INTO Inventory (
            id, organization_id, location_id, category, item_name,
            quantity, unit, min_threshold, low_stock_limit,
            updated_by, brought_by, qr_data,
            brand, sku_upc, unit_size, storage_notes, description, tags_json, profile_source
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `
        ).run(
          id,
          authContext.organizationId,
          input.facilityId,
          input.category,
          input.itemName,
          input.quantity,
          input.unit,
          input.lowStockLimit,
          input.lowStockLimit,
          authContext.userId,
          input.broughtBy || null,
          input.qrData || input.skuUpc || null,
          input.brand || null,
          input.skuUpc || null,
          input.unitSize || null,
          input.storageNotes || null,
          input.description || null,
          JSON.stringify(cleanTags),
          profileSource
        );

        if (initialTxId) {
          const initialLine: InventoryTransactionItemDetail[] = [
            {
              id,
              item_name: input.itemName,
              quantity_change: input.quantity,
              delta: input.quantity,
              previous_quantity: 0,
              new_quantity: input.quantity,
              unit: input.unit,
              location_id: input.facilityId,
            },
          ];
          db.prepare(
            `
            INSERT INTO Inventory_Transactions (
              id, organization_id, location_id, staff_id, client_id, use_case, type, items_json, image_url
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
          `
          ).run(
            initialTxId,
            authContext.organizationId,
            input.facilityId,
            authContext.userId,
            null,
            input.broughtBy ? `Initial stock (${input.broughtBy})` : "Initial stock created",
            "IN",
            JSON.stringify(initialLine),
            null
          );
        }
      });

      createTx.immediate();
      return {
        item: getInventoryItemSync(authContext, id),
        initialTransactionId: initialTxId,
      };
    },

    async updateInventoryItemMetadata(
      authContext: AuthenticatedContext,
      itemId: string,
      input: UpdateItemMetadataInput
    ): Promise<{ previous: InventoryItemRecord; updated: InventoryItemRecord }> {
      const existing = getInventoryItemSync(authContext, itemId);

      if (input.quantity !== undefined) {
        throw new InventoryServiceError(
          400,
          "DIRECT_QUANTITY_OVERWRITE_FORBIDDEN",
          "Direct quantity overwrite is not permitted. Use POST /api/inventory/transaction or POST /api/inventory/:id/adjust for atomic stock changes."
        );
      }

      const nextThreshold =
        input.low_stock_limit ?? input.min_threshold ?? existing.low_stock_limit;
      const nextItemName = input.item_name ?? existing.item_name;
      const nextCategory = input.category ?? existing.category;
      const nextUnit = input.unit ?? existing.unit;
      const nextBroughtBy =
        input.brought_by !== undefined ? input.brought_by || null : existing.brought_by;
      const nextQrData =
        input.qr_data !== undefined ? input.qr_data || null : existing.qr_data;
      const nextBrand = input.brand !== undefined ? input.brand || null : existing.brand;
      const nextSkuUpc = input.sku_upc !== undefined ? input.sku_upc || null : existing.sku_upc;
      const nextUnitSize =
        input.unit_size !== undefined ? input.unit_size || null : existing.unit_size;
      const nextStorageNotes =
        input.storage_notes !== undefined
          ? input.storage_notes || null
          : existing.storage_notes;
      const nextDescription =
        input.description !== undefined ? input.description || null : existing.description;
      const nextTags =
        input.tags !== undefined ? normalizeTags(input.tags) : existing.tags;
      const nextProfileSource =
        input.profile_source !== undefined
          ? normalizeProfileSource(input.profile_source)
          : existing.profile_source;

      const updateTx = db.transaction(() => {
        const result = db
          .prepare(
            `
            UPDATE Inventory
            SET item_name = ?,
                category = ?,
                unit = ?,
                brought_by = ?,
                low_stock_limit = ?,
                min_threshold = ?,
                qr_data = ?,
                brand = ?,
                sku_upc = ?,
                unit_size = ?,
                storage_notes = ?,
                description = ?,
                tags_json = ?,
                profile_source = ?,
                updated_by = ?,
                last_updated = CURRENT_TIMESTAMP
            WHERE id = ? AND organization_id = ?
          `
          )
          .run(
            nextItemName,
            nextCategory,
            nextUnit,
            nextBroughtBy,
            nextThreshold,
            nextThreshold,
            nextQrData,
            nextBrand,
            nextSkuUpc,
            nextUnitSize,
            nextStorageNotes,
            nextDescription,
            JSON.stringify(nextTags),
            nextProfileSource,
            authContext.userId,
            itemId,
            authContext.organizationId
          );

        if (result.changes !== 1) {
          throw new InventoryServiceError(404, "NOT_FOUND", "Inventory item not found");
        }
      });

      updateTx.immediate();
      return {
        previous: existing,
        updated: getInventoryItemSync(authContext, itemId),
      };
    },

    async recordInventoryTransaction(
      authContext: AuthenticatedContext,
      input: RecordTransactionInput
    ): Promise<InventoryTransactionCommitResult> {
      const requestedFacilityId = input.facilityId?.trim() || null;
      if (requestedFacilityId) {
        assertInventoryFacilityAuthorized(authContext, requestedFacilityId);
      }

      if (input.clientId) {
        const client = db
          .prepare("SELECT id, organization_id FROM Clients WHERE id = ?")
          .get(input.clientId) as { id: string; organization_id: string } | undefined;

        if (!client) {
          throw new InventoryServiceError(404, "NOT_FOUND", "Client not found");
        }
        if (client.organization_id !== authContext.organizationId) {
          throw new InventoryServiceError(
            403,
            "FORBIDDEN_TENANT",
            "Access denied: client belongs to a different organization."
          );
        }
      }

      const txId = crypto.randomUUID();
      const atomicUpdateStmt = db.prepare(
        `
        UPDATE Inventory
        SET quantity = quantity + ?,
            updated_by = ?,
            last_updated = CURRENT_TIMESTAMP
        WHERE id = ?
          AND organization_id = ?
          AND (quantity + ?) >= 0
      `
      );
      const selectItemStmt = db.prepare(
        `
        SELECT id, organization_id, location_id, item_name, quantity, unit
        FROM Inventory
        WHERE id = ?
      `
      );
      const insertTxStmt = db.prepare(
        `
        INSERT INTO Inventory_Transactions (
          id, organization_id, location_id, staff_id, client_id, use_case, type, items_json, image_url
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `
      );

      let resolvedLocationId: string | null = requestedFacilityId;
      const processedItems: InventoryTransactionItemDetail[] = [];

      const executeAtomicMovement = db.transaction(() => {
        for (const line of input.items) {
          const dbItem = selectItemStmt.get(line.id) as
            | {
                id: string;
                organization_id: string;
                location_id: string | null;
                item_name: string;
                quantity: number;
                unit: string | null;
              }
            | undefined;

          if (!dbItem) {
            throw new InventoryServiceError(
              404,
              "NOT_FOUND",
              `Inventory item ${line.id} not found`
            );
          }

          if (dbItem.organization_id !== authContext.organizationId) {
            throw new InventoryServiceError(
              403,
              "FORBIDDEN_TENANT",
              "Access denied: inventory item belongs to a different organization."
            );
          }

          if (dbItem.location_id) {
            assertInventoryFacilityAuthorized(authContext, dbItem.location_id);
          }

          if (requestedFacilityId && dbItem.location_id !== requestedFacilityId) {
            throw new InventoryServiceError(
              403,
              "FORBIDDEN_FACILITY",
              `Inventory item "${dbItem.item_name}" does not belong to the selected facility.`
            );
          }

          if (!resolvedLocationId && dbItem.location_id) {
            resolvedLocationId = dbItem.location_id;
          }

          let delta: number;
          if (input.type === "OUT" || input.type === "USE") {
            delta = -Math.abs(line.quantity_change);
          } else if (input.type === "IN") {
            delta = Math.abs(line.quantity_change);
          } else {
            delta = line.quantity_change;
          }

          const previousQuantity = Number(dbItem.quantity ?? 0);
          const updateResult = atomicUpdateStmt.run(
            delta,
            authContext.userId,
            dbItem.id,
            authContext.organizationId,
            delta
          );

          if (updateResult.changes !== 1) {
            const currentRow = selectItemStmt.get(dbItem.id) as
              | { quantity: number; item_name: string; unit: string | null }
              | undefined;
            const available = Number(currentRow?.quantity ?? previousQuantity);
            const requested = Math.abs(delta);
            throw new InventoryServiceError(
              409,
              "INSUFFICIENT_STOCK",
              `Insufficient stock for "${dbItem.item_name}": requested ${requested}, available ${available}.`,
              {
                item_id: dbItem.id,
                item_name: dbItem.item_name,
                requested,
                available,
                unit: dbItem.unit ?? "pcs",
              }
            );
          }

          const updatedRow = selectItemStmt.get(dbItem.id) as { quantity: number };
          processedItems.push({
            id: dbItem.id,
            item_name: dbItem.item_name,
            quantity_change: line.quantity_change,
            delta,
            previous_quantity: previousQuantity,
            new_quantity: Number(updatedRow.quantity),
            unit: dbItem.unit ?? "pcs",
            location_id: dbItem.location_id,
          });
        }

        const finalLocationId = resolvedLocationId ?? authContext.facilityId;
        insertTxStmt.run(
          txId,
          authContext.organizationId,
          finalLocationId,
          authContext.userId,
          input.clientId || null,
          input.useCase || null,
          input.type,
          JSON.stringify(processedItems),
          input.imageUrl || null
        );
        resolvedLocationId = finalLocationId;
      });

      executeAtomicMovement.immediate();

      return {
        id: txId,
        type: input.type,
        location_id: resolvedLocationId,
        facility_id: resolvedLocationId,
        staff_id: authContext.userId,
        organization_id: authContext.organizationId,
        items: processedItems,
      };
    },

    async listInventoryTransactions(
      authContext: AuthenticatedContext,
      options: ListTransactionsOptions
    ): Promise<InventoryTransactionRecord[]> {
      const targetFacilityId = options.facilityId?.trim() || null;
      if (targetFacilityId) {
        assertInventoryFacilityAuthorized(authContext, targetFacilityId);
      }

      const conditions: string[] = ["t.organization_id = ?"];
      const params: unknown[] = [authContext.organizationId];

      if (targetFacilityId) {
        conditions.push("t.location_id = ?");
        params.push(targetFacilityId);
      } else if (!authContext.isOrgWide) {
        if (authContext.facilityIds.length === 0) return [];
        const placeholders = authContext.facilityIds.map(() => "?").join(", ");
        conditions.push(`t.location_id IN (${placeholders})`);
        params.push(...authContext.facilityIds);
      }

      if (options.type) {
        conditions.push("t.type = ?");
        params.push(options.type);
      }

      const limit = Math.min(Math.max(options.limit ?? 100, 1), 500);
      const rows = db
        .prepare(
          `
          SELECT
            t.*,
            l.name as location_name,
            u.firstName as staff_first_name,
            u.lastName as staff_last_name,
            c.firstName as client_first_name,
            c.lastName as client_last_name
          FROM Inventory_Transactions t
          LEFT JOIN Locations l ON t.location_id = l.id AND l.organization_id = t.organization_id
          LEFT JOIN Users u ON t.staff_id = u.id
          LEFT JOIN Clients c ON t.client_id = c.id AND c.organization_id = t.organization_id
          WHERE ${conditions.join(" AND ")}
          ORDER BY t.created_at DESC, t.rowid DESC
          LIMIT ?
        `
        )
        .all(...params, limit) as RawTransactionRow[];

      let mapped = rows.map(mapTransactionRow);
      if (options.itemId && options.itemId.trim().length > 0) {
        const targetItemId = options.itemId.trim();
        mapped = mapped.filter((tx) => tx.items.some((item) => item.id === targetItemId));
      }
      return mapped;
    },

    async commitInventoryProductProfiles(
      authContext: AuthenticatedContext,
      input: CommitProductProfilesInput
    ): Promise<CommitProductProfilesStoreResult> {
      assertInventoryFacilityAuthorized(authContext, input.facilityId);

      const txId = crypto.randomUUID();
      const defaultSource: InventoryProfileSource = normalizeProfileSource(
        input.source ?? "ai_camera"
      );
      const useCaseLabel =
        input.useCase?.trim() ||
        (defaultSource === "manual"
          ? "Manual Product Profile Intake"
          : "AI Product Profile Intake");

      const insertItemStmt = db.prepare(
        `
        INSERT INTO Inventory (
          id, organization_id, location_id, category, item_name,
          quantity, unit, min_threshold, low_stock_limit,
          updated_by, brought_by, qr_data,
          brand, sku_upc, unit_size, storage_notes, description, tags_json, profile_source
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `
      );
      const selectExistingStmt = db.prepare(
        `
        SELECT i.*, l.name as location_name
        FROM Inventory i
        LEFT JOIN Locations l ON i.location_id = l.id
        WHERE i.id = ?
      `
      );
      const atomicRestockStmt = db.prepare(
        `
        UPDATE Inventory
        SET quantity = quantity + ?,
            updated_by = ?,
            last_updated = CURRENT_TIMESTAMP
        WHERE id = ?
          AND organization_id = ?
          AND (quantity + ?) >= 0
      `
      );
      const enrichMetadataStmt = db.prepare(
        `
        UPDATE Inventory
        SET item_name = ?,
            category = ?,
            unit = ?,
            low_stock_limit = ?,
            min_threshold = ?,
            qr_data = ?,
            brought_by = ?,
            brand = ?,
            sku_upc = ?,
            unit_size = ?,
            storage_notes = ?,
            description = ?,
            tags_json = ?,
            profile_source = ?,
            updated_by = ?,
            last_updated = CURRENT_TIMESTAMP
        WHERE id = ? AND organization_id = ?
      `
      );
      const insertTxStmt = db.prepare(
        `
        INSERT INTO Inventory_Transactions (
          id, organization_id, location_id, staff_id, client_id, use_case, type, items_json, image_url
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `
      );

      const transactionLines: InventoryTransactionItemDetail[] = [];
      const touchedItemIds: string[] = [];
      const auditEntries: Array<{
        action: string;
        resourceId: string;
        metadata: Record<string, unknown>;
      }> = [];
      let createdCount = 0;
      let restockedCount = 0;

      const executeBatch = db.transaction(() => {
        for (const entry of input.profiles) {
          const resolvedAction =
            entry.action ?? (entry.matched_item_id ? "restock_existing" : "create_new");
          const entrySource: InventoryProfileSource = normalizeProfileSource(
            entry.profile_source ?? defaultSource
          );
          const cleanTags = normalizeTags(entry.tags);

          if (resolvedAction === "restock_existing") {
            const targetId = entry.matched_item_id?.trim();
            if (!targetId) {
              throw new InventoryServiceError(
                400,
                "VALIDATION_ERROR",
                "matched_item_id is required when restocking an existing inventory item."
              );
            }

            const existingRow = selectExistingStmt.get(targetId) as RawInventoryRow | undefined;
            if (!existingRow) {
              throw new InventoryServiceError(
                404,
                "NOT_FOUND",
                `Matched inventory item ${targetId} not found.`
              );
            }
            if (existingRow.organization_id !== authContext.organizationId) {
              throw new InventoryServiceError(
                403,
                "FORBIDDEN_TENANT",
                "Access denied: matched inventory item belongs to a different organization."
              );
            }
            if (existingRow.location_id) {
              assertInventoryFacilityAuthorized(authContext, existingRow.location_id);
            }
            if (existingRow.location_id !== input.facilityId) {
              throw new InventoryServiceError(
                403,
                "FORBIDDEN_FACILITY",
                `Matched inventory item "${existingRow.item_name}" does not belong to the selected facility.`
              );
            }

            const delta = Math.abs(entry.quantity);
            if (!Number.isFinite(delta) || delta <= 0) {
              throw new InventoryServiceError(
                400,
                "VALIDATION_ERROR",
                `Restock quantity for "${existingRow.item_name}" must be positive.`
              );
            }

            const previousQuantity = Number(existingRow.quantity ?? 0);
            const restockRes = atomicRestockStmt.run(
              delta,
              authContext.userId,
              existingRow.id,
              authContext.organizationId,
              delta
            );
            if (restockRes.changes !== 1) {
              throw new InventoryServiceError(
                409,
                "INVENTORY_CONFLICT",
                `Failed to atomically restock "${existingRow.item_name}".`
              );
            }

            const existingMapped = mapInventoryRow(existingRow);
            let enriched = false;
            if (entry.enrich_existing !== false) {
              const nextThreshold =
                entry.suggested_min_threshold ??
                entry.low_stock_limit ??
                existingMapped.low_stock_limit;
              const mergedTags =
                cleanTags.length > 0
                  ? normalizeTags([...existingMapped.tags, ...cleanTags])
                  : existingMapped.tags;
              const nextName = entry.name?.trim() || existingMapped.item_name;
              const nextCategory = entry.category?.trim() || existingMapped.category;
              const nextUnit = entry.unit?.trim() || existingMapped.unit;
              const nextBrand = entry.brand?.trim() || existingMapped.brand;
              const nextSkuUpc = entry.sku_upc?.trim() || existingMapped.sku_upc;
              const nextUnitSize = entry.unit_size?.trim() || existingMapped.unit_size;
              const nextStorageNotes =
                entry.storage_notes?.trim() || existingMapped.storage_notes;
              const nextDescription =
                entry.description?.trim() || existingMapped.description;
              const nextQrData =
                entry.qr_data?.trim() || nextSkuUpc || existingMapped.qr_data;
              const nextBroughtBy =
                entry.brought_by?.trim() ||
                input.broughtBy?.trim() ||
                existingMapped.brought_by;

              enrichMetadataStmt.run(
                nextName,
                nextCategory,
                nextUnit,
                nextThreshold,
                nextThreshold,
                nextQrData,
                nextBroughtBy,
                nextBrand,
                nextSkuUpc,
                nextUnitSize,
                nextStorageNotes,
                nextDescription,
                JSON.stringify(mergedTags),
                entrySource === "manual" ? existingMapped.profile_source : "ai_enriched",
                authContext.userId,
                existingRow.id,
                authContext.organizationId
              );
              enriched = true;
            }

            const updatedRow = selectExistingStmt.get(existingRow.id) as RawInventoryRow;
            const newQuantity = Number(updatedRow.quantity ?? previousQuantity + delta);

            transactionLines.push({
              id: existingRow.id,
              item_name: updatedRow.item_name,
              quantity_change: delta,
              delta,
              previous_quantity: previousQuantity,
              new_quantity: newQuantity,
              unit: updatedRow.unit ?? existingMapped.unit,
              location_id: input.facilityId,
            });
            touchedItemIds.push(existingRow.id);
            restockedCount += 1;
            auditEntries.push({
              action: "INVENTORY_PROFILE_RESTOCKED",
              resourceId: existingRow.id,
              metadata: {
                item_name: updatedRow.item_name,
                previous_quantity: previousQuantity,
                new_quantity: newQuantity,
                delta,
                enriched,
                profile_source: entrySource,
                agent_reasoning: entry.agent_reasoning ?? null,
                transaction_id: txId,
              },
            });
          } else {
            const id = crypto.randomUUID();
            const threshold = entry.suggested_min_threshold ?? entry.low_stock_limit ?? 10;
            const itemCategory = entry.category?.trim() || "Facility";
            const itemUnit = entry.unit?.trim() || "pcs";
            const itemQuantity = Number(entry.quantity ?? 0);
            const itemBroughtBy =
              entry.brought_by?.trim() || input.broughtBy?.trim() || null;
            const itemSkuUpc = entry.sku_upc?.trim() || null;
            const itemQrData = entry.qr_data?.trim() || itemSkuUpc || null;

            insertItemStmt.run(
              id,
              authContext.organizationId,
              input.facilityId,
              itemCategory,
              entry.name.trim(),
              itemQuantity,
              itemUnit,
              threshold,
              threshold,
              authContext.userId,
              itemBroughtBy,
              itemQrData,
              entry.brand?.trim() || null,
              itemSkuUpc,
              entry.unit_size?.trim() || null,
              entry.storage_notes?.trim() || null,
              entry.description?.trim() || null,
              JSON.stringify(cleanTags),
              entrySource
            );

            if (itemQuantity > 0) {
              transactionLines.push({
                id,
                item_name: entry.name.trim(),
                quantity_change: itemQuantity,
                delta: itemQuantity,
                previous_quantity: 0,
                new_quantity: itemQuantity,
                unit: itemUnit,
                location_id: input.facilityId,
              });
            }

            touchedItemIds.push(id);
            createdCount += 1;
            auditEntries.push({
              action: "INVENTORY_PROFILE_CREATED",
              resourceId: id,
              metadata: {
                item_name: entry.name.trim(),
                brand: entry.brand?.trim() || null,
                category: itemCategory,
                sku_upc: itemSkuUpc,
                unit: itemUnit,
                unit_size: entry.unit_size?.trim() || null,
                low_stock_limit: threshold,
                quantity: itemQuantity,
                tags: cleanTags,
                profile_source: entrySource,
                agent_reasoning: entry.agent_reasoning ?? null,
                transaction_id: itemQuantity > 0 ? txId : null,
              },
            });
          }
        }

        if (transactionLines.length > 0) {
          insertTxStmt.run(
            txId,
            authContext.organizationId,
            input.facilityId,
            authContext.userId,
            null,
            useCaseLabel,
            "IN",
            JSON.stringify(transactionLines),
            null
          );
        }
      });

      executeBatch.immediate();

      const committedItems = touchedItemIds.map((id) => getInventoryItemSync(authContext, id));
      const committedTxId = transactionLines.length > 0 ? txId : null;

      return {
        facility_id: input.facilityId,
        transaction_id: committedTxId,
        created_count: createdCount,
        restocked_count: restockedCount,
        items: committedItems,
        transaction: committedTxId
          ? {
              id: committedTxId,
              type: "IN",
              location_id: input.facilityId,
              facility_id: input.facilityId,
              staff_id: authContext.userId,
              organization_id: authContext.organizationId,
              items: transactionLines,
            }
          : null,
        auditEntries,
        useCaseLabel,
        defaultSource,
        transactionLines,
      };
    },

    // ========================================================================
    // Clients / Caseload
    // ========================================================================

    async lookupClientsMinimal(authContext, options): Promise<MinimalClientLookupSourceRow[]> {
      const conditions: string[] = ["c.organization_id = ?"];
      const params: unknown[] = [
        authContext.userId,
        authContext.userId,
        authContext.organizationId,
        authContext.organizationId,
        authContext.organizationId,
      ];

      if (options.firstName) {
        conditions.push("LOWER(c.firstName) LIKE ?");
        params.push(`%${options.firstName.toLowerCase()}%`);
        if (options.lastName) {
          conditions.push("LOWER(c.lastName) LIKE ?");
          params.push(`%${options.lastName.toLowerCase()}%`);
        }
      } else if (options.query) {
        conditions.push(
          "(LOWER(c.firstName) LIKE ? OR LOWER(c.lastName) LIKE ? OR LOWER(c.firstName || ' ' || c.lastName) LIKE ?)"
        );
        const pattern = `%${options.query.toLowerCase()}%`;
        params.push(pattern, pattern, pattern);
      }

      if (options.facilityId) {
        conditions.push("COALESCE(cr.location_id, c.primary_facility_id) = ?");
        params.push(options.facilityId);
      }

      params.push(options.limit);

      const rows = db
        .prepare(
          `
          SELECT
            c.id,
            c.firstName,
            c.lastName,
            COALESCE(c.status, 'active') as status,
            COALESCE(cr.location_id, c.primary_facility_id) as facility_id,
            l.name as facility_name,
            CASE
              WHEN c.assigned_case_manager_id = ? OR EXISTS (
                SELECT 1 FROM Case_Assignments ca
                WHERE ca.client_id = c.id
                  AND ca.organization_id = c.organization_id
                  AND ca.staff_user_id = ?
                  AND ca.active = 1
              ) THEN 1
              ELSE 0
            END as assigned_to_me
          FROM Clients c
          LEFT JOIN Client_Roster cr
            ON c.id = cr.client_id AND cr.check_out_date IS NULL AND cr.organization_id = ?
          LEFT JOIN Locations l
            ON COALESCE(cr.location_id, c.primary_facility_id) = l.id AND l.organization_id = ?
          WHERE ${conditions.join(" AND ")}
          ORDER BY c.created_at DESC
          LIMIT ?
        `
        )
        .all(...params) as Array<{
        id: string;
        firstName: string;
        lastName: string;
        status: string | null;
        facility_id: string | null;
        facility_name: string | null;
        assigned_to_me: number;
      }>;

      return rows.map((r) => ({ ...r, assigned_to_me: Boolean(r.assigned_to_me) }));
    },

    async listClients(
      authContext: AuthenticatedContext,
      hasOrgWideOverride: boolean,
      options?: { search?: string; facilityId?: string | null }
    ): Promise<StoredClientRow[]> {
      const conditions: string[] = ["c.organization_id = ?"];
      const params: unknown[] = [authContext.organizationId, authContext.organizationId];

      if (!hasOrgWideOverride) {
        conditions.push(
          `(c.assigned_case_manager_id = ? OR EXISTS (
            SELECT 1 FROM Case_Assignments ca
            WHERE ca.client_id = c.id
              AND ca.organization_id = c.organization_id
              AND ca.staff_user_id = ?
              AND ca.active = 1
          ))`
        );
        params.push(authContext.userId, authContext.userId);
      }

      if (options?.search && options.search.trim().length > 0) {
        const pattern = `%${options.search.trim().toLowerCase()}%`;
        conditions.push(
          "(LOWER(c.firstName) LIKE ? OR LOWER(c.lastName) LIKE ? OR LOWER(c.firstName || ' ' || c.lastName) LIKE ?)"
        );
        params.push(pattern, pattern, pattern);
      }

      if (options?.facilityId && options.facilityId.trim().length > 0) {
        conditions.push("COALESCE(cr.location_id, c.primary_facility_id) = ?");
        params.push(options.facilityId.trim());
      }

      return db
        .prepare(
          `
          SELECT
            c.*,
            r.room_number,
            l.name as location_name,
            COALESCE(cr.location_id, c.primary_facility_id) as facility_id
          FROM Clients c
          LEFT JOIN Client_Roster cr
            ON c.id = cr.client_id AND cr.check_out_date IS NULL AND cr.organization_id = ?
          LEFT JOIN Rooms r ON cr.room_id = r.id
          LEFT JOIN Locations l ON COALESCE(cr.location_id, c.primary_facility_id) = l.id
          WHERE ${conditions.join(" AND ")}
          ORDER BY c.created_at DESC
        `
        )
        .all(...params) as StoredClientRow[];
    },

    async verifyClientCaseloadAccess(
      authContext: AuthenticatedContext,
      clientId: string
    ): Promise<ClientAccessCheckResult> {
      const access = verifyClientCaseloadAccessSqlite(db, authContext, clientId);
      return {
        ok: access.ok,
        status: access.status,
        code: access.code,
        error: access.error,
        client: access.client as StoredClientRow | undefined,
      };
    },

    async getClientDetailExtra(
      organizationId: string,
      clientId: string,
      primaryFacilityId: string | null
    ): Promise<ClientDetailExtra> {
      const roster = db
        .prepare(
          `
          SELECT cr.location_id, r.room_number, l.name as location_name
          FROM Client_Roster cr
          LEFT JOIN Rooms r ON cr.room_id = r.id
          LEFT JOIN Locations l ON cr.location_id = l.id
          WHERE cr.client_id = ? AND cr.organization_id = ? AND cr.check_out_date IS NULL
          LIMIT 1
        `
        )
        .get(clientId, organizationId) as
        | { location_id?: string | null; room_number?: string | null; location_name?: string | null }
        | undefined;

      const assignments = db
        .prepare(
          `
          SELECT ca.id, ca.staff_user_id, ca.role_in_case, ca.facility_id, ca.assigned_at,
                 u.firstName, u.lastName, u.email
          FROM Case_Assignments ca
          LEFT JOIN Users u ON ca.staff_user_id = u.id
          WHERE ca.client_id = ? AND ca.organization_id = ? AND ca.active = 1
          ORDER BY ca.assigned_at ASC
        `
        )
        .all(clientId, organizationId) as ClientCaseloadAssignmentRow[];

      return {
        room_number: roster?.room_number ?? null,
        location_name: roster?.location_name ?? null,
        facility_id: roster?.location_id ?? primaryFacilityId ?? null,
        assignments,
      };
    },

    async getClientOrgStatus(organizationId: string, clientId: string) {
      const row = db
        .prepare("SELECT id, organization_id FROM Clients WHERE id = ?")
        .get(clientId) as { id: string; organization_id: string } | undefined;

      if (!row) {
        return { exists: false, inOrganization: false, id: null };
      }
      if (row.organization_id !== organizationId) {
        return { exists: true, inOrganization: false, id: null };
      }
      return { exists: true, inOrganization: true, id: row.id };
    },

    async createClient(input: CreateClientInput): Promise<void> {
      db.prepare(
        `
        INSERT INTO Clients (
          id, organization_id, firstName, lastName, animal_info, summary,
          dob, gender, identity, phone, email, medical_issues,
          addictions, medications, hmis_id, image_url, roi_status, tags,
          assigned_case_manager_id, primary_facility_id, status
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `
      ).run(
        input.id,
        input.organizationId,
        input.firstName,
        input.lastName,
        input.animalInfo,
        input.summary,
        input.dob,
        input.gender,
        input.identity,
        input.phone,
        input.email,
        input.medicalIssues,
        input.addictions,
        input.medications,
        input.hmisId,
        input.imageUrl,
        input.roiStatus,
        input.tags,
        input.assignedCaseManagerId,
        input.primaryFacilityId,
        input.status
      );

      assignClientToCaseloadSqlite(db, {
        organizationId: input.organizationId,
        clientId: input.id,
        staffUserId: input.assignedCaseManagerId,
        facilityId: input.primaryFacilityId,
        roleInCase: "primary",
        assignedBy: input.assignedBy,
      });
    },

    async updateClient(
      organizationId: string,
      clientId: string,
      fields: UpdateClientFields
    ): Promise<void> {
      const entries = Object.entries(fields).filter(([, value]) => value !== undefined);
      if (entries.length === 0) return;

      const updates = entries.map(([col]) => `${col} = ?`);
      const params: unknown[] = entries.map(([, val]) => val);
      params.push(clientId, organizationId);

      db.prepare(
        `UPDATE Clients SET ${updates.join(", ")} WHERE id = ? AND organization_id = ?`
      ).run(...params);
    },

    async assignClientToCaseload(input: AssignCaseloadInput): Promise<string> {
      return assignClientToCaseloadSqlite(db, input);
    },

    async assignClientRoom(input: AssignClientRoomInput): Promise<void> {
      if (input.locationId) {
        const facilityCheck = verifyFacilityAccess(db, input.authContext, input.locationId);
        if (!facilityCheck.ok) {
          throw new OperationalStoreError(
            facilityCheck.status ?? 403,
            facilityCheck.code ?? "FORBIDDEN_FACILITY",
            facilityCheck.error ?? "Access denied for the requested facility."
          );
        }
      }

      if (input.roomId) {
        const room = db
          .prepare("SELECT id, organization_id, location_id FROM Rooms WHERE id = ?")
          .get(input.roomId) as
          | { id: string; organization_id: string; location_id: string }
          | undefined;
        if (!room) {
          throw new OperationalStoreError(404, "NOT_FOUND", "Room not found");
        }
        if (room.organization_id !== input.organizationId) {
          throw new OperationalStoreError(
            403,
            "FORBIDDEN_TENANT",
            "Access denied: room belongs to a different organization."
          );
        }
        if (input.locationId && room.location_id !== input.locationId) {
          throw new OperationalStoreError(
            400,
            "VALIDATION_ERROR",
            "Room does not belong to the specified facility."
          );
        }
      }

      const rosterId = crypto.randomUUID();
      db.prepare(
        "UPDATE Client_Roster SET check_out_date = CURRENT_TIMESTAMP WHERE client_id = ? AND organization_id = ? AND check_out_date IS NULL"
      ).run(input.clientId, input.organizationId);

      if (input.locationId && input.roomId) {
        db.prepare(
          "INSERT INTO Client_Roster (id, organization_id, client_id, location_id, room_id) VALUES (?, ?, ?, ?, ?)"
        ).run(rosterId, input.organizationId, input.clientId, input.locationId, input.roomId);
        db.prepare(
          "UPDATE Rooms SET status = 'Occupied' WHERE id = ? AND organization_id = ?"
        ).run(input.roomId, input.organizationId);
        db.prepare(
          "UPDATE Clients SET primary_facility_id = ? WHERE id = ? AND organization_id = ?"
        ).run(input.locationId, input.clientId, input.organizationId);
      }
    },

    async listClientNotes(
      organizationId: string,
      clientId: string
    ): Promise<StoredCaseNoteRow[]> {
      return db
        .prepare(
          `
          SELECT cn.*, u.firstName, u.lastName
          FROM Case_Notes cn
          LEFT JOIN Users u ON cn.author_id = u.id
          WHERE cn.client_id = ? AND cn.organization_id = ?
          ORDER BY cn.created_at DESC
        `
        )
        .all(clientId, organizationId) as StoredCaseNoteRow[];
    },

    async createClientNote(input): Promise<void> {
      db.prepare(
        "INSERT INTO Case_Notes (id, organization_id, client_id, author_id, note) VALUES (?, ?, ?, ?, ?)"
      ).run(input.id, input.organizationId, input.clientId, input.authorId, input.noteEncrypted);
    },

    // ========================================================================
    // Outreach
    // ========================================================================

    async listOutreachInteractions(
      authContext: AuthenticatedContext,
      hasOrgWideOverride: boolean
    ): Promise<StoredOutreachRow[]> {
      if (hasOrgWideOverride) {
        return db
          .prepare(
            `
            SELECT o.*, c.firstName, c.lastName,
                   u.firstName as user_firstName, u.lastName as user_lastName
            FROM Outreach_Interactions o
            LEFT JOIN Clients c ON o.client_id = c.id AND c.organization_id = ?
            LEFT JOIN Users u ON o.user_id = u.id
            WHERE o.organization_id = ?
            ORDER BY o.created_at DESC
          `
          )
          .all(authContext.organizationId, authContext.organizationId) as StoredOutreachRow[];
      }

      return db
        .prepare(
          `
          SELECT o.*, c.firstName, c.lastName,
                 u.firstName as user_firstName, u.lastName as user_lastName
          FROM Outreach_Interactions o
          LEFT JOIN Clients c ON o.client_id = c.id AND c.organization_id = ?
          LEFT JOIN Users u ON o.user_id = u.id
          WHERE o.organization_id = ?
            AND (
              o.user_id = ?
              OR o.client_id IS NULL
              OR c.assigned_case_manager_id = ?
              OR EXISTS (
                SELECT 1 FROM Case_Assignments ca
                WHERE ca.client_id = o.client_id
                  AND ca.organization_id = o.organization_id
                  AND ca.staff_user_id = ?
                  AND ca.active = 1
              )
            )
          ORDER BY o.created_at DESC
        `
        )
        .all(
          authContext.organizationId,
          authContext.organizationId,
          authContext.userId,
          authContext.userId,
          authContext.userId
        ) as StoredOutreachRow[];
    },

    async createOutreachInteraction(input: CreateOutreachInput): Promise<void> {
      db.prepare(
        `
        INSERT INTO Outreach_Interactions (
          id, organization_id, client_id, user_id, location_desc,
          services_provided, notes, ai_assisted, confirmed_by, confirmed_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)
      `
      ).run(
        input.id,
        input.organizationId,
        input.clientId,
        input.userId,
        input.locationDesc,
        input.servicesProvided,
        input.notes,
        input.aiAssisted ? 1 : 0,
        input.confirmedBy
      );
    },

    // ========================================================================
    // HMIS
    // ========================================================================

    async listHmisRecords(
      authContext: AuthenticatedContext,
      hasOrgWideOverride: boolean
    ): Promise<StoredHmisRow[]> {
      if (hasOrgWideOverride) {
        return db
          .prepare("SELECT * FROM HMIS_Records WHERE organization_id = ? ORDER BY created_at DESC")
          .all(authContext.organizationId) as StoredHmisRow[];
      }

      return db
        .prepare(
          `
          SELECT h.*
          FROM HMIS_Records h
          WHERE h.organization_id = ?
            AND (
              h.created_by = ?
              OR (
                h.client_id IS NOT NULL
                AND (
                  EXISTS (
                    SELECT 1 FROM Case_Assignments ca
                    WHERE ca.client_id = h.client_id
                      AND ca.organization_id = h.organization_id
                      AND ca.staff_user_id = ?
                      AND ca.active = 1
                  )
                  OR EXISTS (
                    SELECT 1 FROM Clients c
                    WHERE c.id = h.client_id
                      AND c.organization_id = h.organization_id
                      AND c.assigned_case_manager_id = ?
                  )
                )
              )
            )
          ORDER BY h.created_at DESC
        `
        )
        .all(
          authContext.organizationId,
          authContext.userId,
          authContext.userId,
          authContext.userId
        ) as StoredHmisRow[];
    },

    async createHmisRecord(input: CreateHmisInput): Promise<void> {
      db.prepare(
        `
        INSERT INTO HMIS_Records (
          id, organization_id, client_id, facility_id,
          client_name_hash, data_json, encryption_key_version, created_by
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `
      ).run(
        input.id,
        input.organizationId,
        input.clientId,
        input.facilityId,
        input.clientNameHash,
        input.dataJson,
        input.encryptionKeyVersion,
        input.createdBy
      );
    },

    // ========================================================================
    // Resident Portal
    // ========================================================================

    async getPortalMe(authContext: AuthenticatedContext): Promise<PortalMeData> {
      const org = db
        .prepare("SELECT id, name FROM Organizations WHERE id = ?")
        .get(authContext.organizationId) as { id: string; name: string } | undefined;

      const facility = authContext.facilityId
        ? ((db
            .prepare(
              "SELECT id, name, address, type FROM Locations WHERE id = ? AND organization_id = ?"
            )
            .get(authContext.facilityId, authContext.organizationId) as
            | { id: string; name: string; address: string | null; type: string | null }
            | undefined) ?? null)
        : null;

      const pref = db
        .prepare(
          "SELECT language FROM Portal_Preferences WHERE organization_id = ? AND user_id = ?"
        )
        .get(authContext.organizationId, authContext.userId) as
        | { language: string }
        | undefined;

      const statusRows = db
        .prepare(
          `SELECT status, COUNT(*) as count
           FROM Portal_Requests
           WHERE organization_id = ? AND user_id = ?
           GROUP BY status`
        )
        .all(authContext.organizationId, authContext.userId) as Array<{
        status: string;
        count: number;
      }>;

      const requestCounts = {
        total: 0,
        active: 0,
        submitted: 0,
        in_review: 0,
        scheduled: 0,
        completed: 0,
      };
      for (const row of statusRows) {
        const count = Number(row.count) || 0;
        requestCounts.total += count;
        if (row.status === "submitted") requestCounts.submitted = count;
        else if (row.status === "in_review") requestCounts.in_review = count;
        else if (row.status === "scheduled") requestCounts.scheduled = count;
        else if (row.status === "completed") requestCounts.completed = count;
        if (row.status !== "completed") {
          requestCounts.active += count;
        }
      }

      const messageCountRow = db
        .prepare(
          "SELECT COUNT(*) as count FROM Portal_Messages WHERE organization_id = ? AND user_id = ?"
        )
        .get(authContext.organizationId, authContext.userId) as { count: number };

      const documentCountRow = db
        .prepare(
          "SELECT COUNT(*) as count FROM Portal_Documents WHERE organization_id = ? AND user_id = ?"
        )
        .get(authContext.organizationId, authContext.userId) as { count: number };

      return {
        organization: {
          id: org?.id ?? authContext.organizationId,
          name: org?.name ?? "Resident Services",
        },
        facility,
        language: pref?.language ?? "en",
        counts: {
          requests: requestCounts,
          messages: Number(messageCountRow?.count) || 0,
          documents: Number(documentCountRow?.count) || 0,
        },
      };
    },

    async upsertPortalLanguage(
      organizationId: string,
      userId: string,
      language: string,
      updatedAt: string
    ): Promise<void> {
      db.prepare(
        `INSERT INTO Portal_Preferences (organization_id, user_id, language, updated_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(organization_id, user_id)
         DO UPDATE SET language = excluded.language, updated_at = excluded.updated_at`
      ).run(organizationId, userId, language, updatedAt);
    },

    async listPortalRequests(organizationId, userId, options): Promise<PortalRequestRow[]> {
      const clauses = ["organization_id = ?", "user_id = ?"];
      const params: unknown[] = [organizationId, userId];

      if (options.status) {
        clauses.push("status = ?");
        params.push(options.status);
      }
      if (options.category) {
        clauses.push("category = ?");
        params.push(options.category);
      }
      params.push(options.limit);

      return db
        .prepare(
          `SELECT id, organization_id, user_id, facility_id, category, title, description,
                  preferred_time, priority, status, created_at, updated_at
           FROM Portal_Requests
           WHERE ${clauses.join(" AND ")}
           ORDER BY created_at DESC, rowid DESC
           LIMIT ?`
        )
        .all(...params) as PortalRequestRow[];
    },

    async getPortalRequestById(
      organizationId: string,
      userId: string,
      requestId: string
    ): Promise<PortalRequestRow | null> {
      const row = db
        .prepare(
          `SELECT id, organization_id, user_id, facility_id, category, title, description,
                  preferred_time, priority, status, created_at, updated_at
           FROM Portal_Requests
           WHERE id = ? AND organization_id = ? AND user_id = ?`
        )
        .get(requestId, organizationId, userId) as PortalRequestRow | undefined;
      return row ?? null;
    },

    async createPortalRequest(input): Promise<PortalRequestRow> {
      db.prepare(
        `INSERT INTO Portal_Requests (
          id, organization_id, user_id, facility_id,
          category, title, description, preferred_time, priority, status,
          created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'submitted', ?, ?)`
      ).run(
        input.id,
        input.organizationId,
        input.userId,
        input.facilityId,
        input.category,
        input.title,
        input.description,
        input.preferredTime,
        input.priority,
        input.now,
        input.now
      );

      return db
        .prepare(
          `SELECT id, organization_id, user_id, facility_id, category, title, description,
                  preferred_time, priority, status, created_at, updated_at
           FROM Portal_Requests
           WHERE id = ? AND organization_id = ? AND user_id = ?`
        )
        .get(input.id, input.organizationId, input.userId) as PortalRequestRow;
    },

    async listPortalMessages(organizationId, userId, options): Promise<PortalMessageRow[]> {
      const clauses = ["organization_id = ?", "user_id = ?"];
      const params: unknown[] = [organizationId, userId];

      if (options.requestId) {
        clauses.push("request_id = ?");
        params.push(options.requestId);
      }
      params.push(options.limit);

      return db
        .prepare(
          `SELECT id, organization_id, user_id, request_id, sender_type, sender_id,
                  subject, body, created_at
           FROM Portal_Messages
           WHERE ${clauses.join(" AND ")}
           ORDER BY created_at DESC, rowid DESC
           LIMIT ?`
        )
        .all(...params) as PortalMessageRow[];
    },

    async createPortalMessage(input): Promise<PortalMessageRow> {
      db.prepare(
        `INSERT INTO Portal_Messages (
          id, organization_id, user_id, request_id,
          sender_type, sender_id, subject, body, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(
        input.id,
        input.organizationId,
        input.userId,
        input.requestId,
        input.senderType,
        input.senderId,
        input.subject,
        input.body,
        input.now
      );

      return db
        .prepare(
          `SELECT id, organization_id, user_id, request_id, sender_type, sender_id,
                  subject, body, created_at
           FROM Portal_Messages
           WHERE id = ? AND organization_id = ? AND user_id = ?`
        )
        .get(input.id, input.organizationId, input.userId) as PortalMessageRow;
    },

    async listPortalDocuments(organizationId, userId, options): Promise<PortalDocumentRow[]> {
      const clauses = ["organization_id = ?", "user_id = ?"];
      const params: unknown[] = [organizationId, userId];

      if (options.category) {
        clauses.push("category = ?");
        params.push(options.category);
      }
      params.push(options.limit);

      const rows = db
        .prepare(
          `SELECT id, organization_id, user_id, facility_id, category, contains_phi,
                  file_name, mime_type, file_size_bytes, storage_bucket, storage_key,
                  upload_status, notes, created_at
           FROM Portal_Documents
           WHERE ${clauses.join(" AND ")}
           ORDER BY created_at DESC, rowid DESC
           LIMIT ?`
        )
        .all(...params) as SqlitePortalDocumentRow[];

      return rows.map(mapPortalDoc);
    },

    async hasPortalDocumentWithStorageKey(
      _organizationId: string,
      storageKey: string
    ): Promise<boolean> {
      const existing = db
        .prepare("SELECT id FROM Portal_Documents WHERE storage_key = ?")
        .get(storageKey) as { id: string } | undefined;
      return Boolean(existing);
    },

    async createPortalDocument(input): Promise<PortalDocumentRow> {
      db.prepare(
        `INSERT INTO Portal_Documents (
          id, organization_id, user_id, facility_id,
          category, contains_phi, file_name, mime_type, file_size_bytes,
          storage_bucket, storage_key, upload_status, notes, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'uploaded', ?, ?)`
      ).run(
        input.id,
        input.organizationId,
        input.userId,
        input.facilityId,
        input.category,
        input.containsPhi ? 1 : 0,
        input.fileName,
        input.mimeType,
        input.fileSizeBytes,
        input.storageBucket,
        input.storageKey,
        input.notes,
        input.now
      );

      const row = db
        .prepare(
          `SELECT id, organization_id, user_id, facility_id, category, contains_phi,
                  file_name, mime_type, file_size_bytes, storage_bucket, storage_key,
                  upload_status, notes, created_at
           FROM Portal_Documents
           WHERE id = ? AND organization_id = ? AND user_id = ?`
        )
        .get(input.id, input.organizationId, input.userId) as SqlitePortalDocumentRow;

      return mapPortalDoc(row);
    },
  };
}
