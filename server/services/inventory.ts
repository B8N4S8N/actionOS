import crypto from "crypto";
import type Database from "better-sqlite3";
import {
  verifyFacilityAccess,
  type AuthenticatedContext,
} from "../middleware/auth.js";
import type { RequestAuditContext } from "../middleware/request-context.js";
import type { AuditService } from "./audit.js";

export type InventoryMovementType = "IN" | "OUT" | "USE" | "ADJUST";

export type InventoryProfileSource = "manual" | "ai_camera" | "ai_upload" | "ai_enriched";

const INVENTORY_PROFILE_COLUMNS: ReadonlyArray<{ name: string; definition: string }> = [
  { name: "brand", definition: "brand TEXT" },
  { name: "sku_upc", definition: "sku_upc TEXT" },
  { name: "unit_size", definition: "unit_size TEXT" },
  { name: "storage_notes", definition: "storage_notes TEXT" },
  { name: "description", definition: "description TEXT" },
  { name: "tags_json", definition: "tags_json TEXT DEFAULT '[]'" },
  { name: "profile_source", definition: "profile_source TEXT DEFAULT 'manual'" },
];

/**
 * Safely and idempotently adds rich product profile metadata columns to the
 * SQLite Inventory table by inspecting PRAGMA table_info before ALTER TABLE.
 */
export function ensureInventoryProfileColumns(db: Database.Database): void {
  const columns = db
    .prepare("PRAGMA table_info('Inventory')")
    .all() as Array<{ name: string }>;
  const existing = new Set(columns.map((c) => c.name));
  for (const col of INVENTORY_PROFILE_COLUMNS) {
    if (!existing.has(col.name)) {
      db.exec(`ALTER TABLE Inventory ADD COLUMN ${col.definition}`);
    }
  }
}

export interface InventoryItemRecord {
  id: string;
  organization_id: string;
  location_id: string | null;
  facility_id: string | null;
  location_name: string | null;
  category: string;
  item_name: string;
  quantity: number;
  unit: string;
  min_threshold: number;
  low_stock_limit: number;
  is_low_stock: boolean;
  qr_data: string | null;
  brought_by: string | null;
  brand: string | null;
  sku_upc: string | null;
  unit_size: string | null;
  storage_notes: string | null;
  description: string | null;
  tags: string[];
  profile_source: InventoryProfileSource;
  last_updated: string | null;
  updated_by: string | null;
}

export interface InventoryTransactionItemDetail {
  id: string;
  item_name: string;
  quantity_change: number;
  delta: number;
  previous_quantity: number;
  new_quantity: number;
  unit: string;
  location_id: string | null;
}

export interface InventoryTransactionRecord {
  id: string;
  organization_id: string;
  location_id: string | null;
  facility_id: string | null;
  location_name: string | null;
  created_at: string;
  staff_id: string;
  staff_name: string | null;
  client_id: string | null;
  client_name: string | null;
  use_case: string | null;
  type: InventoryMovementType;
  items_json: string;
  items: InventoryTransactionItemDetail[];
  image_url: string | null;
}

export class InventoryServiceError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details?: Record<string, unknown>;

  constructor(
    status: number,
    code: string,
    message: string,
    details?: Record<string, unknown>
  ) {
    super(message);
    this.name = "InventoryServiceError";
    this.status = status;
    this.code = code;
    this.details = details;
  }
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

function formatPersonName(first?: string | null, last?: string | null): string | null {
  const combined = [first?.trim(), last?.trim()].filter(Boolean).join(" ").trim();
  return combined.length > 0 ? combined : null;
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

function assertFacilityAuthorized(
  db: Database.Database,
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

export interface ListInventoryOptions {
  category?: string;
  facilityId?: string | null;
  lowStockOnly?: boolean;
  search?: string;
}

export interface ListTransactionsOptions {
  facilityId?: string | null;
  itemId?: string | null;
  type?: InventoryMovementType;
  limit?: number;
}

export interface CreateItemInput {
  facilityId: string;
  category: string;
  itemName: string;
  quantity: number;
  unit: string;
  broughtBy?: string | null;
  lowStockLimit: number;
  qrData?: string | null;
  brand?: string | null;
  skuUpc?: string | null;
  unitSize?: string | null;
  storageNotes?: string | null;
  description?: string | null;
  tags?: string[];
  profileSource?: InventoryProfileSource;
}

export interface UpdateItemMetadataInput {
  item_name?: string;
  category?: string;
  unit?: string;
  brought_by?: string | null;
  low_stock_limit?: number;
  min_threshold?: number;
  qr_data?: string | null;
  brand?: string | null;
  sku_upc?: string | null;
  unit_size?: string | null;
  storage_notes?: string | null;
  description?: string | null;
  tags?: string[];
  profile_source?: InventoryProfileSource;
  quantity?: unknown;
}

export interface CommitProductProfileEntry {
  action?: "create_new" | "restock_existing";
  matched_item_id?: string | null;
  enrich_existing?: boolean;
  name: string;
  brand?: string | null;
  category?: string;
  sku_upc?: string | null;
  unit?: string;
  unit_size?: string | null;
  suggested_min_threshold?: number;
  low_stock_limit?: number;
  storage_notes?: string | null;
  description?: string | null;
  tags?: string[];
  quantity: number;
  qr_data?: string | null;
  brought_by?: string | null;
  profile_source?: InventoryProfileSource;
  agent_reasoning?: string | null;
}

export interface CommitProductProfilesInput {
  facilityId: string;
  useCase?: string | null;
  broughtBy?: string | null;
  source?: "ai_camera" | "ai_upload" | "manual";
  profiles: CommitProductProfileEntry[];
}

export interface CommitProductProfilesResult {
  facility_id: string;
  transaction_id: string | null;
  created_count: number;
  restocked_count: number;
  items: InventoryItemRecord[];
  transaction: RecordTransactionResult | null;
}

export interface RecordTransactionInput {
  type: InventoryMovementType;
  items: Array<{ id: string; quantity_change: number }>;
  clientId?: string | null;
  useCase?: string | null;
  facilityId?: string | null;
  imageUrl?: string | null;
}

export interface RecordTransactionResult {
  id: string;
  type: InventoryMovementType;
  location_id: string | null;
  facility_id: string | null;
  staff_id: string;
  organization_id: string;
  items: InventoryTransactionItemDetail[];
}

export function createInventoryService(db: Database.Database) {
  ensureInventoryProfileColumns(db);

  function listItems(
    authContext: AuthenticatedContext,
    options: ListInventoryOptions = {}
  ): InventoryItemRecord[] {
    const targetFacilityId = options.facilityId?.trim() || null;
    if (targetFacilityId) {
      assertFacilityAuthorized(db, authContext, targetFacilityId);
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
      if (authContext.facilityIds.length === 0) {
        return [];
      }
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

    const query = `
      SELECT i.*, l.name as location_name
      FROM Inventory i
      JOIN Locations l ON i.location_id = l.id AND l.organization_id = i.organization_id
      WHERE ${conditions.join(" AND ")}
      ORDER BY i.item_name ASC, i.last_updated DESC
    `;

    const rows = db.prepare(query).all(...params) as RawInventoryRow[];
    return rows.map(mapInventoryRow);
  }

  function getItemById(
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
      assertFacilityAuthorized(db, authContext, row.location_id);
    }
    return mapInventoryRow(row);
  }

  async function createItem(
    authContext: AuthenticatedContext,
    input: CreateItemInput,
    auditService: AuditService,
    reqAudit: RequestAuditContext
  ): Promise<InventoryItemRecord> {
    assertFacilityAuthorized(db, authContext, input.facilityId);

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

    const created = getItemById(authContext, id);

    await auditService.record({
      actorId: authContext.userId,
      organizationId: authContext.organizationId,
      facilityId: input.facilityId,
      resourceType: "inventory_item",
      resourceId: id,
      action: "INVENTORY_ITEM_CREATED",
      ipAddress: reqAudit.ipAddress,
      userAgent: reqAudit.userAgent,
      metadata: {
        item_name: created.item_name,
        category: created.category,
        quantity: created.quantity,
        unit: created.unit,
        low_stock_limit: created.low_stock_limit,
        initial_transaction_id: initialTxId,
      },
    });

    return created;
  }

  /**
   * Updates editable metadata on an inventory item.
   * Explicitly forbids direct `quantity` overwrites (`DATA-01`) after verifying
   * tenant & facility ownership so cross-tenant attempts still receive `403 FORBIDDEN_TENANT`.
   */
  async function updateItemMetadata(
    authContext: AuthenticatedContext,
    itemId: string,
    input: UpdateItemMetadataInput,
    auditService: AuditService,
    reqAudit: RequestAuditContext
  ): Promise<InventoryItemRecord> {
    const existing = getItemById(authContext, itemId);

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
      input.storage_notes !== undefined ? input.storage_notes || null : existing.storage_notes;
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

    const updated = getItemById(authContext, itemId);

    await auditService.record({
      actorId: authContext.userId,
      organizationId: authContext.organizationId,
      facilityId: updated.location_id,
      resourceType: "inventory_item",
      resourceId: itemId,
      action: "INVENTORY_ITEM_UPDATED",
      ipAddress: reqAudit.ipAddress,
      userAgent: reqAudit.userAgent,
      metadata: {
        previous: {
          item_name: existing.item_name,
          category: existing.category,
          unit: existing.unit,
          low_stock_limit: existing.low_stock_limit,
          qr_data: existing.qr_data,
          brought_by: existing.brought_by,
        },
        updated: {
          item_name: updated.item_name,
          category: updated.category,
          unit: updated.unit,
          low_stock_limit: updated.low_stock_limit,
          qr_data: updated.qr_data,
          brought_by: updated.brought_by,
        },
      },
    });

    return updated;
  }

  /**
   * Executes an atomic, non-negative stock movement (`DATA-01`).
   *
   * Uses a `BEGIN IMMEDIATE` SQLite transaction and conditional SQL UPDATE:
   * `UPDATE Inventory SET quantity = quantity + ? WHERE id = ? AND organization_id = ? AND (quantity + ?) >= 0`
   * checking `changes === 1`. Any over-withdrawal throws `409 INSUFFICIENT_STOCK`
   * and rolls back all item updates and the transaction row atomically.
   */
  async function recordTransaction(
    authContext: AuthenticatedContext,
    input: RecordTransactionInput,
    auditService: AuditService,
    reqAudit: RequestAuditContext
  ): Promise<RecordTransactionResult> {
    const requestedFacilityId = input.facilityId?.trim() || null;
    if (requestedFacilityId) {
      assertFacilityAuthorized(db, authContext, requestedFacilityId);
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
          assertFacilityAuthorized(db, authContext, dbItem.location_id);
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

    await auditService.record({
      actorId: authContext.userId,
      organizationId: authContext.organizationId,
      facilityId: resolvedLocationId,
      resourceType: "inventory_transaction",
      resourceId: txId,
      action: `INVENTORY_${input.type}`,
      ipAddress: reqAudit.ipAddress,
      userAgent: reqAudit.userAgent,
      metadata: {
        transaction_id: txId,
        type: input.type,
        client_id: input.clientId || null,
        use_case: input.useCase || null,
        items: processedItems,
      },
    });

    return {
      id: txId,
      type: input.type,
      location_id: resolvedLocationId,
      facility_id: resolvedLocationId,
      staff_id: authContext.userId,
      organization_id: authContext.organizationId,
      items: processedItems,
    };
  }

  function listTransactions(
    authContext: AuthenticatedContext,
    options: ListTransactionsOptions = {}
  ): InventoryTransactionRecord[] {
    const targetFacilityId = options.facilityId?.trim() || null;
    if (targetFacilityId) {
      assertFacilityAuthorized(db, authContext, targetFacilityId);
    }

    const conditions: string[] = ["t.organization_id = ?"];
    const params: unknown[] = [authContext.organizationId];

    if (targetFacilityId) {
      conditions.push("t.location_id = ?");
      params.push(targetFacilityId);
    } else if (!authContext.isOrgWide) {
      if (authContext.facilityIds.length === 0) {
        return [];
      }
      const placeholders = authContext.facilityIds.map(() => "?").join(", ");
      conditions.push(`t.location_id IN (${placeholders})`);
      params.push(...authContext.facilityIds);
    }

    if (options.type) {
      conditions.push("t.type = ?");
      params.push(options.type);
    }

    const limit = Math.min(Math.max(options.limit ?? 100, 1), 500);
    const query = `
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
    `;

    const rows = db.prepare(query).all(...params, limit) as RawTransactionRow[];
    let mapped = rows.map(mapTransactionRow);

    if (options.itemId && options.itemId.trim().length > 0) {
      const targetItemId = options.itemId.trim();
      mapped = mapped.filter((tx) => tx.items.some((item) => item.id === targetItemId));
    }

    return mapped;
  }

  /**
   * Atomically commits one or more human-reviewed product profiles (DEC-08, DEC-16).
   * Each entry either creates a new rich product profile (with optional initial stock IN)
   * or atomically increments stock on a matched existing item (with optional profile metadata enrichment).
   * Always derives `staff_id`, `updated_by`, and `organization_id` exclusively from `authContext`.
   */
  async function commitProductProfiles(
    authContext: AuthenticatedContext,
    input: CommitProductProfilesInput,
    auditService: AuditService,
    reqAudit: RequestAuditContext
  ): Promise<CommitProductProfilesResult> {
    assertFacilityAuthorized(db, authContext, input.facilityId);

    const txId = crypto.randomUUID();
    const defaultSource: InventoryProfileSource = normalizeProfileSource(input.source ?? "ai_camera");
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
            assertFacilityAuthorized(db, authContext, existingRow.location_id);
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
              entry.brought_by?.trim() || input.broughtBy?.trim() || existingMapped.brought_by;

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
          const threshold =
            entry.suggested_min_threshold ?? entry.low_stock_limit ?? 10;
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

    const committedItems = touchedItemIds.map((id) => getItemById(authContext, id));
    const committedTxId = transactionLines.length > 0 ? txId : null;

    for (const entry of auditEntries) {
      await auditService.record({
        actorId: authContext.userId,
        organizationId: authContext.organizationId,
        facilityId: input.facilityId,
        resourceType: "inventory_item",
        resourceId: entry.resourceId,
        action: entry.action,
        ipAddress: reqAudit.ipAddress,
        userAgent: reqAudit.userAgent,
        metadata: entry.metadata,
      });
    }

    if (committedTxId) {
      await auditService.record({
        actorId: authContext.userId,
        organizationId: authContext.organizationId,
        facilityId: input.facilityId,
        resourceType: "inventory_transaction",
        resourceId: committedTxId,
        action: "INVENTORY_IN",
        ipAddress: reqAudit.ipAddress,
        userAgent: reqAudit.userAgent,
        metadata: {
          transaction_id: committedTxId,
          type: "IN",
          use_case: useCaseLabel,
          source: defaultSource,
          items: transactionLines,
        },
      });
    }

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
    };
  }

  return {
    listItems,
    getItemById,
    createItem,
    updateItemMetadata,
    recordTransaction,
    listTransactions,
    commitProductProfiles,
  };
}
