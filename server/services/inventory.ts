import crypto from "crypto";
import type Database from "better-sqlite3";
import {
  verifyFacilityAccess,
  type AuthenticatedContext,
} from "../middleware/auth.js";
import type { RequestAuditContext } from "../middleware/request-context.js";
import type { AuditService } from "./audit.js";

export type InventoryMovementType = "IN" | "OUT" | "USE" | "ADJUST";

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
}

export interface UpdateItemMetadataInput {
  item_name?: string;
  category?: string;
  unit?: string;
  brought_by?: string | null;
  low_stock_limit?: number;
  min_threshold?: number;
  qr_data?: string | null;
  quantity?: unknown;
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
        "(LOWER(i.item_name) LIKE ? OR LOWER(COALESCE(i.category, '')) LIKE ? OR LOWER(COALESCE(i.qr_data, '')) LIKE ?)"
      );
      params.push(pattern, pattern, pattern);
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

    const createTx = db.transaction(() => {
      db.prepare(
        `
        INSERT INTO Inventory (
          id, organization_id, location_id, category, item_name,
          quantity, unit, min_threshold, low_stock_limit,
          updated_by, brought_by, qr_data
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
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
        input.qrData || null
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

  return {
    listItems,
    getItemById,
    createItem,
    updateItemMetadata,
    recordTransaction,
    listTransactions,
  };
}
