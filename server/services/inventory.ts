import type Database from "better-sqlite3";
import {
  resolveOperationalStore,
  type OperationalStore,
} from "../db/operational-store.js";
import type { AuthenticatedContext } from "../middleware/auth.js";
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

export function createInventoryService(storeOrDb: OperationalStore | Database.Database) {
  const store = resolveOperationalStore(storeOrDb);

  async function listItems(
    authContext: AuthenticatedContext,
    options: ListInventoryOptions = {}
  ): Promise<InventoryItemRecord[]> {
    return store.listInventoryItems(authContext, options);
  }

  async function getItemById(
    authContext: AuthenticatedContext,
    itemId: string
  ): Promise<InventoryItemRecord> {
    return store.getInventoryItemById(authContext, itemId);
  }

  async function createItem(
    authContext: AuthenticatedContext,
    input: CreateItemInput,
    auditService: AuditService,
    reqAudit: RequestAuditContext
  ): Promise<InventoryItemRecord> {
    const { item: created, initialTransactionId } = await store.createInventoryItem(
      authContext,
      input
    );

    await auditService.record({
      actorId: authContext.userId,
      organizationId: authContext.organizationId,
      facilityId: input.facilityId,
      resourceType: "inventory_item",
      resourceId: created.id,
      action: "INVENTORY_ITEM_CREATED",
      ipAddress: reqAudit.ipAddress,
      userAgent: reqAudit.userAgent,
      metadata: {
        item_name: created.item_name,
        category: created.category,
        quantity: created.quantity,
        unit: created.unit,
        low_stock_limit: created.low_stock_limit,
        initial_transaction_id: initialTransactionId,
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
    const { previous: existing, updated } = await store.updateInventoryItemMetadata(
      authContext,
      itemId,
      input
    );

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
   * Delegates atomic conditional updates to the configured OperationalStore
   * (SQLite `BEGIN IMMEDIATE` or PostgreSQL RLS-scoped transaction).
   */
  async function recordTransaction(
    authContext: AuthenticatedContext,
    input: RecordTransactionInput,
    auditService: AuditService,
    reqAudit: RequestAuditContext
  ): Promise<RecordTransactionResult> {
    const committed = await store.recordInventoryTransaction(authContext, input);

    await auditService.record({
      actorId: authContext.userId,
      organizationId: authContext.organizationId,
      facilityId: committed.location_id,
      resourceType: "inventory_transaction",
      resourceId: committed.id,
      action: `INVENTORY_${input.type}`,
      ipAddress: reqAudit.ipAddress,
      userAgent: reqAudit.userAgent,
      metadata: {
        transaction_id: committed.id,
        type: input.type,
        client_id: input.clientId || null,
        use_case: input.useCase || null,
        items: committed.items,
      },
    });

    return committed;
  }

  async function listTransactions(
    authContext: AuthenticatedContext,
    options: ListTransactionsOptions = {}
  ): Promise<InventoryTransactionRecord[]> {
    return store.listInventoryTransactions(authContext, options);
  }

  /**
   * Atomically commits one or more human-reviewed product profiles (DEC-08, DEC-16).
   * Always derives `staff_id`, `updated_by`, and `organization_id` exclusively from `authContext`.
   */
  async function commitProductProfiles(
    authContext: AuthenticatedContext,
    input: CommitProductProfilesInput,
    auditService: AuditService,
    reqAudit: RequestAuditContext
  ): Promise<CommitProductProfilesResult> {
    const committed = await store.commitInventoryProductProfiles(authContext, input);

    for (const entry of committed.auditEntries) {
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

    if (committed.transaction_id) {
      await auditService.record({
        actorId: authContext.userId,
        organizationId: authContext.organizationId,
        facilityId: input.facilityId,
        resourceType: "inventory_transaction",
        resourceId: committed.transaction_id,
        action: "INVENTORY_IN",
        ipAddress: reqAudit.ipAddress,
        userAgent: reqAudit.userAgent,
        metadata: {
          transaction_id: committed.transaction_id,
          type: "IN",
          use_case: committed.useCaseLabel,
          source: committed.defaultSource,
          items: committed.transactionLines,
        },
      });
    }

    return {
      facility_id: committed.facility_id,
      transaction_id: committed.transaction_id,
      created_count: committed.created_count,
      restocked_count: committed.restocked_count,
      items: committed.items,
      transaction: committed.transaction,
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
