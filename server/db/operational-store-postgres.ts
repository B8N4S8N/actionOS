import crypto from "crypto";
import { and, asc, desc, eq, inArray, isNull, sql } from "drizzle-orm";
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
import type {
  AuthenticatedContext,
  FacilityAccessCheckResult,
} from "../middleware/auth.js";
import {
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
  isValidUuid,
  withTenantContext,
  type PostgresDb,
  type TenantCapableDb,
  type TenantTransactionLike,
} from "./postgres.js";
import {
  activityLogs,
  caseAssignments,
  caseNotes,
  clientRoster,
  clients,
  facilities,
  facilityAssignments,
  hmisRecords,
  inventoryItems,
  inventoryTransactions,
  maintenanceRequests,
  membershipRoles,
  organizationMemberships,
  organizations,
  outreachInteractions,
  portalDocuments,
  portalMessages,
  portalPreferences,
  portalRequests,
  roleDefinitions,
  rooms,
  sosAlerts,
  tasksWorkOrders,
  users,
} from "./schema.js";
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

function asTenantCapable(pgDb: PostgresDb): TenantCapableDb {
  return pgDb as unknown as TenantCapableDb;
}

function asPgTx(tx: TenantTransactionLike): PostgresDb {
  return tx as unknown as PostgresDb;
}

function toIsoString(val: Date | string | null | undefined): string {
  if (!val) return new Date().toISOString();
  if (val instanceof Date) return val.toISOString();
  return String(val);
}

function toNullableIsoString(val: Date | string | null | undefined): string | null {
  if (!val) return null;
  if (val instanceof Date) return val.toISOString();
  return String(val);
}

function parseOptionalDate(raw: string | null | undefined): Date | null {
  if (!raw || !raw.trim()) return null;
  const parsed = new Date(raw.trim());
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

function formatPersonName(first?: string | null, last?: string | null): string | null {
  const combined = [first?.trim(), last?.trim()].filter(Boolean).join(" ").trim();
  return combined.length > 0 ? combined : null;
}

function toHrUserStatus(raw: string | null | undefined): "Active" | "Pending" | "Disabled" {
  const normalized = (raw ?? "").trim().toLowerCase();
  if (normalized === "active") return "Active";
  if (normalized === "disabled" || normalized === "suspended" || normalized === "inactive") {
    return "Disabled";
  }
  return "Pending";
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

function parseJsonArray<T>(raw: unknown): T[] {
  if (Array.isArray(raw)) return raw as T[];
  if (typeof raw === "string") {
    try {
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? (parsed as T[]) : [];
    } catch {
      return [];
    }
  }
  return [];
}

function parseTransactionItems(raw: unknown): InventoryTransactionItemDetail[] {
  const arr = parseJsonArray<Record<string, unknown>>(raw);
  return arr.map((obj) => {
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
}

function mapPgActivityLog(row: typeof activityLogs.$inferSelect): ActivityLogItem {
  return {
    id: row.id,
    organization_id: row.organizationId,
    user_id: row.userId ?? "",
    site_id: row.facilityId ?? null,
    raw_content: row.rawContent ?? "",
    ai_summary: row.aiSummary ?? null,
    tags: JSON.stringify(parseJsonArray<string>(row.tagsJson)),
    needs_sync: row.needsSync ? 1 : 0,
    created_at: toIsoString(row.createdAt),
  };
}

function mapPgTask(row: typeof tasksWorkOrders.$inferSelect): WorkOrderTaskItem {
  return {
    id: row.id,
    organization_id: row.organizationId,
    created_at: toIsoString(row.createdAt),
    created_by: row.createdBy ?? null,
    assigned_to: row.assignedTo ?? null,
    assigned_to_role: row.assignedToRole ?? null,
    site_id: row.facilityId ?? null,
    category: row.category ?? null,
    priority: row.priority as WorkOrderTaskItem["priority"],
    title: row.title ?? null,
    description: row.description,
    status: row.status as WorkOrderTaskItem["status"],
    due_date: toNullableIsoString(row.dueDate),
    completed_at: toNullableIsoString(row.completedAt),
    linked_client_id: row.linkedClientId ?? null,
    linked_log_id: row.linkedLogId ?? null,
  };
}

function mapPgClientRow(row: typeof clients.$inferSelect): StoredClientRow {
  return {
    id: row.id,
    organization_id: row.organizationId,
    firstName: row.firstName,
    lastName: row.lastName,
    dob: row.dob ?? null,
    gender: row.gender ?? null,
    identity: row.identity ?? null,
    phone: row.phone ?? null,
    email: row.email ?? null,
    medical_issues: row.medicalIssues ?? null,
    addictions: row.addictions ?? null,
    medications: row.medications ?? null,
    hmis_id: row.hmisId ?? null,
    roi_status: row.roiStatus ?? "None",
    roi_url: row.roiUrl ?? null,
    tags: row.tags ?? null,
    image_url: row.imageUrl ?? null,
    animal_info: row.animalInfo ?? null,
    summary: row.summary ?? null,
    assigned_case_manager_id: row.assignedCaseManagerId ?? null,
    primary_facility_id: row.primaryFacilityId ?? null,
    status: row.status ?? "active",
    created_at: toNullableIsoString(row.createdAt),
  };
}

function mapPgInventoryRow(
  row: typeof inventoryItems.$inferSelect,
  locationName: string | null
): InventoryItemRecord {
  const quantity = Number(row.quantity ?? 0);
  const threshold =
    typeof row.lowStockLimit === "number" && Number.isFinite(row.lowStockLimit)
      ? row.lowStockLimit
      : row.minThreshold !== null && Number.isFinite(Number(row.minThreshold))
        ? Number(row.minThreshold)
        : 10;
  const tags = normalizeTags(parseJsonArray<string>(row.tagsJson));
  return {
    id: row.id,
    organization_id: row.organizationId,
    location_id: row.facilityId,
    facility_id: row.facilityId,
    location_name: locationName,
    category: row.category ?? "Facility",
    item_name: row.itemName,
    quantity,
    unit: row.unit ?? "pcs",
    min_threshold: threshold,
    low_stock_limit: threshold,
    is_low_stock: quantity <= threshold,
    qr_data: row.qrData ?? null,
    brought_by: row.broughtBy ?? null,
    brand: row.brand ?? null,
    sku_upc: row.skuUpc ?? null,
    unit_size: row.unitSize ?? null,
    storage_notes: row.storageNotes ?? null,
    description: row.description ?? null,
    tags,
    profile_source: normalizeProfileSource(row.profileSource),
    last_updated: toNullableIsoString(row.lastUpdated),
    updated_by: row.updatedBy ?? null,
  };
}

function mapPgPortalRequest(row: typeof portalRequests.$inferSelect): PortalRequestRow {
  return {
    id: row.id,
    organization_id: row.organizationId,
    user_id: row.userId,
    facility_id: row.facilityId ?? null,
    category: row.category,
    title: row.title,
    description: row.description,
    preferred_time: row.preferredTime ?? null,
    priority: row.priority,
    status: row.status,
    created_at: toIsoString(row.createdAt),
    updated_at: toIsoString(row.updatedAt),
  };
}

function mapPgPortalMessage(row: typeof portalMessages.$inferSelect): PortalMessageRow {
  return {
    id: row.id,
    organization_id: row.organizationId,
    user_id: row.userId,
    request_id: row.requestId ?? null,
    sender_type: row.senderType,
    sender_id: row.senderId ?? row.userId,
    subject: row.subject ?? null,
    body: row.body,
    created_at: toIsoString(row.createdAt),
  };
}

function mapPgPortalDocument(row: typeof portalDocuments.$inferSelect): PortalDocumentRow {
  return {
    id: row.id,
    organization_id: row.organizationId,
    user_id: row.userId,
    facility_id: row.facilityId ?? null,
    category: row.category,
    contains_phi: Boolean(row.containsPhi),
    file_name: row.fileName,
    mime_type: row.mimeType,
    file_size_bytes: Number(row.fileSizeBytes),
    storage_bucket: row.storageBucket,
    storage_key: row.storageKey,
    upload_status: row.uploadStatus,
    notes: row.notes ?? null,
    created_at: toIsoString(row.createdAt),
  };
}

// ============================================================================
// PostgreSQL OperationalStore Implementation (RLS-Enforced, Sequential Tx)
// ============================================================================

export function createPostgresOperationalStore(pgDb: PostgresDb): OperationalStore {
  async function verifyFacilityInTx(
    exec: PostgresDb,
    authContext: AuthenticatedContext,
    facilityId: string | null | undefined
  ): Promise<FacilityAccessCheckResult> {
    if (!facilityId) {
      return { ok: true, facilityId: null };
    }
    if (!isValidUuid(facilityId)) {
      if (!authContext.isOrgWide) {
        return {
          ok: false,
          status: 403,
          code: "FORBIDDEN_FACILITY",
          error: "Access denied for the requested facility.",
        };
      }
      return {
        ok: false,
        status: 404,
        code: "FACILITY_NOT_FOUND",
        error: "Requested facility was not found.",
      };
    }

    const rows = await exec
      .select({ id: facilities.id, organizationId: facilities.organizationId })
      .from(facilities)
      .where(
        and(
          eq(facilities.id, facilityId),
          eq(facilities.organizationId, authContext.organizationId)
        )
      )
      .limit(1);

    const loc = rows[0];
    if (!loc) {
      if (!authContext.isOrgWide) {
        return {
          ok: false,
          status: 403,
          code: "FORBIDDEN_FACILITY",
          error: "Access denied for the requested facility.",
        };
      }
      return {
        ok: false,
        status: 404,
        code: "FACILITY_NOT_FOUND",
        error: "Requested facility was not found.",
      };
    }

    if (!authContext.isOrgWide && !authContext.facilityIds.includes(loc.id)) {
      return {
        ok: false,
        status: 403,
        code: "FORBIDDEN_FACILITY",
        error: "Access denied: you are not assigned to this facility.",
      };
    }

    return { ok: true, facilityId: loc.id };
  }

  async function assertInventoryFacilityInTx(
    exec: PostgresDb,
    authContext: AuthenticatedContext,
    facilityId: string
  ): Promise<void> {
    const check = await verifyFacilityInTx(exec, authContext, facilityId);
    if (!check.ok) {
      throw new InventoryServiceError(
        check.status ?? 403,
        check.code ?? "FORBIDDEN_FACILITY",
        check.error ?? "Access denied for the requested facility."
      );
    }
  }

  async function hydrateRoomInTx(
    exec: PostgresDb,
    roomRow: typeof rooms.$inferSelect
  ): Promise<FacilityRoom> {
    const rosterRows = await exec
      .select({
        rosterId: clientRoster.id,
        clientId: clientRoster.clientId,
        checkInDate: clientRoster.checkInDate,
        firstName: clients.firstName,
        lastName: clients.lastName,
      })
      .from(clientRoster)
      .leftJoin(
        clients,
        and(
          eq(clientRoster.clientId, clients.id),
          eq(clients.organizationId, roomRow.organizationId)
        )
      )
      .where(
        and(
          eq(clientRoster.roomId, roomRow.id),
          eq(clientRoster.organizationId, roomRow.organizationId),
          isNull(clientRoster.checkOutDate)
        )
      )
      .orderBy(asc(clientRoster.checkInDate));

    const occupants: RoomOccupant[] = rosterRows.map((row) => ({
      roster_id: row.rosterId,
      client_id: row.clientId ?? null,
      client_name: formatPersonName(row.firstName, row.lastName),
      check_in_date: toIsoString(row.checkInDate),
    }));

    const capacity = Math.max(1, Number(roomRow.capacity) || 1);
    const occupiedBeds = occupants.length;
    const status = computeRoomStatus(roomRow.status, occupiedBeds, capacity);
    const availableBeds =
      status === "maintenance" ? 0 : Math.max(0, capacity - occupiedBeds);

    return {
      id: roomRow.id,
      organization_id: roomRow.organizationId,
      location_id: roomRow.facilityId,
      room_number: roomRow.roomNumber,
      capacity,
      occupied_beds: occupiedBeds,
      current_occupancy: occupiedBeds,
      available_beds: availableBeds,
      status,
      occupants,
    };
  }

  async function syncRoomStatusInTx(
    exec: PostgresDb,
    roomId: string,
    organizationId: string
  ): Promise<void> {
    if (!isValidUuid(roomId)) return;
    const roomRows = await exec
      .select()
      .from(rooms)
      .where(and(eq(rooms.id, roomId), eq(rooms.organizationId, organizationId)))
      .limit(1);
    const room = roomRows[0];
    if (!room) return;

    const activeRows = await exec
      .select({ id: clientRoster.id })
      .from(clientRoster)
      .where(
        and(
          eq(clientRoster.roomId, room.id),
          eq(clientRoster.organizationId, organizationId),
          isNull(clientRoster.checkOutDate)
        )
      );

    const nextStatus = computeRoomStatus(
      room.status,
      activeRows.length,
      Math.max(1, Number(room.capacity) || 1)
    );
    await exec
      .update(rooms)
      .set({ status: nextStatus, updatedAt: new Date() })
      .where(and(eq(rooms.id, room.id), eq(rooms.organizationId, organizationId)));
  }

  async function fetchMaintenanceByIdInTx(
    exec: PostgresDb,
    requestId: string,
    organizationId: string
  ): Promise<MaintenanceRequestItem | null> {
    const rows = await exec
      .select({
        id: maintenanceRequests.id,
        organizationId: maintenanceRequests.organizationId,
        facilityId: maintenanceRequests.facilityId,
        facilityName: facilities.name,
        roomId: maintenanceRequests.roomId,
        roomNumber: rooms.roomNumber,
        requesterId: maintenanceRequests.requesterId,
        firstName: users.firstName,
        lastName: users.lastName,
        description: maintenanceRequests.description,
        status: maintenanceRequests.status,
        priority: maintenanceRequests.priority,
        createdAt: maintenanceRequests.createdAt,
      })
      .from(maintenanceRequests)
      .leftJoin(users, eq(maintenanceRequests.requesterId, users.id))
      .leftJoin(
        facilities,
        and(
          eq(maintenanceRequests.facilityId, facilities.id),
          eq(facilities.organizationId, maintenanceRequests.organizationId)
        )
      )
      .leftJoin(
        rooms,
        and(
          eq(maintenanceRequests.roomId, rooms.id),
          eq(rooms.organizationId, maintenanceRequests.organizationId)
        )
      )
      .where(
        and(
          eq(maintenanceRequests.id, requestId),
          eq(maintenanceRequests.organizationId, organizationId)
        )
      )
      .limit(1);

    const row = rows[0];
    if (!row) return null;

    return {
      id: row.id,
      organization_id: row.organizationId,
      location_id: row.facilityId,
      location_name: row.facilityName ?? null,
      room_id: row.roomId ?? null,
      room_number: row.roomNumber ?? null,
      requester_id: row.requesterId ?? "",
      firstName: row.firstName ?? null,
      lastName: row.lastName ?? null,
      description: row.description,
      issue_description: row.description,
      status: (row.status || "Open") as MaintenanceStatus,
      priority: (row.priority || "Medium") as MaintenancePriority,
      created_at: toIsoString(row.createdAt),
    };
  }

  async function hydrateSosAlertInTx(
    exec: PostgresDb,
    row: typeof sosAlerts.$inferSelect
  ): Promise<StoredSosIncidentRow> {
    let facilityName: string | null = null;
    if (row.facilityId) {
      const facRows = await exec
        .select({ name: facilities.name })
        .from(facilities)
        .where(
          and(
            eq(facilities.id, row.facilityId),
            eq(facilities.organizationId, row.organizationId)
          )
        )
        .limit(1);
      facilityName = facRows[0]?.name ?? null;
    }

    const userIds = Array.from(
      new Set(
        [row.triggeredBy, row.acknowledgedBy, row.resolvedBy].filter(
          (v): v is string => Boolean(v && isValidUuid(v))
        )
      )
    );

    const userMap = new Map<
      string,
      { firstName: string | null; lastName: string | null; email: string }
    >();
    if (userIds.length > 0) {
      const userRows = await exec
        .select({
          id: users.id,
          firstName: users.firstName,
          lastName: users.lastName,
          email: users.email,
        })
        .from(users)
        .where(inArray(users.id, userIds));
      for (const u of userRows) {
        userMap.set(u.id, u);
      }
    }

    const triggeredUser = row.triggeredBy ? userMap.get(row.triggeredBy) : undefined;
    const ackUser = row.acknowledgedBy ? userMap.get(row.acknowledgedBy) : undefined;
    const resolvedUser = row.resolvedBy ? userMap.get(row.resolvedBy) : undefined;
    const receipts = parseJsonArray<Record<string, unknown>>(row.deliveryReceiptsJson);

    return {
      id: row.id,
      organization_id: row.organizationId,
      facility_id: row.facilityId ?? null,
      site_id: row.facilityId ?? null,
      facility_name: facilityName,
      reported_by: row.triggeredBy ?? null,
      triggered_by: row.triggeredBy ?? "",
      reported_first_name: triggeredUser?.firstName ?? null,
      reported_last_name: triggeredUser?.lastName ?? null,
      reported_email: triggeredUser?.email ?? null,
      severity: row.severity,
      location_note: row.locationDescription ?? null,
      location_description: row.locationDescription ?? null,
      description: row.description ?? null,
      status: row.status,
      lifecycle_status: row.status,
      triggered_at: toIsoString(row.triggeredAt),
      acknowledged_by: row.acknowledgedBy ?? null,
      acknowledged_first_name: ackUser?.firstName ?? null,
      acknowledged_last_name: ackUser?.lastName ?? null,
      acknowledged_email: ackUser?.email ?? null,
      acknowledged_at: toNullableIsoString(row.acknowledgedAt),
      acknowledgment_note: row.acknowledgmentNote ?? null,
      resolved_by: row.resolvedBy ?? null,
      resolved_first_name: resolvedUser?.firstName ?? null,
      resolved_last_name: resolvedUser?.lastName ?? null,
      resolved_email: resolvedUser?.email ?? null,
      resolved_at: toNullableIsoString(row.resolvedAt),
      resolution_notes: row.responseNotes ?? null,
      response_notes: row.responseNotes ?? null,
      delivery_status: row.deliveryStatus,
      delivery_receipts_json: JSON.stringify(receipts),
      delivery_warning: row.deliveryWarning ?? null,
    };
  }

  async function getInventoryItemInTx(
    exec: PostgresDb,
    authContext: AuthenticatedContext,
    itemId: string
  ): Promise<InventoryItemRecord> {
    if (!isValidUuid(itemId)) {
      throw new InventoryServiceError(404, "NOT_FOUND", "Inventory item not found");
    }

    const rows = await exec
      .select({
        item: inventoryItems,
        facilityName: facilities.name,
      })
      .from(inventoryItems)
      .leftJoin(
        facilities,
        and(
          eq(inventoryItems.facilityId, facilities.id),
          eq(facilities.organizationId, inventoryItems.organizationId)
        )
      )
      .where(
        and(
          eq(inventoryItems.id, itemId),
          eq(inventoryItems.organizationId, authContext.organizationId)
        )
      )
      .limit(1);

    const found = rows[0];
    if (!found) {
      throw new InventoryServiceError(404, "NOT_FOUND", "Inventory item not found");
    }

    if (found.item.facilityId) {
      await assertInventoryFacilityInTx(exec, authContext, found.item.facilityId);
    }

    return mapPgInventoryRow(found.item, found.facilityName ?? null);
  }

  async function assignClientToCaseloadInTx(
    exec: PostgresDb,
    input: AssignCaseloadInput
  ): Promise<string> {
    const roleInCase = input.roleInCase || "primary";

    if (input.replacePrimary && roleInCase === "primary") {
      await exec
        .update(caseAssignments)
        .set({ active: false, unassignedAt: new Date() })
        .where(
          and(
            eq(caseAssignments.organizationId, input.organizationId),
            eq(caseAssignments.clientId, input.clientId),
            eq(caseAssignments.roleInCase, "primary"),
            eq(caseAssignments.active, true)
          )
        );
    }

    const existing = await exec
      .select({ id: caseAssignments.id })
      .from(caseAssignments)
      .where(
        and(
          eq(caseAssignments.organizationId, input.organizationId),
          eq(caseAssignments.clientId, input.clientId),
          eq(caseAssignments.staffUserId, input.staffUserId),
          eq(caseAssignments.active, true)
        )
      )
      .limit(1);

    let assignmentId: string;
    if (existing[0]) {
      assignmentId = existing[0].id;
    } else {
      assignmentId = crypto.randomUUID();
      await exec.insert(caseAssignments).values({
        id: assignmentId,
        organizationId: input.organizationId,
        clientId: input.clientId,
        staffUserId: input.staffUserId,
        facilityId:
          input.facilityId && isValidUuid(input.facilityId) ? input.facilityId : null,
        roleInCase,
        active: true,
        assignedBy: isValidUuid(input.assignedBy) ? input.assignedBy : null,
      });
    }

    if (roleInCase === "primary") {
      await exec
        .update(clients)
        .set({
          assignedCaseManagerId: input.staffUserId,
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(clients.id, input.clientId),
            eq(clients.organizationId, input.organizationId)
          )
        );
    }

    return assignmentId;
  }

  async function getAllowedClientIdsForStaffInTx(
    exec: PostgresDb,
    organizationId: string,
    staffUserId: string
  ): Promise<Set<string>> {
    const allowed = new Set<string>();
    if (!isValidUuid(staffUserId)) return allowed;

    const assignedRows = await exec
      .select({ clientId: caseAssignments.clientId })
      .from(caseAssignments)
      .where(
        and(
          eq(caseAssignments.organizationId, organizationId),
          eq(caseAssignments.staffUserId, staffUserId),
          eq(caseAssignments.active, true)
        )
      );
    for (const a of assignedRows) {
      allowed.add(a.clientId);
    }

    const cmClients = await exec
      .select({ id: clients.id })
      .from(clients)
      .where(
        and(
          eq(clients.organizationId, organizationId),
          eq(clients.assignedCaseManagerId, staffUserId)
        )
      );
    for (const c of cmClients) {
      allowed.add(c.id);
    }

    return allowed;
  }

  return {
    backend: "postgres",
    sqliteDb: null,

    async verifyFacilityAccess(
      authContext: AuthenticatedContext,
      facilityId: string | null | undefined
    ): Promise<FacilityAccessCheckResult> {
      if (!facilityId) {
        return { ok: true, facilityId: null };
      }
      return withTenantContext(
        authContext.organizationId,
        async (tx) => verifyFacilityInTx(asPgTx(tx), authContext, facilityId),
        asTenantCapable(pgDb)
      );
    },

    async getOrganizationSettingsJson(organizationId: string): Promise<string | null> {
      if (!isValidUuid(organizationId)) return null;
      return withTenantContext(
        organizationId,
        async (tx) => {
          const exec = asPgTx(tx);
          const rows = await exec
            .select({ settingsJson: organizations.settingsJson })
            .from(organizations)
            .where(eq(organizations.id, organizationId))
            .limit(1);
          const settings = rows[0]?.settingsJson;
          if (!settings) return null;
          return typeof settings === "string" ? settings : JSON.stringify(settings);
        },
        asTenantCapable(pgDb)
      );
    },

    async getOrganizationUserById(organizationId: string, userId: string) {
      if (!isValidUuid(organizationId) || !isValidUuid(userId)) {
        return { exists: false, inOrganization: false, user: null };
      }

      return withTenantContext(
        organizationId,
        async (tx) => {
          const exec = asPgTx(tx);
          const rows = await exec
            .select({
              id: users.id,
              email: users.email,
              firstName: users.firstName,
              lastName: users.lastName,
              organizationId: organizationMemberships.organizationId,
            })
            .from(organizationMemberships)
            .innerJoin(users, eq(organizationMemberships.userId, users.id))
            .where(
              and(
                eq(organizationMemberships.organizationId, organizationId),
                eq(organizationMemberships.userId, userId)
              )
            )
            .limit(1);

          const found = rows[0];
          if (!found) {
            return { exists: false, inOrganization: false, user: null };
          }
          const summary: OrgUserSummary = {
            id: found.id,
            organization_id: found.organizationId,
            firstName: found.firstName ?? null,
            lastName: found.lastName ?? null,
            email: found.email,
          };
          return { exists: true, inOrganization: true, user: summary };
        },
        asTenantCapable(pgDb)
      );
    },

    async getFacilityName(organizationId: string, facilityId: string): Promise<string | null> {
      if (!isValidUuid(organizationId) || !isValidUuid(facilityId)) return null;
      return withTenantContext(
        organizationId,
        async (tx) => {
          const exec = asPgTx(tx);
          const rows = await exec
            .select({ name: facilities.name })
            .from(facilities)
            .where(
              and(
                eq(facilities.id, facilityId),
                eq(facilities.organizationId, organizationId)
              )
            )
            .limit(1);
          return rows[0]?.name ?? null;
        },
        asTenantCapable(pgDb)
      );
    },

    // ========================================================================
    // Operations & HR
    // ========================================================================

    async commitActionPlan(input: CommitActionPlanInput): Promise<CommitActionPlanResult> {
      return withTenantContext(
        input.organizationId,
        async (tx) => {
          const exec = asPgTx(tx);
          const logId = crypto.randomUUID();
          const facilityId = input.siteId && isValidUuid(input.siteId) ? input.siteId : null;
          const userId = isValidUuid(input.userId) ? input.userId : null;

          const insertedLogs = await exec
            .insert(activityLogs)
            .values({
              id: logId,
              organizationId: input.organizationId,
              facilityId,
              userId,
              rawContent: input.rawContent,
              aiSummary: input.summary,
              tagsJson: input.tags ?? [],
              needsSync: false,
            })
            .returning();

          const taskIds: string[] = [];
          const createdTasks: WorkOrderTaskItem[] = [];
          for (const task of input.tasks ?? []) {
            const insertedTasks = await exec
              .insert(tasksWorkOrders)
              .values({
                id: task.id,
                organizationId: input.organizationId,
                facilityId,
                createdBy: userId,
                assignedTo:
                  task.assigned_to && isValidUuid(task.assigned_to) ? task.assigned_to : null,
                assignedToRole: task.assigned_to_role || "Facilities",
                category: task.category ?? null,
                priority: task.priority,
                title: task.title ?? null,
                description: task.description,
                status: "Open",
                dueDate: parseOptionalDate(task.due_date),
                linkedLogId: logId,
              })
              .returning();
            taskIds.push(task.id);
            if (insertedTasks[0]) {
              createdTasks.push(mapPgTask(insertedTasks[0]));
            }
          }

          return {
            logId,
            log: mapPgActivityLog(insertedLogs[0]),
            tasks: createdTasks,
            taskIds,
          };
        },
        asTenantCapable(pgDb)
      );
    },

    async listHrStaff(
      organizationId: string,
      options: ListHrStaffOptions
    ): Promise<HrStaffMember[]> {
      return withTenantContext(
        organizationId,
        async (tx) => {
          const exec = asPgTx(tx);

          const memberships = await exec
            .select({
              membershipId: organizationMemberships.id,
              userId: users.id,
              email: users.email,
              firstName: users.firstName,
              lastName: users.lastName,
              userStatus: users.status,
              membershipStatus: organizationMemberships.status,
              primaryRoleId: roleDefinitions.id,
              primaryRoleKey: roleDefinitions.key,
              primaryRoleName: roleDefinitions.name,
            })
            .from(organizationMemberships)
            .innerJoin(users, eq(organizationMemberships.userId, users.id))
            .leftJoin(roleDefinitions, eq(organizationMemberships.roleId, roleDefinitions.id))
            .where(eq(organizationMemberships.organizationId, organizationId));

          if (memberships.length === 0) {
            return [];
          }

          const membershipIds = memberships.map((m) => m.membershipId);

          const extraRoles = await exec
            .select({
              membershipId: membershipRoles.membershipId,
              roleId: roleDefinitions.id,
              roleKey: roleDefinitions.key,
              roleName: roleDefinitions.name,
            })
            .from(membershipRoles)
            .innerJoin(roleDefinitions, eq(membershipRoles.roleId, roleDefinitions.id))
            .where(
              and(
                eq(membershipRoles.organizationId, organizationId),
                inArray(membershipRoles.membershipId, membershipIds)
              )
            );

          const facAssigns = await exec
            .select({
              membershipId: facilityAssignments.membershipId,
              facilityId: facilities.id,
              facilityName: facilities.name,
              roleId: facilityAssignments.roleId,
            })
            .from(facilityAssignments)
            .innerJoin(
              facilities,
              and(
                eq(facilityAssignments.facilityId, facilities.id),
                eq(facilities.organizationId, organizationId)
              )
            )
            .where(
              and(
                eq(facilityAssignments.organizationId, organizationId),
                inArray(facilityAssignments.membershipId, membershipIds)
              )
            );

          const roleLookup = new Map<string, { key: string; name: string }>();
          for (const m of memberships) {
            if (m.primaryRoleId && m.primaryRoleKey) {
              roleLookup.set(m.primaryRoleId, {
                key: m.primaryRoleKey,
                name: m.primaryRoleName ?? m.primaryRoleKey,
              });
            }
          }
          for (const er of extraRoles) {
            roleLookup.set(er.roleId, { key: er.roleKey, name: er.roleName });
          }

          const assignsByMembership = new Map<string, HrStaffAssignment[]>();
          for (const fa of facAssigns) {
            const list = assignsByMembership.get(fa.membershipId) ?? [];
            const roleInfo = fa.roleId ? roleLookup.get(fa.roleId) : undefined;
            const membership = memberships.find((m) => m.membershipId === fa.membershipId);
            const resolvedRoleId = roleInfo?.key ?? membership?.primaryRoleKey ?? "case_manager";
            const resolvedRoleName =
              roleInfo?.name ?? membership?.primaryRoleName ?? resolvedRoleId;

            if (
              !list.some(
                (a) => a.role_id === resolvedRoleId && a.location_id === fa.facilityId
              )
            ) {
              list.push({
                role_id: resolvedRoleId,
                role_name: resolvedRoleName,
                location_id: fa.facilityId,
                location_name: fa.facilityName,
              });
            }
            assignsByMembership.set(fa.membershipId, list);
          }

          let staffList: HrStaffMember[] = memberships
            .map((m) => {
              const assignments = assignsByMembership.get(m.membershipId) ?? [];
              const primary = assignments[0] ?? null;
              const status = toHrUserStatus(
                m.membershipStatus !== "active" ? m.membershipStatus : m.userStatus
              );
              return {
                id: m.userId,
                organization_id: organizationId,
                email: m.email,
                firstName: m.firstName ?? null,
                lastName: m.lastName ?? null,
                status,
                role_id: primary?.role_id ?? m.primaryRoleKey ?? null,
                role_name: primary?.role_name ?? m.primaryRoleName ?? null,
                location_id: primary?.location_id ?? null,
                location_name: primary?.location_name ?? null,
                assignments,
              };
            })
            .sort((a, b) => {
              const aLast = (a.lastName || a.email).toLowerCase();
              const bLast = (b.lastName || b.email).toLowerCase();
              if (aLast !== bLast) return aLast.localeCompare(bLast);
              return (a.firstName || "")
                .toLowerCase()
                .localeCompare((b.firstName || "").toLowerCase());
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
        asTenantCapable(pgDb)
      );
    },

    async listActivityLogs(
      organizationId: string,
      options: ListLogsOptions
    ): Promise<ActivityLogItem[]> {
      return withTenantContext(
        organizationId,
        async (tx) => {
          const exec = asPgTx(tx);
          const conditions = [eq(activityLogs.organizationId, organizationId)];

          if (options.siteId) {
            if (!isValidUuid(options.siteId)) return [];
            conditions.push(eq(activityLogs.facilityId, options.siteId));
          } else if (!options.isOrgWide) {
            const validFacilities = (options.facilityIds ?? []).filter(isValidUuid);
            if (validFacilities.length === 0) return [];
            conditions.push(inArray(activityLogs.facilityId, validFacilities));
          }

          const rows = await exec
            .select()
            .from(activityLogs)
            .where(and(...conditions))
            .orderBy(desc(activityLogs.createdAt))
            .limit(options.limit);

          return rows.map(mapPgActivityLog);
        },
        asTenantCapable(pgDb)
      );
    },

    async listTasks(
      organizationId: string,
      options: ListTasksOptions
    ): Promise<WorkOrderTaskItem[]> {
      return withTenantContext(
        organizationId,
        async (tx) => {
          const exec = asPgTx(tx);
          const conditions = [eq(tasksWorkOrders.organizationId, organizationId)];

          if (options.siteId) {
            if (!isValidUuid(options.siteId)) return [];
            conditions.push(eq(tasksWorkOrders.facilityId, options.siteId));
          } else if (!options.isOrgWide) {
            const validFacilities = (options.facilityIds ?? []).filter(isValidUuid);
            if (validFacilities.length === 0) return [];
            conditions.push(inArray(tasksWorkOrders.facilityId, validFacilities));
          }

          if (options.status) {
            conditions.push(eq(tasksWorkOrders.status, options.status));
          }
          if (options.assignedToRole) {
            conditions.push(eq(tasksWorkOrders.assignedToRole, options.assignedToRole));
          }

          const rows = await exec
            .select()
            .from(tasksWorkOrders)
            .where(and(...conditions))
            .orderBy(desc(tasksWorkOrders.createdAt))
            .limit(options.limit);

          return rows.map(mapPgTask);
        },
        asTenantCapable(pgDb)
      );
    },

    // ========================================================================
    // Facilities / Occupancy / Maintenance
    // ========================================================================

    async listFacilityRooms(organizationId: string, facilityId: string): Promise<FacilityRoom[]> {
      if (!isValidUuid(facilityId)) return [];
      return withTenantContext(
        organizationId,
        async (tx) => {
          const exec = asPgTx(tx);
          const roomRows = await exec
            .select()
            .from(rooms)
            .where(
              and(
                eq(rooms.facilityId, facilityId),
                eq(rooms.organizationId, organizationId)
              )
            )
            .orderBy(asc(rooms.roomNumber));

          const hydrated: FacilityRoom[] = [];
          for (const row of roomRows) {
            hydrated.push(await hydrateRoomInTx(exec, row));
          }
          return hydrated;
        },
        asTenantCapable(pgDb)
      );
    },

    async createRoom(input: CreateRoomInput): Promise<FacilityRoom> {
      return withTenantContext(
        input.organizationId,
        async (tx) => {
          const exec = asPgTx(tx);
          const inserted = await exec
            .insert(rooms)
            .values({
              id: input.id,
              organizationId: input.organizationId,
              facilityId: input.locationId,
              roomNumber: input.roomNumber,
              capacity: input.capacity,
              status: input.status,
            })
            .returning();

          const created = inserted[0];
          if (!created) {
            throw new OperationalStoreError(500, "ROOM_CREATE_ERROR", "Failed to create room.");
          }
          return hydrateRoomInTx(exec, created);
        },
        asTenantCapable(pgDb)
      );
    },

    async checkInRoom(input: CheckInRoomInput): Promise<CheckInRoomResult> {
      if (!isValidUuid(input.roomId)) {
        throw new OperationalStoreError(404, "NOT_FOUND", "Room not found");
      }

      return withTenantContext(
        input.organizationId,
        async (tx) => {
          const exec = asPgTx(tx);
          const roomRows = await exec
            .select()
            .from(rooms)
            .where(
              and(
                eq(rooms.id, input.roomId),
                eq(rooms.organizationId, input.organizationId)
              )
            )
            .limit(1);

          const room = roomRows[0];
          if (!room) {
            throw new OperationalStoreError(404, "NOT_FOUND", "Room not found");
          }

          const facilityCheck = await verifyFacilityInTx(exec, input.authContext, room.facilityId);
          if (!facilityCheck.ok) {
            throw new OperationalStoreError(
              facilityCheck.status ?? 403,
              facilityCheck.code ?? "FORBIDDEN_FACILITY",
              facilityCheck.error ?? "Access denied for the requested facility."
            );
          }

          if (
            typeof room.status === "string" &&
            room.status.trim().toLowerCase() === "maintenance"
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
            if (!isValidUuid(normalizedClientId)) {
              throw new OperationalStoreError(404, "CLIENT_NOT_FOUND", "Client not found");
            }
            const clientRows = await exec
              .select({ id: clients.id })
              .from(clients)
              .where(
                and(
                  eq(clients.id, normalizedClientId),
                  eq(clients.organizationId, input.organizationId)
                )
              )
              .limit(1);

            if (!clientRows[0]) {
              throw new OperationalStoreError(404, "CLIENT_NOT_FOUND", "Client not found");
            }

            const existingActive = await exec
              .select({ id: clientRoster.id, roomId: clientRoster.roomId })
              .from(clientRoster)
              .where(
                and(
                  eq(clientRoster.organizationId, input.organizationId),
                  eq(clientRoster.clientId, normalizedClientId),
                  isNull(clientRoster.checkOutDate)
                )
              )
              .limit(1);

            if (existingActive[0]) {
              if (existingActive[0].roomId === room.id) {
                throw new OperationalStoreError(
                  409,
                  "CLIENT_ALREADY_CHECKED_IN",
                  "Client is already checked into this room."
                );
              }
              previousRoomId = existingActive[0].roomId ?? null;
            }
          }

          const activeRoster = await exec
            .select({ id: clientRoster.id })
            .from(clientRoster)
            .where(
              and(
                eq(clientRoster.roomId, room.id),
                eq(clientRoster.organizationId, input.organizationId),
                isNull(clientRoster.checkOutDate)
              )
            );

          const currentOccupied = activeRoster.length;
          const capacity = Math.max(1, Number(room.capacity) || 1);
          const requestedBeds = normalizedClientId ? 1 : input.beds;

          if (currentOccupied + requestedBeds > capacity) {
            throw new OperationalStoreError(
              409,
              "ROOM_AT_CAPACITY",
              `Room ${room.roomNumber} cannot accept ${requestedBeds} additional bed(s): ${currentOccupied}/${capacity} beds occupied.`,
              {
                capacity,
                occupied_beds: currentOccupied,
                available_beds: Math.max(0, capacity - currentOccupied),
              }
            );
          }

          if (normalizedClientId && previousRoomId) {
            await exec
              .update(clientRoster)
              .set({ checkOutDate: new Date() })
              .where(
                and(
                  eq(clientRoster.clientId, normalizedClientId),
                  eq(clientRoster.organizationId, input.organizationId),
                  isNull(clientRoster.checkOutDate)
                )
              );
            await syncRoomStatusInTx(exec, previousRoomId, input.organizationId);
          }

          const rosterIds: string[] = [];
          for (let i = 0; i < requestedBeds; i += 1) {
            const rosterId = crypto.randomUUID();
            await exec.insert(clientRoster).values({
              id: rosterId,
              organizationId: input.organizationId,
              clientId: normalizedClientId,
              facilityId: room.facilityId,
              roomId: room.id,
            });
            rosterIds.push(rosterId);
          }

          const nextOccupied = currentOccupied + requestedBeds;
          const nextStatus = computeRoomStatus(room.status, nextOccupied, capacity);
          await exec
            .update(rooms)
            .set({ status: nextStatus, updatedAt: new Date() })
            .where(
              and(
                eq(rooms.id, room.id),
                eq(rooms.organizationId, input.organizationId)
              )
            );

          const hydratedRoom = await hydrateRoomInTx(exec, { ...room, status: nextStatus });
          return {
            rosterIds,
            room: hydratedRoom,
            previousRoomId,
            requestedBeds,
            normalizedClientId,
          };
        },
        asTenantCapable(pgDb)
      );
    },

    async checkOutRoom(input: CheckOutRoomInput): Promise<CheckOutRoomResult> {
      if (!isValidUuid(input.roomId)) {
        throw new OperationalStoreError(404, "NOT_FOUND", "Room not found");
      }

      return withTenantContext(
        input.organizationId,
        async (tx) => {
          const exec = asPgTx(tx);
          const roomRows = await exec
            .select()
            .from(rooms)
            .where(
              and(
                eq(rooms.id, input.roomId),
                eq(rooms.organizationId, input.organizationId)
              )
            )
            .limit(1);

          const room = roomRows[0];
          if (!room) {
            throw new OperationalStoreError(404, "NOT_FOUND", "Room not found");
          }

          const facilityCheck = await verifyFacilityInTx(exec, input.authContext, room.facilityId);
          if (!facilityCheck.ok) {
            throw new OperationalStoreError(
              facilityCheck.status ?? 403,
              facilityCheck.code ?? "FORBIDDEN_FACILITY",
              facilityCheck.error ?? "Access denied for the requested facility."
            );
          }

          const activeRows = await exec
            .select({ id: clientRoster.id, clientId: clientRoster.clientId })
            .from(clientRoster)
            .where(
              and(
                eq(clientRoster.roomId, room.id),
                eq(clientRoster.organizationId, input.organizationId),
                isNull(clientRoster.checkOutDate)
              )
            )
            .orderBy(asc(clientRoster.checkInDate));

          if (activeRows.length === 0) {
            throw new OperationalStoreError(
              409,
              "ROOM_EMPTY",
              `Room ${room.roomNumber} has no occupied beds to check out.`,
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
            const matches = activeRows.filter((r) => r.clientId === normalizedClientId);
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

          let checkedOutCount = 0;
          const now = new Date();
          for (const rosterId of targetIds) {
            const updated = await exec
              .update(clientRoster)
              .set({ checkOutDate: now })
              .where(
                and(
                  eq(clientRoster.id, rosterId),
                  eq(clientRoster.roomId, room.id),
                  eq(clientRoster.organizationId, input.organizationId),
                  isNull(clientRoster.checkOutDate)
                )
              )
              .returning({ id: clientRoster.id });
            checkedOutCount += updated.length;
          }

          const remainingRows = await exec
            .select({ id: clientRoster.id })
            .from(clientRoster)
            .where(
              and(
                eq(clientRoster.roomId, room.id),
                eq(clientRoster.organizationId, input.organizationId),
                isNull(clientRoster.checkOutDate)
              )
            );

          const remainingOccupied = remainingRows.length;
          const capacity = Math.max(1, Number(room.capacity) || 1);
          const nextStatus = computeRoomStatus(room.status, remainingOccupied, capacity);

          await exec
            .update(rooms)
            .set({ status: nextStatus, updatedAt: new Date() })
            .where(
              and(
                eq(rooms.id, room.id),
                eq(rooms.organizationId, input.organizationId)
              )
            );

          const hydratedRoom = await hydrateRoomInTx(exec, { ...room, status: nextStatus });
          return {
            checkedOutCount,
            checkedOutRosterIds: targetIds,
            room: hydratedRoom,
          };
        },
        asTenantCapable(pgDb)
      );
    },

    async updateRoomStatus(input: UpdateRoomStatusInput): Promise<FacilityRoom> {
      if (!isValidUuid(input.roomId)) {
        throw new OperationalStoreError(404, "NOT_FOUND", "Room not found");
      }

      return withTenantContext(
        input.organizationId,
        async (tx) => {
          const exec = asPgTx(tx);
          const roomRows = await exec
            .select()
            .from(rooms)
            .where(
              and(
                eq(rooms.id, input.roomId),
                eq(rooms.organizationId, input.organizationId)
              )
            )
            .limit(1);

          const room = roomRows[0];
          if (!room) {
            throw new OperationalStoreError(404, "NOT_FOUND", "Room not found");
          }

          const facilityCheck = await verifyFacilityInTx(exec, input.authContext, room.facilityId);
          if (!facilityCheck.ok) {
            throw new OperationalStoreError(
              facilityCheck.status ?? 403,
              facilityCheck.code ?? "FORBIDDEN_FACILITY",
              facilityCheck.error ?? "Access denied for the requested facility."
            );
          }

          const activeRows = await exec
            .select({ id: clientRoster.id })
            .from(clientRoster)
            .where(
              and(
                eq(clientRoster.roomId, room.id),
                eq(clientRoster.organizationId, input.organizationId),
                isNull(clientRoster.checkOutDate)
              )
            );
          const occupiedBeds = activeRows.length;

          if (input.status === "maintenance" && occupiedBeds > 0) {
            throw new OperationalStoreError(
              409,
              "ROOM_OCCUPIED",
              "Cannot place an occupied room into maintenance; check out occupants first."
            );
          }

          const nextStatus = computeRoomStatus(
            input.status,
            occupiedBeds,
            Math.max(1, Number(room.capacity) || 1)
          );

          await exec
            .update(rooms)
            .set({ status: nextStatus, updatedAt: new Date() })
            .where(
              and(
                eq(rooms.id, room.id),
                eq(rooms.organizationId, input.organizationId)
              )
            );

          return hydrateRoomInTx(exec, { ...room, status: nextStatus });
        },
        asTenantCapable(pgDb)
      );
    },

    async listMaintenanceRequests(
      organizationId: string,
      options: ListMaintenanceOptions
    ): Promise<MaintenanceRequestItem[]> {
      return withTenantContext(
        organizationId,
        async (tx) => {
          const exec = asPgTx(tx);
          const conditions = [eq(maintenanceRequests.organizationId, organizationId)];

          if (options.locationId) {
            if (!isValidUuid(options.locationId)) return [];
            conditions.push(eq(maintenanceRequests.facilityId, options.locationId));
          } else if (!options.isOrgWide) {
            const validFacilities = (options.facilityIds ?? []).filter(isValidUuid);
            if (validFacilities.length === 0) return [];
            conditions.push(inArray(maintenanceRequests.facilityId, validFacilities));
          }

          if (options.status) {
            conditions.push(eq(maintenanceRequests.status, options.status));
          }
          if (options.priority) {
            conditions.push(eq(maintenanceRequests.priority, options.priority));
          }

          const rows = await exec
            .select({
              id: maintenanceRequests.id,
              organizationId: maintenanceRequests.organizationId,
              facilityId: maintenanceRequests.facilityId,
              facilityName: facilities.name,
              roomId: maintenanceRequests.roomId,
              roomNumber: rooms.roomNumber,
              requesterId: maintenanceRequests.requesterId,
              firstName: users.firstName,
              lastName: users.lastName,
              description: maintenanceRequests.description,
              status: maintenanceRequests.status,
              priority: maintenanceRequests.priority,
              createdAt: maintenanceRequests.createdAt,
            })
            .from(maintenanceRequests)
            .leftJoin(users, eq(maintenanceRequests.requesterId, users.id))
            .leftJoin(
              facilities,
              and(
                eq(maintenanceRequests.facilityId, facilities.id),
                eq(facilities.organizationId, maintenanceRequests.organizationId)
              )
            )
            .leftJoin(
              rooms,
              and(
                eq(maintenanceRequests.roomId, rooms.id),
                eq(rooms.organizationId, maintenanceRequests.organizationId)
              )
            )
            .where(and(...conditions))
            .orderBy(desc(maintenanceRequests.createdAt));

          return rows.map((row) => ({
            id: row.id,
            organization_id: row.organizationId,
            location_id: row.facilityId,
            location_name: row.facilityName ?? null,
            room_id: row.roomId ?? null,
            room_number: row.roomNumber ?? null,
            requester_id: row.requesterId ?? "",
            firstName: row.firstName ?? null,
            lastName: row.lastName ?? null,
            description: row.description,
            issue_description: row.description,
            status: (row.status || "Open") as MaintenanceStatus,
            priority: (row.priority || "Medium") as MaintenancePriority,
            created_at: toIsoString(row.createdAt),
          }));
        },
        asTenantCapable(pgDb)
      );
    },

    async createMaintenanceRequest(
      input: CreateMaintenanceInput
    ): Promise<MaintenanceRequestItem> {
      return withTenantContext(
        input.organizationId,
        async (tx) => {
          const exec = asPgTx(tx);
          const normalizedRoomId =
            typeof input.roomId === "string" && input.roomId.trim().length > 0
              ? input.roomId.trim()
              : null;

          if (normalizedRoomId) {
            if (!isValidUuid(normalizedRoomId)) {
              throw new OperationalStoreError(
                404,
                "ROOM_NOT_FOUND",
                "Referenced room was not found."
              );
            }
            const roomRows = await exec
              .select({ id: rooms.id, facilityId: rooms.facilityId })
              .from(rooms)
              .where(
                and(
                  eq(rooms.id, normalizedRoomId),
                  eq(rooms.organizationId, input.organizationId)
                )
              )
              .limit(1);
            const roomRow = roomRows[0];
            if (!roomRow) {
              throw new OperationalStoreError(
                404,
                "ROOM_NOT_FOUND",
                "Referenced room was not found."
              );
            }
            if (roomRow.facilityId !== input.locationId) {
              throw new OperationalStoreError(
                400,
                "VALIDATION_ERROR",
                "Referenced room does not belong to the specified facility."
              );
            }
          }

          await exec.insert(maintenanceRequests).values({
            id: input.id,
            organizationId: input.organizationId,
            facilityId: input.locationId,
            roomId: normalizedRoomId,
            requesterId: isValidUuid(input.requesterId) ? input.requesterId : null,
            description: input.description,
            status: input.status,
            priority: input.priority,
          });

          const created = await fetchMaintenanceByIdInTx(exec, input.id, input.organizationId);
          if (!created) {
            throw new OperationalStoreError(
              500,
              "MAINTENANCE_CREATE_ERROR",
              "Failed to load created maintenance request"
            );
          }
          return created;
        },
        asTenantCapable(pgDb)
      );
    },

    async updateMaintenanceRequest(
      input: UpdateMaintenanceInput
    ): Promise<UpdateMaintenanceResult> {
      if (!isValidUuid(input.requestId)) {
        throw new OperationalStoreError(404, "NOT_FOUND", "Maintenance request not found.");
      }

      return withTenantContext(
        input.organizationId,
        async (tx) => {
          const exec = asPgTx(tx);
          const existingRows = await exec
            .select()
            .from(maintenanceRequests)
            .where(
              and(
                eq(maintenanceRequests.id, input.requestId),
                eq(maintenanceRequests.organizationId, input.organizationId)
              )
            )
            .limit(1);

          const existing = existingRows[0];
          if (!existing) {
            throw new OperationalStoreError(404, "NOT_FOUND", "Maintenance request not found.");
          }

          const facilityCheck = await verifyFacilityInTx(
            exec,
            input.authContext,
            existing.facilityId
          );
          if (!facilityCheck.ok) {
            throw new OperationalStoreError(
              facilityCheck.status ?? 403,
              facilityCheck.code ?? "FORBIDDEN_FACILITY",
              facilityCheck.error ?? "Access denied for this facility."
            );
          }

          let nextRoomId = existing.roomId;
          if (input.hasRoomIdField) {
            const normalizedRoomId =
              typeof input.roomId === "string" && input.roomId.trim().length > 0
                ? input.roomId.trim()
                : null;
            if (normalizedRoomId) {
              if (!isValidUuid(normalizedRoomId)) {
                throw new OperationalStoreError(
                  404,
                  "ROOM_NOT_FOUND",
                  "Referenced room was not found."
                );
              }
              const roomRows = await exec
                .select({ id: rooms.id, facilityId: rooms.facilityId })
                .from(rooms)
                .where(
                  and(
                    eq(rooms.id, normalizedRoomId),
                    eq(rooms.organizationId, input.organizationId)
                  )
                )
                .limit(1);
              const roomRow = roomRows[0];
              if (!roomRow) {
                throw new OperationalStoreError(
                  404,
                  "ROOM_NOT_FOUND",
                  "Referenced room was not found."
                );
              }
              if (roomRow.facilityId !== existing.facilityId) {
                throw new OperationalStoreError(
                  400,
                  "VALIDATION_ERROR",
                  "Referenced room does not belong to this facility."
                );
              }
            }
            nextRoomId = normalizedRoomId;
          }

          const nextStatus = input.status ?? existing.status;
          const nextPriority = input.priority ?? existing.priority;
          const nextDescription = input.description ?? existing.description;

          await exec
            .update(maintenanceRequests)
            .set({
              status: nextStatus,
              priority: nextPriority,
              description: nextDescription,
              roomId: nextRoomId,
              resolvedAt: nextStatus === "Completed" ? new Date() : existing.resolvedAt,
              updatedAt: new Date(),
            })
            .where(
              and(
                eq(maintenanceRequests.id, input.requestId),
                eq(maintenanceRequests.organizationId, input.organizationId)
              )
            );

          const updated = await fetchMaintenanceByIdInTx(
            exec,
            input.requestId,
            input.organizationId
          );
          if (!updated) {
            throw new OperationalStoreError(
              500,
              "MAINTENANCE_UPDATE_ERROR",
              "Failed to reload updated maintenance request"
            );
          }

          return {
            previousStatus: existing.status,
            request: updated,
          };
        },
        asTenantCapable(pgDb)
      );
    },

    async getOccupancySummary(
      organizationId: string,
      siteId: string
    ): Promise<OccupancySummary> {
      return withTenantContext(
        organizationId,
        async (tx) => {
          const exec = asPgTx(tx);
          const roomRows = isValidUuid(siteId)
            ? await exec
                .select()
                .from(rooms)
                .where(
                  and(
                    eq(rooms.facilityId, siteId),
                    eq(rooms.organizationId, organizationId)
                  )
                )
                .orderBy(asc(rooms.roomNumber))
            : [];

          let totalBeds = 0;
          let occupiedBeds = 0;
          let availableBeds = 0;
          let availableRooms = 0;
          let partiallyOccupiedRooms = 0;
          let fullRooms = 0;
          let maintenanceRooms = 0;

          for (const row of roomRows) {
            const room = await hydrateRoomInTx(exec, row);
            if (room.status === "maintenance") {
              maintenanceRooms += 1;
              continue;
            }
            totalBeds += room.capacity;
            occupiedBeds += room.occupied_beds;
            availableBeds += Math.max(0, room.capacity - room.occupied_beds);

            if (room.status === "available") {
              availableRooms += 1;
            } else if (room.status === "partially_occupied") {
              partiallyOccupiedRooms += 1;
            } else if (room.status === "full") {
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
        asTenantCapable(pgDb)
      );
    },

    // ========================================================================
    // Incidents / SOS
    // ========================================================================

    async createSosAlert(input: CreateSosAlertInput): Promise<void> {
      await withTenantContext(
        input.organizationId,
        async (tx) => {
          const exec = asPgTx(tx);
          const facilityId =
            input.facilityId && isValidUuid(input.facilityId) ? input.facilityId : null;
          const triggeredBy = isValidUuid(input.triggeredBy) ? input.triggeredBy : null;

          await exec.insert(sosAlerts).values({
            id: input.id,
            organizationId: input.organizationId,
            facilityId,
            triggeredBy,
            severity: input.severity,
            locationDescription: input.locationNote,
            description: input.description,
            status: "ACTIVE",
            deliveryStatus: "unconfigured",
            deliveryReceiptsJson: [],
            deliveryWarning: null,
            triggeredAt: parseOptionalDate(input.triggeredAt) ?? new Date(),
          });
        },
        asTenantCapable(pgDb)
      );
    },

    async updateSosDeliveryResult(
      input: UpdateSosDeliveryInput
    ): Promise<StoredSosIncidentRow | null> {
      if (!isValidUuid(input.alertId)) return null;
      return withTenantContext(
        input.organizationId,
        async (tx) => {
          const exec = asPgTx(tx);
          const receipts = parseJsonArray<Record<string, unknown>>(input.deliveryReceiptsJson);
          const updated = await exec
            .update(sosAlerts)
            .set({
              deliveryStatus: input.deliveryStatus,
              deliveryReceiptsJson: receipts,
              deliveryWarning: input.deliveryWarning,
            })
            .where(
              and(
                eq(sosAlerts.id, input.alertId),
                eq(sosAlerts.organizationId, input.organizationId)
              )
            )
            .returning();

          const row = updated[0];
          return row ? hydrateSosAlertInTx(exec, row) : null;
        },
        asTenantCapable(pgDb)
      );
    },

    async listSosAlerts(
      organizationId: string,
      options: ListSosAlertsOptions
    ): Promise<StoredSosIncidentRow[]> {
      return withTenantContext(
        organizationId,
        async (tx) => {
          const exec = asPgTx(tx);
          const conditions = [eq(sosAlerts.organizationId, organizationId)];

          if (options.facilityId) {
            if (!isValidUuid(options.facilityId)) return [];
            conditions.push(eq(sosAlerts.facilityId, options.facilityId));
          } else if (!options.isOrgWide) {
            const validFacilities = (options.facilityIds ?? []).filter(isValidUuid);
            if (validFacilities.length === 0) return [];
            conditions.push(inArray(sosAlerts.facilityId, validFacilities));
          }

          if (options.status) {
            conditions.push(sql`UPPER(${sosAlerts.status}) = ${options.status.toUpperCase()}`);
          }
          if (options.severity) {
            conditions.push(
              sql`LOWER(${sosAlerts.severity}) = ${options.severity.toLowerCase()}`
            );
          }

          const rows = await exec
            .select()
            .from(sosAlerts)
            .where(and(...conditions))
            .orderBy(desc(sosAlerts.triggeredAt))
            .limit(options.limit);

          const result: StoredSosIncidentRow[] = [];
          for (const row of rows) {
            result.push(await hydrateSosAlertInTx(exec, row));
          }
          return result;
        },
        asTenantCapable(pgDb)
      );
    },

    async getSosAlertById(organizationId: string, alertId: string) {
      if (!isValidUuid(alertId)) {
        return { exists: false, inOrganization: false, incident: null };
      }

      return withTenantContext(
        organizationId,
        async (tx) => {
          const exec = asPgTx(tx);
          const rows = await exec
            .select()
            .from(sosAlerts)
            .where(
              and(
                eq(sosAlerts.id, alertId),
                eq(sosAlerts.organizationId, organizationId)
              )
            )
            .limit(1);

          const row = rows[0];
          if (!row) {
            return { exists: false, inOrganization: false, incident: null };
          }
          const hydrated = await hydrateSosAlertInTx(exec, row);
          return { exists: true, inOrganization: true, incident: hydrated };
        },
        asTenantCapable(pgDb)
      );
    },

    async acknowledgeSosAlert(input: AcknowledgeSosInput) {
      if (!isValidUuid(input.alertId)) {
        return { updated: false, incident: null };
      }

      return withTenantContext(
        input.organizationId,
        async (tx) => {
          const exec = asPgTx(tx);
          const updated = await exec
            .update(sosAlerts)
            .set({
              status: "ACKNOWLEDGED",
              acknowledgedBy: isValidUuid(input.actorUserId) ? input.actorUserId : null,
              acknowledgedAt: parseOptionalDate(input.acknowledgedAt) ?? new Date(),
              acknowledgmentNote: input.note,
            })
            .where(
              and(
                eq(sosAlerts.id, input.alertId),
                eq(sosAlerts.organizationId, input.organizationId),
                sql`UPPER(${sosAlerts.status}) = 'ACTIVE'`
              )
            )
            .returning();

          const row = updated[0];
          if (!row) {
            return { updated: false, incident: null };
          }
          return {
            updated: true,
            incident: await hydrateSosAlertInTx(exec, row),
          };
        },
        asTenantCapable(pgDb)
      );
    },

    async resolveSosAlert(input: ResolveSosInput) {
      if (!isValidUuid(input.alertId)) {
        return { updated: false, incident: null };
      }

      return withTenantContext(
        input.organizationId,
        async (tx) => {
          const exec = asPgTx(tx);
          const updated = await exec
            .update(sosAlerts)
            .set({
              status: "RESOLVED",
              resolvedBy: isValidUuid(input.actorUserId) ? input.actorUserId : null,
              resolvedAt: parseOptionalDate(input.resolvedAt) ?? new Date(),
              responseNotes: input.resolutionNotes,
            })
            .where(
              and(
                eq(sosAlerts.id, input.alertId),
                eq(sosAlerts.organizationId, input.organizationId),
                sql`UPPER(${sosAlerts.status}) IN ('ACTIVE', 'ACKNOWLEDGED')`
              )
            )
            .returning();

          const row = updated[0];
          if (!row) {
            return { updated: false, incident: null };
          }
          return {
            updated: true,
            incident: await hydrateSosAlertInTx(exec, row),
          };
        },
        asTenantCapable(pgDb)
      );
    },

    // ========================================================================
    // Inventory
    // ========================================================================

    async listInventoryItems(
      authContext: AuthenticatedContext,
      options: ListInventoryOptions
    ): Promise<InventoryItemRecord[]> {
      return withTenantContext(
        authContext.organizationId,
        async (tx) => {
          const exec = asPgTx(tx);
          const targetFacilityId = options.facilityId?.trim() || null;
          if (targetFacilityId) {
            await assertInventoryFacilityInTx(exec, authContext, targetFacilityId);
          }

          const conditions = [eq(inventoryItems.organizationId, authContext.organizationId)];

          if (options.category && options.category.trim().length > 0) {
            conditions.push(eq(inventoryItems.category, options.category.trim()));
          }

          if (targetFacilityId) {
            conditions.push(eq(inventoryItems.facilityId, targetFacilityId));
          } else if (!authContext.isOrgWide) {
            const validFacilities = authContext.facilityIds.filter(isValidUuid);
            if (validFacilities.length === 0) return [];
            conditions.push(inArray(inventoryItems.facilityId, validFacilities));
          }

          if (options.lowStockOnly) {
            conditions.push(
              sql`${inventoryItems.quantity} <= COALESCE(${inventoryItems.lowStockLimit}, ${inventoryItems.minThreshold}, 10)`
            );
          }

          const rows = await exec
            .select({
              item: inventoryItems,
              facilityName: facilities.name,
            })
            .from(inventoryItems)
            .innerJoin(
              facilities,
              and(
                eq(inventoryItems.facilityId, facilities.id),
                eq(facilities.organizationId, inventoryItems.organizationId)
              )
            )
            .where(and(...conditions))
            .orderBy(asc(inventoryItems.itemName), desc(inventoryItems.lastUpdated));

          let mapped = rows.map((r) => mapPgInventoryRow(r.item, r.facilityName));

          if (options.search && options.search.trim().length > 0) {
            const needle = options.search.trim().toLowerCase();
            mapped = mapped.filter((item) => {
              const haystack = [
                item.item_name,
                item.category,
                item.qr_data,
                item.brand,
                item.sku_upc,
                item.unit_size,
                ...item.tags,
              ]
                .filter(Boolean)
                .join(" ")
                .toLowerCase();
              return haystack.includes(needle);
            });
          }

          return mapped;
        },
        asTenantCapable(pgDb)
      );
    },

    async getInventoryItemById(
      authContext: AuthenticatedContext,
      itemId: string
    ): Promise<InventoryItemRecord> {
      return withTenantContext(
        authContext.organizationId,
        async (tx) => getInventoryItemInTx(asPgTx(tx), authContext, itemId),
        asTenantCapable(pgDb)
      );
    },

    async createInventoryItem(
      authContext: AuthenticatedContext,
      input: CreateItemInput
    ): Promise<{ item: InventoryItemRecord; initialTransactionId: string | null }> {
      return withTenantContext(
        authContext.organizationId,
        async (tx) => {
          const exec = asPgTx(tx);
          await assertInventoryFacilityInTx(exec, authContext, input.facilityId);

          const id = crypto.randomUUID();
          const initialTxId = input.quantity > 0 ? crypto.randomUUID() : null;
          const cleanTags = normalizeTags(input.tags);
          const profileSource = normalizeProfileSource(input.profileSource);
          const actorUserId = isValidUuid(authContext.userId) ? authContext.userId : null;

          await exec.insert(inventoryItems).values({
            id,
            organizationId: authContext.organizationId,
            facilityId: input.facilityId,
            category: input.category,
            itemName: input.itemName,
            quantity: String(input.quantity),
            unit: input.unit,
            minThreshold: String(input.lowStockLimit),
            lowStockLimit: input.lowStockLimit,
            qrData: input.qrData || input.skuUpc || null,
            broughtBy: input.broughtBy || null,
            brand: input.brand || null,
            skuUpc: input.skuUpc || null,
            unitSize: input.unitSize || null,
            storageNotes: input.storageNotes || null,
            description: input.description || null,
            tagsJson: cleanTags,
            profileSource,
            updatedBy: actorUserId,
          });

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
            await exec.insert(inventoryTransactions).values({
              id: initialTxId,
              organizationId: authContext.organizationId,
              facilityId: input.facilityId,
              itemId: id,
              staffId: actorUserId,
              clientId: null,
              useCase: input.broughtBy
                ? `Initial stock (${input.broughtBy})`
                : "Initial stock created",
              transactionType: "IN",
              quantityDelta: String(input.quantity),
              itemsJson: initialLine as unknown as Array<Record<string, unknown>>,
              imageUrl: null,
            });
          }

          const created = await getInventoryItemInTx(exec, authContext, id);
          return { item: created, initialTransactionId: initialTxId };
        },
        asTenantCapable(pgDb)
      );
    },

    async updateInventoryItemMetadata(
      authContext: AuthenticatedContext,
      itemId: string,
      input: UpdateItemMetadataInput
    ): Promise<{ previous: InventoryItemRecord; updated: InventoryItemRecord }> {
      return withTenantContext(
        authContext.organizationId,
        async (tx) => {
          const exec = asPgTx(tx);
          const existing = await getInventoryItemInTx(exec, authContext, itemId);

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

          const updatedRows = await exec
            .update(inventoryItems)
            .set({
              itemName: nextItemName,
              category: nextCategory,
              unit: nextUnit,
              broughtBy: nextBroughtBy,
              lowStockLimit: nextThreshold,
              minThreshold: String(nextThreshold),
              qrData: nextQrData,
              brand: nextBrand,
              skuUpc: nextSkuUpc,
              unitSize: nextUnitSize,
              storageNotes: nextStorageNotes,
              description: nextDescription,
              tagsJson: nextTags,
              profileSource: nextProfileSource,
              updatedBy: isValidUuid(authContext.userId) ? authContext.userId : null,
              lastUpdated: new Date(),
            })
            .where(
              and(
                eq(inventoryItems.id, itemId),
                eq(inventoryItems.organizationId, authContext.organizationId)
              )
            )
            .returning({ id: inventoryItems.id });

          if (updatedRows.length !== 1) {
            throw new InventoryServiceError(404, "NOT_FOUND", "Inventory item not found");
          }

          const updated = await getInventoryItemInTx(exec, authContext, itemId);
          return { previous: existing, updated };
        },
        asTenantCapable(pgDb)
      );
    },

    async recordInventoryTransaction(
      authContext: AuthenticatedContext,
      input: RecordTransactionInput
    ): Promise<InventoryTransactionCommitResult> {
      return withTenantContext(
        authContext.organizationId,
        async (tx) => {
          const exec = asPgTx(tx);
          const requestedFacilityId = input.facilityId?.trim() || null;
          if (requestedFacilityId) {
            await assertInventoryFacilityInTx(exec, authContext, requestedFacilityId);
          }

          if (input.clientId) {
            if (!isValidUuid(input.clientId)) {
              throw new InventoryServiceError(404, "NOT_FOUND", "Client not found");
            }
            const clientRows = await exec
              .select({ id: clients.id })
              .from(clients)
              .where(
                and(
                  eq(clients.id, input.clientId),
                  eq(clients.organizationId, authContext.organizationId)
                )
              )
              .limit(1);
            if (!clientRows[0]) {
              throw new InventoryServiceError(404, "NOT_FOUND", "Client not found");
            }
          }

          const txId = crypto.randomUUID();
          let resolvedLocationId: string | null = requestedFacilityId;
          const processedItems: InventoryTransactionItemDetail[] = [];
          const actorUserId = isValidUuid(authContext.userId) ? authContext.userId : null;

          for (const line of input.items) {
            if (!isValidUuid(line.id)) {
              throw new InventoryServiceError(
                404,
                "NOT_FOUND",
                `Inventory item ${line.id} not found`
              );
            }

            const itemRows = await exec
              .select()
              .from(inventoryItems)
              .where(
                and(
                  eq(inventoryItems.id, line.id),
                  eq(inventoryItems.organizationId, authContext.organizationId)
                )
              )
              .limit(1);

            const dbItem = itemRows[0];
            if (!dbItem) {
              throw new InventoryServiceError(
                404,
                "NOT_FOUND",
                `Inventory item ${line.id} not found`
              );
            }

            if (dbItem.facilityId) {
              await assertInventoryFacilityInTx(exec, authContext, dbItem.facilityId);
            }

            if (requestedFacilityId && dbItem.facilityId !== requestedFacilityId) {
              throw new InventoryServiceError(
                403,
                "FORBIDDEN_FACILITY",
                `Inventory item "${dbItem.itemName}" does not belong to the selected facility.`
              );
            }

            if (!resolvedLocationId && dbItem.facilityId) {
              resolvedLocationId = dbItem.facilityId;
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

            const updatedRows = await exec
              .update(inventoryItems)
              .set({
                quantity: sql`${inventoryItems.quantity} + ${delta}::numeric`,
                updatedBy: actorUserId,
                lastUpdated: new Date(),
              })
              .where(
                and(
                  eq(inventoryItems.id, dbItem.id),
                  eq(inventoryItems.organizationId, authContext.organizationId),
                  sql`(${inventoryItems.quantity} + ${delta}::numeric) >= 0`
                )
              )
              .returning({ quantity: inventoryItems.quantity });

            if (updatedRows.length !== 1) {
              const currentRows = await exec
                .select({ quantity: inventoryItems.quantity })
                .from(inventoryItems)
                .where(
                  and(
                    eq(inventoryItems.id, dbItem.id),
                    eq(inventoryItems.organizationId, authContext.organizationId)
                  )
                )
                .limit(1);
              const available = Number(currentRows[0]?.quantity ?? previousQuantity);
              const requested = Math.abs(delta);
              throw new InventoryServiceError(
                409,
                "INSUFFICIENT_STOCK",
                `Insufficient stock for "${dbItem.itemName}": requested ${requested}, available ${available}.`,
                {
                  item_id: dbItem.id,
                  item_name: dbItem.itemName,
                  requested,
                  available,
                  unit: dbItem.unit ?? "pcs",
                }
              );
            }

            processedItems.push({
              id: dbItem.id,
              item_name: dbItem.itemName,
              quantity_change: line.quantity_change,
              delta,
              previous_quantity: previousQuantity,
              new_quantity: Number(updatedRows[0].quantity),
              unit: dbItem.unit ?? "pcs",
              location_id: dbItem.facilityId,
            });
          }

          const finalLocationId = resolvedLocationId ?? authContext.facilityId;
          if (!finalLocationId || !isValidUuid(finalLocationId)) {
            throw new InventoryServiceError(
              400,
              "VALIDATION_ERROR",
              "A valid facility_id is required to record an inventory transaction."
            );
          }

          await exec.insert(inventoryTransactions).values({
            id: txId,
            organizationId: authContext.organizationId,
            facilityId: finalLocationId,
            itemId: processedItems.length === 1 ? processedItems[0].id : null,
            staffId: actorUserId,
            clientId: input.clientId && isValidUuid(input.clientId) ? input.clientId : null,
            useCase: input.useCase || null,
            transactionType: input.type,
            quantityDelta:
              processedItems.length === 1 ? String(processedItems[0].delta) : null,
            itemsJson: processedItems as unknown as Array<Record<string, unknown>>,
            imageUrl: input.imageUrl || null,
          });

          return {
            id: txId,
            type: input.type,
            location_id: finalLocationId,
            facility_id: finalLocationId,
            staff_id: authContext.userId,
            organization_id: authContext.organizationId,
            items: processedItems,
          };
        },
        asTenantCapable(pgDb)
      );
    },

    async listInventoryTransactions(
      authContext: AuthenticatedContext,
      options: ListTransactionsOptions
    ): Promise<InventoryTransactionRecord[]> {
      return withTenantContext(
        authContext.organizationId,
        async (tx) => {
          const exec = asPgTx(tx);
          const targetFacilityId = options.facilityId?.trim() || null;
          if (targetFacilityId) {
            await assertInventoryFacilityInTx(exec, authContext, targetFacilityId);
          }

          const conditions = [
            eq(inventoryTransactions.organizationId, authContext.organizationId),
          ];

          if (targetFacilityId) {
            conditions.push(eq(inventoryTransactions.facilityId, targetFacilityId));
          } else if (!authContext.isOrgWide) {
            const validFacilities = authContext.facilityIds.filter(isValidUuid);
            if (validFacilities.length === 0) return [];
            conditions.push(inArray(inventoryTransactions.facilityId, validFacilities));
          }

          if (options.type) {
            conditions.push(eq(inventoryTransactions.transactionType, options.type));
          }

          const limit = Math.min(Math.max(options.limit ?? 100, 1), 500);
          const rows = await exec
            .select({
              tx: inventoryTransactions,
              facilityName: facilities.name,
              staffFirstName: users.firstName,
              staffLastName: users.lastName,
              clientFirstName: clients.firstName,
              clientLastName: clients.lastName,
            })
            .from(inventoryTransactions)
            .leftJoin(
              facilities,
              and(
                eq(inventoryTransactions.facilityId, facilities.id),
                eq(facilities.organizationId, inventoryTransactions.organizationId)
              )
            )
            .leftJoin(users, eq(inventoryTransactions.staffId, users.id))
            .leftJoin(
              clients,
              and(
                eq(inventoryTransactions.clientId, clients.id),
                eq(clients.organizationId, inventoryTransactions.organizationId)
              )
            )
            .where(and(...conditions))
            .orderBy(desc(inventoryTransactions.createdAt))
            .limit(limit);

          let mapped: InventoryTransactionRecord[] = rows.map((r) => {
            const items = parseTransactionItems(r.tx.itemsJson);
            return {
              id: r.tx.id,
              organization_id: r.tx.organizationId,
              location_id: r.tx.facilityId,
              facility_id: r.tx.facilityId,
              location_name: r.facilityName ?? null,
              created_at: toIsoString(r.tx.createdAt),
              staff_id: r.tx.staffId ?? "",
              staff_name: formatPersonName(r.staffFirstName, r.staffLastName),
              client_id: r.tx.clientId ?? null,
              client_name: formatPersonName(r.clientFirstName, r.clientLastName),
              use_case: r.tx.useCase ?? null,
              type: r.tx.transactionType as InventoryMovementType,
              items_json: JSON.stringify(items),
              items,
              image_url: r.tx.imageUrl ?? null,
            };
          });

          if (options.itemId && options.itemId.trim().length > 0) {
            const targetItemId = options.itemId.trim();
            mapped = mapped.filter((txRow) =>
              txRow.items.some((item) => item.id === targetItemId)
            );
          }

          return mapped;
        },
        asTenantCapable(pgDb)
      );
    },

    async commitInventoryProductProfiles(
      authContext: AuthenticatedContext,
      input: CommitProductProfilesInput
    ): Promise<CommitProductProfilesStoreResult> {
      return withTenantContext(
        authContext.organizationId,
        async (tx) => {
          const exec = asPgTx(tx);
          await assertInventoryFacilityInTx(exec, authContext, input.facilityId);

          const txId = crypto.randomUUID();
          const defaultSource: InventoryProfileSource = normalizeProfileSource(
            input.source ?? "ai_camera"
          );
          const useCaseLabel =
            input.useCase?.trim() ||
            (defaultSource === "manual"
              ? "Manual Product Profile Intake"
              : "AI Product Profile Intake");
          const actorUserId = isValidUuid(authContext.userId) ? authContext.userId : null;

          const transactionLines: InventoryTransactionItemDetail[] = [];
          const touchedItemIds: string[] = [];
          const auditEntries: Array<{
            action: string;
            resourceId: string;
            metadata: Record<string, unknown>;
          }> = [];
          let createdCount = 0;
          let restockedCount = 0;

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
              if (!isValidUuid(targetId)) {
                throw new InventoryServiceError(
                  404,
                  "NOT_FOUND",
                  `Matched inventory item ${targetId} not found.`
                );
              }

              const existingRows = await exec
                .select()
                .from(inventoryItems)
                .where(
                  and(
                    eq(inventoryItems.id, targetId),
                    eq(inventoryItems.organizationId, authContext.organizationId)
                  )
                )
                .limit(1);

              const existingRow = existingRows[0];
              if (!existingRow) {
                throw new InventoryServiceError(
                  404,
                  "NOT_FOUND",
                  `Matched inventory item ${targetId} not found.`
                );
              }
              if (existingRow.facilityId) {
                await assertInventoryFacilityInTx(exec, authContext, existingRow.facilityId);
              }
              if (existingRow.facilityId !== input.facilityId) {
                throw new InventoryServiceError(
                  403,
                  "FORBIDDEN_FACILITY",
                  `Matched inventory item "${existingRow.itemName}" does not belong to the selected facility.`
                );
              }

              const delta = Math.abs(entry.quantity);
              if (!Number.isFinite(delta) || delta <= 0) {
                throw new InventoryServiceError(
                  400,
                  "VALIDATION_ERROR",
                  `Restock quantity for "${existingRow.itemName}" must be positive.`
                );
              }

              const previousQuantity = Number(existingRow.quantity ?? 0);
              const restockRes = await exec
                .update(inventoryItems)
                .set({
                  quantity: sql`${inventoryItems.quantity} + ${delta}::numeric`,
                  updatedBy: actorUserId,
                  lastUpdated: new Date(),
                })
                .where(
                  and(
                    eq(inventoryItems.id, existingRow.id),
                    eq(inventoryItems.organizationId, authContext.organizationId),
                    sql`(${inventoryItems.quantity} + ${delta}::numeric) >= 0`
                  )
                )
                .returning({ quantity: inventoryItems.quantity });

              if (restockRes.length !== 1) {
                throw new InventoryServiceError(
                  409,
                  "INVENTORY_CONFLICT",
                  `Failed to atomically restock "${existingRow.itemName}".`
                );
              }

              const existingMapped = mapPgInventoryRow(existingRow, null);
              let enriched = false;
              let finalName = existingMapped.item_name;
              let finalUnit = existingMapped.unit;

              if (entry.enrich_existing !== false) {
                const nextThreshold =
                  entry.suggested_min_threshold ??
                  entry.low_stock_limit ??
                  existingMapped.low_stock_limit;
                const mergedTags =
                  cleanTags.length > 0
                    ? normalizeTags([...existingMapped.tags, ...cleanTags])
                    : existingMapped.tags;
                finalName = entry.name?.trim() || existingMapped.item_name;
                finalUnit = entry.unit?.trim() || existingMapped.unit;
                const nextCategory = entry.category?.trim() || existingMapped.category;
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

                await exec
                  .update(inventoryItems)
                  .set({
                    itemName: finalName,
                    category: nextCategory,
                    unit: finalUnit,
                    lowStockLimit: nextThreshold,
                    minThreshold: String(nextThreshold),
                    qrData: nextQrData,
                    broughtBy: nextBroughtBy,
                    brand: nextBrand,
                    skuUpc: nextSkuUpc,
                    unitSize: nextUnitSize,
                    storageNotes: nextStorageNotes,
                    description: nextDescription,
                    tagsJson: mergedTags,
                    profileSource:
                      entrySource === "manual" ? existingMapped.profile_source : "ai_enriched",
                    updatedBy: actorUserId,
                    lastUpdated: new Date(),
                  })
                  .where(
                    and(
                      eq(inventoryItems.id, existingRow.id),
                      eq(inventoryItems.organizationId, authContext.organizationId)
                    )
                  );
                enriched = true;
              }

              const newQuantity = Number(restockRes[0].quantity ?? previousQuantity + delta);
              transactionLines.push({
                id: existingRow.id,
                item_name: finalName,
                quantity_change: delta,
                delta,
                previous_quantity: previousQuantity,
                new_quantity: newQuantity,
                unit: finalUnit,
                location_id: input.facilityId,
              });
              touchedItemIds.push(existingRow.id);
              restockedCount += 1;
              auditEntries.push({
                action: "INVENTORY_PROFILE_RESTOCKED",
                resourceId: existingRow.id,
                metadata: {
                  item_name: finalName,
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

              await exec.insert(inventoryItems).values({
                id,
                organizationId: authContext.organizationId,
                facilityId: input.facilityId,
                category: itemCategory,
                itemName: entry.name.trim(),
                quantity: String(itemQuantity),
                unit: itemUnit,
                minThreshold: String(threshold),
                lowStockLimit: threshold,
                updatedBy: actorUserId,
                broughtBy: itemBroughtBy,
                qrData: itemQrData,
                brand: entry.brand?.trim() || null,
                skuUpc: itemSkuUpc,
                unitSize: entry.unit_size?.trim() || null,
                storageNotes: entry.storage_notes?.trim() || null,
                description: entry.description?.trim() || null,
                tagsJson: cleanTags,
                profileSource: entrySource,
              });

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
            await exec.insert(inventoryTransactions).values({
              id: txId,
              organizationId: authContext.organizationId,
              facilityId: input.facilityId,
              itemId: transactionLines.length === 1 ? transactionLines[0].id : null,
              staffId: actorUserId,
              clientId: null,
              useCase: useCaseLabel,
              transactionType: "IN",
              itemsJson: transactionLines as unknown as Array<Record<string, unknown>>,
              imageUrl: null,
            });
          }

          const committedItems: InventoryItemRecord[] = [];
          for (const touchedId of touchedItemIds) {
            committedItems.push(await getInventoryItemInTx(exec, authContext, touchedId));
          }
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
        asTenantCapable(pgDb)
      );
    },

    // ========================================================================
    // Clients / Caseload
    // ========================================================================

    async lookupClientsMinimal(authContext, options): Promise<MinimalClientLookupSourceRow[]> {
      return withTenantContext(
        authContext.organizationId,
        async (tx) => {
          const exec = asPgTx(tx);
          const orgClients = await exec
            .select()
            .from(clients)
            .where(eq(clients.organizationId, authContext.organizationId))
            .orderBy(desc(clients.createdAt));

          if (orgClients.length === 0) return [];

          const activeRosterRows = await exec
            .select({
              clientId: clientRoster.clientId,
              facilityId: clientRoster.facilityId,
            })
            .from(clientRoster)
            .where(
              and(
                eq(clientRoster.organizationId, authContext.organizationId),
                isNull(clientRoster.checkOutDate)
              )
            );
          const rosterFacilityByClient = new Map<string, string>();
          for (const r of activeRosterRows) {
            if (r.clientId && !rosterFacilityByClient.has(r.clientId)) {
              rosterFacilityByClient.set(r.clientId, r.facilityId);
            }
          }

          const facRows = await exec
            .select({ id: facilities.id, name: facilities.name })
            .from(facilities)
            .where(eq(facilities.organizationId, authContext.organizationId));
          const facNameMap = new Map(facRows.map((f) => [f.id, f.name]));

          const myAssignedIds = await getAllowedClientIdsForStaffInTx(
            exec,
            authContext.organizationId,
            authContext.userId
          );

          let filtered = orgClients.map((c) => {
            const facId = rosterFacilityByClient.get(c.id) ?? c.primaryFacilityId ?? null;
            return {
              id: c.id,
              firstName: c.firstName,
              lastName: c.lastName,
              status: c.status ?? "active",
              facility_id: facId,
              facility_name: facId ? (facNameMap.get(facId) ?? null) : null,
              assigned_to_me: myAssignedIds.has(c.id),
            };
          });

          if (options.firstName) {
            const fnNeedle = options.firstName.toLowerCase();
            filtered = filtered.filter((c) => c.firstName.toLowerCase().includes(fnNeedle));
            if (options.lastName) {
              const lnNeedle = options.lastName.toLowerCase();
              filtered = filtered.filter((c) => c.lastName.toLowerCase().includes(lnNeedle));
            }
          } else if (options.query) {
            const needle = options.query.toLowerCase();
            filtered = filtered.filter((c) => {
              const full = `${c.firstName} ${c.lastName}`.toLowerCase();
              return (
                c.firstName.toLowerCase().includes(needle) ||
                c.lastName.toLowerCase().includes(needle) ||
                full.includes(needle)
              );
            });
          }

          if (options.facilityId) {
            filtered = filtered.filter((c) => c.facility_id === options.facilityId);
          }

          return filtered.slice(0, options.limit);
        },
        asTenantCapable(pgDb)
      );
    },

    async listClients(
      authContext: AuthenticatedContext,
      hasOrgWideOverride: boolean,
      options?: { search?: string; facilityId?: string | null }
    ): Promise<StoredClientRow[]> {
      return withTenantContext(
        authContext.organizationId,
        async (tx) => {
          const exec = asPgTx(tx);

          const orgClients = await exec
            .select()
            .from(clients)
            .where(eq(clients.organizationId, authContext.organizationId))
            .orderBy(desc(clients.createdAt));

          if (orgClients.length === 0) return [];

          let scopedClients = orgClients;
          if (!hasOrgWideOverride) {
            const allowedIds = await getAllowedClientIdsForStaffInTx(
              exec,
              authContext.organizationId,
              authContext.userId
            );
            scopedClients = orgClients.filter((c) => allowedIds.has(c.id));
          }

          if (scopedClients.length === 0) return [];

          const activeRosterRows = await exec
            .select({
              clientId: clientRoster.clientId,
              facilityId: clientRoster.facilityId,
              roomNumber: rooms.roomNumber,
            })
            .from(clientRoster)
            .leftJoin(
              rooms,
              and(
                eq(clientRoster.roomId, rooms.id),
                eq(rooms.organizationId, clientRoster.organizationId)
              )
            )
            .where(
              and(
                eq(clientRoster.organizationId, authContext.organizationId),
                isNull(clientRoster.checkOutDate)
              )
            );
          const rosterByClient = new Map<
            string,
            { facilityId: string; roomNumber: string | null }
          >();
          for (const r of activeRosterRows) {
            if (r.clientId && !rosterByClient.has(r.clientId)) {
              rosterByClient.set(r.clientId, {
                facilityId: r.facilityId,
                roomNumber: r.roomNumber ?? null,
              });
            }
          }

          const facRows = await exec
            .select({ id: facilities.id, name: facilities.name })
            .from(facilities)
            .where(eq(facilities.organizationId, authContext.organizationId));
          const facNameMap = new Map(facRows.map((f) => [f.id, f.name]));

          let result: StoredClientRow[] = scopedClients.map((c) => {
            const roster = rosterByClient.get(c.id);
            const facId = roster?.facilityId ?? c.primaryFacilityId ?? null;
            return {
              ...mapPgClientRow(c),
              room_number: roster?.roomNumber ?? null,
              location_name: facId ? (facNameMap.get(facId) ?? null) : null,
              facility_id: facId,
            };
          });

          if (options?.search && options.search.trim().length > 0) {
            const needle = options.search.trim().toLowerCase();
            result = result.filter((c) => {
              const full = `${c.firstName} ${c.lastName}`.toLowerCase();
              return (
                c.firstName.toLowerCase().includes(needle) ||
                c.lastName.toLowerCase().includes(needle) ||
                full.includes(needle)
              );
            });
          }

          if (options?.facilityId && options.facilityId.trim().length > 0) {
            const facFilter = options.facilityId.trim();
            result = result.filter((c) => c.facility_id === facFilter);
          }

          return result;
        },
        asTenantCapable(pgDb)
      );
    },

    async verifyClientCaseloadAccess(
      authContext: AuthenticatedContext,
      clientId: string,
      hasOrgWideOverride: boolean
    ): Promise<ClientAccessCheckResult> {
      if (!isValidUuid(clientId)) {
        return {
          ok: false,
          status: 404,
          code: "NOT_FOUND",
          error: "Client not found.",
        };
      }

      return withTenantContext(
        authContext.organizationId,
        async (tx) => {
          const exec = asPgTx(tx);
          const rows = await exec
            .select()
            .from(clients)
            .where(
              and(
                eq(clients.id, clientId),
                eq(clients.organizationId, authContext.organizationId)
              )
            )
            .limit(1);

          const found = rows[0];
          if (!found) {
            return {
              ok: false,
              status: 404,
              code: "NOT_FOUND",
              error: "Client not found.",
            };
          }

          const mapped = mapPgClientRow(found);

          if (hasOrgWideOverride) {
            return { ok: true, client: mapped };
          }

          if (found.assignedCaseManagerId === authContext.userId) {
            return { ok: true, client: mapped };
          }

          if (isValidUuid(authContext.userId)) {
            const assignRows = await exec
              .select({ id: caseAssignments.id })
              .from(caseAssignments)
              .where(
                and(
                  eq(caseAssignments.organizationId, authContext.organizationId),
                  eq(caseAssignments.clientId, clientId),
                  eq(caseAssignments.staffUserId, authContext.userId),
                  eq(caseAssignments.active, true)
                )
              )
              .limit(1);

            if (assignRows[0]) {
              return { ok: true, client: mapped };
            }
          }

          return {
            ok: false,
            status: 403,
            code: "FORBIDDEN_CASELOAD",
            error:
              "Access denied: this client is not assigned to your caseload. Use minimal intake lookup or request a caseload transfer.",
          };
        },
        asTenantCapable(pgDb)
      );
    },

    async getClientDetailExtra(
      organizationId: string,
      clientId: string,
      primaryFacilityId: string | null
    ): Promise<ClientDetailExtra> {
      if (!isValidUuid(clientId)) {
        return {
          room_number: null,
          location_name: null,
          facility_id: primaryFacilityId,
          assignments: [],
        };
      }

      return withTenantContext(
        organizationId,
        async (tx) => {
          const exec = asPgTx(tx);
          const rosterRows = await exec
            .select({
              facilityId: clientRoster.facilityId,
              roomNumber: rooms.roomNumber,
              facilityName: facilities.name,
            })
            .from(clientRoster)
            .leftJoin(
              rooms,
              and(
                eq(clientRoster.roomId, rooms.id),
                eq(rooms.organizationId, clientRoster.organizationId)
              )
            )
            .leftJoin(
              facilities,
              and(
                eq(clientRoster.facilityId, facilities.id),
                eq(facilities.organizationId, clientRoster.organizationId)
              )
            )
            .where(
              and(
                eq(clientRoster.clientId, clientId),
                eq(clientRoster.organizationId, organizationId),
                isNull(clientRoster.checkOutDate)
              )
            )
            .limit(1);

          const roster = rosterRows[0];
          const resolvedFacilityId = roster?.facilityId ?? primaryFacilityId ?? null;
          let resolvedLocationName = roster?.facilityName ?? null;
          if (!resolvedLocationName && resolvedFacilityId && isValidUuid(resolvedFacilityId)) {
            const facRows = await exec
              .select({ name: facilities.name })
              .from(facilities)
              .where(
                and(
                  eq(facilities.id, resolvedFacilityId),
                  eq(facilities.organizationId, organizationId)
                )
              )
              .limit(1);
            resolvedLocationName = facRows[0]?.name ?? null;
          }

          const assignmentRows = await exec
            .select({
              id: caseAssignments.id,
              staffUserId: caseAssignments.staffUserId,
              roleInCase: caseAssignments.roleInCase,
              facilityId: caseAssignments.facilityId,
              assignedAt: caseAssignments.assignedAt,
              firstName: users.firstName,
              lastName: users.lastName,
              email: users.email,
            })
            .from(caseAssignments)
            .leftJoin(users, eq(caseAssignments.staffUserId, users.id))
            .where(
              and(
                eq(caseAssignments.clientId, clientId),
                eq(caseAssignments.organizationId, organizationId),
                eq(caseAssignments.active, true)
              )
            )
            .orderBy(asc(caseAssignments.assignedAt));

          const assignments: ClientCaseloadAssignmentRow[] = assignmentRows.map((a) => ({
            id: a.id,
            staff_user_id: a.staffUserId,
            role_in_case: a.roleInCase,
            facility_id: a.facilityId ?? null,
            assigned_at: toNullableIsoString(a.assignedAt),
            firstName: a.firstName ?? null,
            lastName: a.lastName ?? null,
            email: a.email ?? null,
          }));

          return {
            room_number: roster?.roomNumber ?? null,
            location_name: resolvedLocationName,
            facility_id: resolvedFacilityId,
            assignments,
          };
        },
        asTenantCapable(pgDb)
      );
    },

    async getClientOrgStatus(organizationId: string, clientId: string) {
      if (!isValidUuid(clientId)) {
        return { exists: false, inOrganization: false, id: null };
      }
      return withTenantContext(
        organizationId,
        async (tx) => {
          const exec = asPgTx(tx);
          const rows = await exec
            .select({ id: clients.id })
            .from(clients)
            .where(
              and(
                eq(clients.id, clientId),
                eq(clients.organizationId, organizationId)
              )
            )
            .limit(1);
          if (!rows[0]) {
            return { exists: false, inOrganization: false, id: null };
          }
          return { exists: true, inOrganization: true, id: rows[0].id };
        },
        asTenantCapable(pgDb)
      );
    },

    async createClient(input: CreateClientInput): Promise<void> {
      await withTenantContext(
        input.organizationId,
        async (tx) => {
          const exec = asPgTx(tx);
          const primaryFacilityId =
            input.primaryFacilityId && isValidUuid(input.primaryFacilityId)
              ? input.primaryFacilityId
              : null;
          const cmId = isValidUuid(input.assignedCaseManagerId)
            ? input.assignedCaseManagerId
            : null;

          await exec.insert(clients).values({
            id: input.id,
            organizationId: input.organizationId,
            primaryFacilityId,
            assignedCaseManagerId: cmId,
            firstName: input.firstName,
            lastName: input.lastName,
            animalInfo: input.animalInfo,
            summary: input.summary,
            dob: input.dob,
            gender: input.gender,
            identity: input.identity,
            phone: input.phone,
            email: input.email,
            medicalIssues: input.medicalIssues,
            addictions: input.addictions,
            medications: input.medications,
            hmisId: input.hmisId,
            imageUrl: input.imageUrl,
            roiStatus: input.roiStatus,
            tags: input.tags,
            status: input.status,
          });

          if (cmId) {
            await assignClientToCaseloadInTx(exec, {
              organizationId: input.organizationId,
              clientId: input.id,
              staffUserId: cmId,
              facilityId: primaryFacilityId,
              roleInCase: "primary",
              assignedBy: input.assignedBy,
              replacePrimary: false,
            });
          }
        },
        asTenantCapable(pgDb)
      );
    },

    async updateClient(
      organizationId: string,
      clientId: string,
      fields: UpdateClientFields
    ): Promise<void> {
      if (!isValidUuid(clientId)) return;
      await withTenantContext(
        organizationId,
        async (tx) => {
          const exec = asPgTx(tx);
          const patch: Partial<typeof clients.$inferInsert> = {};

          if (fields.firstName !== undefined && fields.firstName !== null) {
            patch.firstName = fields.firstName;
          }
          if (fields.lastName !== undefined && fields.lastName !== null) {
            patch.lastName = fields.lastName;
          }
          if (fields.animal_info !== undefined) patch.animalInfo = fields.animal_info;
          if (fields.gender !== undefined) patch.gender = fields.gender;
          if (fields.identity !== undefined) patch.identity = fields.identity;
          if (fields.image_url !== undefined) patch.imageUrl = fields.image_url;
          if (fields.roi_status !== undefined && fields.roi_status !== null) {
            patch.roiStatus = fields.roi_status;
          }
          if (fields.status !== undefined && fields.status !== null) {
            patch.status = fields.status;
          }
          if (fields.tags !== undefined) patch.tags = fields.tags;
          if (fields.dob !== undefined) patch.dob = fields.dob;
          if (fields.phone !== undefined) patch.phone = fields.phone;
          if (fields.email !== undefined) patch.email = fields.email;
          if (fields.medical_issues !== undefined) patch.medicalIssues = fields.medical_issues;
          if (fields.addictions !== undefined) patch.addictions = fields.addictions;
          if (fields.medications !== undefined) patch.medications = fields.medications;
          if (fields.hmis_id !== undefined) patch.hmisId = fields.hmis_id;
          if (fields.summary !== undefined) patch.summary = fields.summary;

          if (Object.keys(patch).length === 0) return;
          patch.updatedAt = new Date();

          await exec
            .update(clients)
            .set(patch)
            .where(
              and(
                eq(clients.id, clientId),
                eq(clients.organizationId, organizationId)
              )
            );
        },
        asTenantCapable(pgDb)
      );
    },

    async assignClientToCaseload(input: AssignCaseloadInput): Promise<string> {
      return withTenantContext(
        input.organizationId,
        async (tx) => assignClientToCaseloadInTx(asPgTx(tx), input),
        asTenantCapable(pgDb)
      );
    },

    async assignClientRoom(input: AssignClientRoomInput): Promise<void> {
      await withTenantContext(
        input.organizationId,
        async (tx) => {
          const exec = asPgTx(tx);
          if (input.locationId) {
            const facilityCheck = await verifyFacilityInTx(
              exec,
              input.authContext,
              input.locationId
            );
            if (!facilityCheck.ok) {
              throw new OperationalStoreError(
                facilityCheck.status ?? 403,
                facilityCheck.code ?? "FORBIDDEN_FACILITY",
                facilityCheck.error ?? "Access denied for the requested facility."
              );
            }
          }

          if (input.roomId) {
            if (!isValidUuid(input.roomId)) {
              throw new OperationalStoreError(404, "NOT_FOUND", "Room not found");
            }
            const roomRows = await exec
              .select({ id: rooms.id, facilityId: rooms.facilityId })
              .from(rooms)
              .where(
                and(
                  eq(rooms.id, input.roomId),
                  eq(rooms.organizationId, input.organizationId)
                )
              )
              .limit(1);
            const roomRow = roomRows[0];
            if (!roomRow) {
              throw new OperationalStoreError(404, "NOT_FOUND", "Room not found");
            }
            if (input.locationId && roomRow.facilityId !== input.locationId) {
              throw new OperationalStoreError(
                400,
                "VALIDATION_ERROR",
                "Room does not belong to the specified facility."
              );
            }
          }

          await exec
            .update(clientRoster)
            .set({ checkOutDate: new Date() })
            .where(
              and(
                eq(clientRoster.clientId, input.clientId),
                eq(clientRoster.organizationId, input.organizationId),
                isNull(clientRoster.checkOutDate)
              )
            );

          if (input.locationId && input.roomId) {
            await exec.insert(clientRoster).values({
              id: crypto.randomUUID(),
              organizationId: input.organizationId,
              clientId: input.clientId,
              facilityId: input.locationId,
              roomId: input.roomId,
            });
            await exec
              .update(rooms)
              .set({ status: "Occupied", updatedAt: new Date() })
              .where(
                and(
                  eq(rooms.id, input.roomId),
                  eq(rooms.organizationId, input.organizationId)
                )
              );
            await exec
              .update(clients)
              .set({ primaryFacilityId: input.locationId, updatedAt: new Date() })
              .where(
                and(
                  eq(clients.id, input.clientId),
                  eq(clients.organizationId, input.organizationId)
                )
              );
          }
        },
        asTenantCapable(pgDb)
      );
    },

    async listClientNotes(
      organizationId: string,
      clientId: string
    ): Promise<StoredCaseNoteRow[]> {
      if (!isValidUuid(clientId)) return [];
      return withTenantContext(
        organizationId,
        async (tx) => {
          const exec = asPgTx(tx);
          const rows = await exec
            .select({
              id: caseNotes.id,
              organizationId: caseNotes.organizationId,
              clientId: caseNotes.clientId,
              authorId: caseNotes.authorId,
              note: caseNotes.note,
              createdAt: caseNotes.createdAt,
              firstName: users.firstName,
              lastName: users.lastName,
            })
            .from(caseNotes)
            .leftJoin(users, eq(caseNotes.authorId, users.id))
            .where(
              and(
                eq(caseNotes.clientId, clientId),
                eq(caseNotes.organizationId, organizationId)
              )
            )
            .orderBy(desc(caseNotes.createdAt));

          return rows.map((r) => ({
            id: r.id,
            organization_id: r.organizationId,
            client_id: r.clientId,
            author_id: r.authorId ?? null,
            note: r.note,
            created_at: toIsoString(r.createdAt),
            firstName: r.firstName ?? null,
            lastName: r.lastName ?? null,
          }));
        },
        asTenantCapable(pgDb)
      );
    },

    async createClientNote(input): Promise<void> {
      await withTenantContext(
        input.organizationId,
        async (tx) => {
          const exec = asPgTx(tx);
          await exec.insert(caseNotes).values({
            id: input.id,
            organizationId: input.organizationId,
            clientId: input.clientId,
            facilityId:
              input.facilityId && isValidUuid(input.facilityId) ? input.facilityId : null,
            authorId: isValidUuid(input.authorId) ? input.authorId : null,
            note: input.noteEncrypted,
            isSensitive: true,
          });
        },
        asTenantCapable(pgDb)
      );
    },

    // ========================================================================
    // Outreach
    // ========================================================================

    async listOutreachInteractions(
      authContext: AuthenticatedContext,
      hasOrgWideOverride: boolean
    ): Promise<StoredOutreachRow[]> {
      return withTenantContext(
        authContext.organizationId,
        async (tx) => {
          const exec = asPgTx(tx);

          let allowedClientIds: Set<string> | null = null;
          if (!hasOrgWideOverride) {
            allowedClientIds = await getAllowedClientIdsForStaffInTx(
              exec,
              authContext.organizationId,
              authContext.userId
            );
          }

          const rows = await exec
            .select({
              row: outreachInteractions,
              clientFirstName: clients.firstName,
              clientLastName: clients.lastName,
              staffFirstName: users.firstName,
              staffLastName: users.lastName,
            })
            .from(outreachInteractions)
            .leftJoin(
              clients,
              and(
                eq(outreachInteractions.clientId, clients.id),
                eq(clients.organizationId, outreachInteractions.organizationId)
              )
            )
            .leftJoin(users, eq(outreachInteractions.userId, users.id))
            .where(eq(outreachInteractions.organizationId, authContext.organizationId))
            .orderBy(desc(outreachInteractions.createdAt));

          const filtered = hasOrgWideOverride
            ? rows
            : rows.filter(
                (r) =>
                  r.row.userId === authContext.userId ||
                  r.row.clientId === null ||
                  (allowedClientIds !== null && allowedClientIds.has(r.row.clientId))
              );

          return filtered.map((r) => ({
            id: r.row.id,
            organization_id: r.row.organizationId,
            client_id: r.row.clientId ?? null,
            user_id: r.row.userId ?? null,
            location_desc: r.row.locationDesc ?? null,
            services_provided: r.row.servicesProvided ?? null,
            notes: r.row.notes,
            ai_assisted: r.row.aiAssisted ? 1 : 0,
            confirmed_by: r.row.confirmedBy ?? null,
            confirmed_at: toNullableIsoString(r.row.confirmedAt),
            created_at: toIsoString(r.row.createdAt),
            firstName: r.clientFirstName ?? null,
            lastName: r.clientLastName ?? null,
            user_firstName: r.staffFirstName ?? null,
            user_lastName: r.staffLastName ?? null,
          }));
        },
        asTenantCapable(pgDb)
      );
    },

    async createOutreachInteraction(input: CreateOutreachInput): Promise<void> {
      await withTenantContext(
        input.organizationId,
        async (tx) => {
          const exec = asPgTx(tx);
          await exec.insert(outreachInteractions).values({
            id: input.id,
            organizationId: input.organizationId,
            facilityId:
              input.facilityId && isValidUuid(input.facilityId) ? input.facilityId : null,
            clientId: input.clientId && isValidUuid(input.clientId) ? input.clientId : null,
            userId: isValidUuid(input.userId) ? input.userId : null,
            locationDesc: input.locationDesc,
            servicesProvided: input.servicesProvided,
            notes: input.notes,
            aiAssisted: input.aiAssisted,
            confirmedBy: isValidUuid(input.confirmedBy) ? input.confirmedBy : null,
            confirmedAt: new Date(),
          });
        },
        asTenantCapable(pgDb)
      );
    },

    // ========================================================================
    // HMIS
    // ========================================================================

    async listHmisRecords(
      authContext: AuthenticatedContext,
      hasOrgWideOverride: boolean
    ): Promise<StoredHmisRow[]> {
      return withTenantContext(
        authContext.organizationId,
        async (tx) => {
          const exec = asPgTx(tx);

          let allowedClientIds: Set<string> | null = null;
          if (!hasOrgWideOverride) {
            allowedClientIds = await getAllowedClientIdsForStaffInTx(
              exec,
              authContext.organizationId,
              authContext.userId
            );
          }

          const rows = await exec
            .select()
            .from(hmisRecords)
            .where(eq(hmisRecords.organizationId, authContext.organizationId))
            .orderBy(desc(hmisRecords.createdAt));

          const filtered = hasOrgWideOverride
            ? rows
            : rows.filter(
                (row) =>
                  row.createdBy === authContext.userId ||
                  (row.clientId !== null &&
                    allowedClientIds !== null &&
                    allowedClientIds.has(row.clientId))
              );

          return filtered.map((row) => ({
            id: row.id,
            organization_id: row.organizationId,
            client_id: row.clientId ?? null,
            facility_id: row.facilityId ?? null,
            client_name_hash: row.clientNameHash,
            data_json: row.encryptedPayload,
            encryption_key_version: row.encryptionKeyVersion ?? "v1",
            created_by: row.createdBy ?? null,
            created_at: toIsoString(row.createdAt),
            updated_at: toIsoString(row.updatedAt),
          }));
        },
        asTenantCapable(pgDb)
      );
    },

    async createHmisRecord(input: CreateHmisInput): Promise<void> {
      await withTenantContext(
        input.organizationId,
        async (tx) => {
          const exec = asPgTx(tx);
          await exec.insert(hmisRecords).values({
            id: input.id,
            organizationId: input.organizationId,
            clientId: input.clientId && isValidUuid(input.clientId) ? input.clientId : null,
            facilityId:
              input.facilityId && isValidUuid(input.facilityId) ? input.facilityId : null,
            clientNameHash: input.clientNameHash,
            encryptedPayload: input.dataJson,
            encryptionKeyVersion: input.encryptionKeyVersion,
            createdBy: isValidUuid(input.createdBy) ? input.createdBy : null,
          });
        },
        asTenantCapable(pgDb)
      );
    },

    // ========================================================================
    // Resident Portal
    // ========================================================================

    async getPortalMe(authContext: AuthenticatedContext): Promise<PortalMeData> {
      return withTenantContext(
        authContext.organizationId,
        async (tx) => {
          const exec = asPgTx(tx);

          const orgRows = await exec
            .select({ id: organizations.id, name: organizations.name })
            .from(organizations)
            .where(eq(organizations.id, authContext.organizationId))
            .limit(1);
          const org = orgRows[0];

          let facility: {
            id: string;
            name: string;
            address: string | null;
            type: string | null;
          } | null = null;
          if (authContext.facilityId && isValidUuid(authContext.facilityId)) {
            const facRows = await exec
              .select({
                id: facilities.id,
                name: facilities.name,
                address: facilities.address,
                type: facilities.facilityType,
              })
              .from(facilities)
              .where(
                and(
                  eq(facilities.id, authContext.facilityId),
                  eq(facilities.organizationId, authContext.organizationId)
                )
              )
              .limit(1);
            facility = facRows[0]
              ? {
                  id: facRows[0].id,
                  name: facRows[0].name,
                  address: facRows[0].address ?? null,
                  type: facRows[0].type ?? null,
                }
              : null;
          }

          let language = "en";
          const requestCounts = {
            total: 0,
            active: 0,
            submitted: 0,
            in_review: 0,
            scheduled: 0,
            completed: 0,
          };
          let messageCount = 0;
          let documentCount = 0;

          if (isValidUuid(authContext.userId)) {
            const prefRows = await exec
              .select({ language: portalPreferences.language })
              .from(portalPreferences)
              .where(
                and(
                  eq(portalPreferences.organizationId, authContext.organizationId),
                  eq(portalPreferences.userId, authContext.userId)
                )
              )
              .limit(1);
            language = prefRows[0]?.language ?? "en";

            const reqRows = await exec
              .select({ status: portalRequests.status })
              .from(portalRequests)
              .where(
                and(
                  eq(portalRequests.organizationId, authContext.organizationId),
                  eq(portalRequests.userId, authContext.userId)
                )
              );
            for (const row of reqRows) {
              requestCounts.total += 1;
              if (row.status === "submitted") requestCounts.submitted += 1;
              else if (row.status === "in_review") requestCounts.in_review += 1;
              else if (row.status === "scheduled") requestCounts.scheduled += 1;
              else if (row.status === "completed") requestCounts.completed += 1;
              if (row.status !== "completed") {
                requestCounts.active += 1;
              }
            }

            const msgRows = await exec
              .select({ id: portalMessages.id })
              .from(portalMessages)
              .where(
                and(
                  eq(portalMessages.organizationId, authContext.organizationId),
                  eq(portalMessages.userId, authContext.userId)
                )
              );
            messageCount = msgRows.length;

            const docRows = await exec
              .select({ id: portalDocuments.id })
              .from(portalDocuments)
              .where(
                and(
                  eq(portalDocuments.organizationId, authContext.organizationId),
                  eq(portalDocuments.userId, authContext.userId)
                )
              );
            documentCount = docRows.length;
          }

          return {
            organization: {
              id: org?.id ?? authContext.organizationId,
              name: org?.name ?? "Resident Services",
            },
            facility,
            language,
            counts: {
              requests: requestCounts,
              messages: messageCount,
              documents: documentCount,
            },
          };
        },
        asTenantCapable(pgDb)
      );
    },

    async upsertPortalLanguage(
      organizationId: string,
      userId: string,
      language: string,
      updatedAt: string
    ): Promise<void> {
      await withTenantContext(
        organizationId,
        async (tx) => {
          const exec = asPgTx(tx);
          const ts = parseOptionalDate(updatedAt) ?? new Date();
          const existing = await exec
            .select({ id: portalPreferences.id })
            .from(portalPreferences)
            .where(
              and(
                eq(portalPreferences.organizationId, organizationId),
                eq(portalPreferences.userId, userId)
              )
            )
            .limit(1);

          if (existing[0]) {
            await exec
              .update(portalPreferences)
              .set({ language, updatedAt: ts })
              .where(
                and(
                  eq(portalPreferences.id, existing[0].id),
                  eq(portalPreferences.organizationId, organizationId)
                )
              );
          } else {
            await exec.insert(portalPreferences).values({
              id: crypto.randomUUID(),
              organizationId,
              userId,
              language,
              updatedAt: ts,
            });
          }
        },
        asTenantCapable(pgDb)
      );
    },

    async listPortalRequests(organizationId, userId, options): Promise<PortalRequestRow[]> {
      if (!isValidUuid(userId)) return [];
      return withTenantContext(
        organizationId,
        async (tx) => {
          const exec = asPgTx(tx);
          const conditions = [
            eq(portalRequests.organizationId, organizationId),
            eq(portalRequests.userId, userId),
          ];
          if (options.status) {
            conditions.push(eq(portalRequests.status, options.status));
          }
          if (options.category) {
            conditions.push(eq(portalRequests.category, options.category));
          }
          const rows = await exec
            .select()
            .from(portalRequests)
            .where(and(...conditions))
            .orderBy(desc(portalRequests.createdAt))
            .limit(options.limit);
          return rows.map(mapPgPortalRequest);
        },
        asTenantCapable(pgDb)
      );
    },

    async getPortalRequestById(
      organizationId: string,
      userId: string,
      requestId: string
    ): Promise<PortalRequestRow | null> {
      if (!isValidUuid(userId) || !isValidUuid(requestId)) return null;
      return withTenantContext(
        organizationId,
        async (tx) => {
          const exec = asPgTx(tx);
          const rows = await exec
            .select()
            .from(portalRequests)
            .where(
              and(
                eq(portalRequests.id, requestId),
                eq(portalRequests.organizationId, organizationId),
                eq(portalRequests.userId, userId)
              )
            )
            .limit(1);
          return rows[0] ? mapPgPortalRequest(rows[0]) : null;
        },
        asTenantCapable(pgDb)
      );
    },

    async createPortalRequest(input): Promise<PortalRequestRow> {
      return withTenantContext(
        input.organizationId,
        async (tx) => {
          const exec = asPgTx(tx);
          const ts = parseOptionalDate(input.now) ?? new Date();
          const inserted = await exec
            .insert(portalRequests)
            .values({
              id: input.id,
              organizationId: input.organizationId,
              userId: input.userId,
              facilityId:
                input.facilityId && isValidUuid(input.facilityId) ? input.facilityId : null,
              category: input.category,
              title: input.title,
              description: input.description,
              preferredTime: input.preferredTime,
              priority: input.priority,
              status: "submitted",
              createdAt: ts,
              updatedAt: ts,
            })
            .returning();
          return mapPgPortalRequest(inserted[0]);
        },
        asTenantCapable(pgDb)
      );
    },

    async listPortalMessages(organizationId, userId, options): Promise<PortalMessageRow[]> {
      if (!isValidUuid(userId)) return [];
      return withTenantContext(
        organizationId,
        async (tx) => {
          const exec = asPgTx(tx);
          const conditions = [
            eq(portalMessages.organizationId, organizationId),
            eq(portalMessages.userId, userId),
          ];
          if (options.requestId) {
            if (!isValidUuid(options.requestId)) return [];
            conditions.push(eq(portalMessages.requestId, options.requestId));
          }
          const rows = await exec
            .select()
            .from(portalMessages)
            .where(and(...conditions))
            .orderBy(desc(portalMessages.createdAt))
            .limit(options.limit);
          return rows.map(mapPgPortalMessage);
        },
        asTenantCapable(pgDb)
      );
    },

    async createPortalMessage(input): Promise<PortalMessageRow> {
      return withTenantContext(
        input.organizationId,
        async (tx) => {
          const exec = asPgTx(tx);
          const ts = parseOptionalDate(input.now) ?? new Date();
          const inserted = await exec
            .insert(portalMessages)
            .values({
              id: input.id,
              organizationId: input.organizationId,
              userId: input.userId,
              requestId:
                input.requestId && isValidUuid(input.requestId) ? input.requestId : null,
              senderType: input.senderType,
              senderId: isValidUuid(input.senderId) ? input.senderId : null,
              subject: input.subject,
              body: input.body,
              createdAt: ts,
            })
            .returning();
          return mapPgPortalMessage(inserted[0]);
        },
        asTenantCapable(pgDb)
      );
    },

    async listPortalDocuments(organizationId, userId, options): Promise<PortalDocumentRow[]> {
      if (!isValidUuid(userId)) return [];
      return withTenantContext(
        organizationId,
        async (tx) => {
          const exec = asPgTx(tx);
          const conditions = [
            eq(portalDocuments.organizationId, organizationId),
            eq(portalDocuments.userId, userId),
          ];
          if (options.category) {
            conditions.push(eq(portalDocuments.category, options.category));
          }
          const rows = await exec
            .select()
            .from(portalDocuments)
            .where(and(...conditions))
            .orderBy(desc(portalDocuments.createdAt))
            .limit(options.limit);
          return rows.map(mapPgPortalDocument);
        },
        asTenantCapable(pgDb)
      );
    },

    async hasPortalDocumentWithStorageKey(
      organizationId: string,
      storageKey: string
    ): Promise<boolean> {
      return withTenantContext(
        organizationId,
        async (tx) => {
          const exec = asPgTx(tx);
          const rows = await exec
            .select({ id: portalDocuments.id })
            .from(portalDocuments)
            .where(
              and(
                eq(portalDocuments.organizationId, organizationId),
                eq(portalDocuments.storageKey, storageKey)
              )
            )
            .limit(1);
          return Boolean(rows[0]);
        },
        asTenantCapable(pgDb)
      );
    },

    async createPortalDocument(input): Promise<PortalDocumentRow> {
      return withTenantContext(
        input.organizationId,
        async (tx) => {
          const exec = asPgTx(tx);
          const ts = parseOptionalDate(input.now) ?? new Date();
          const inserted = await exec
            .insert(portalDocuments)
            .values({
              id: input.id,
              organizationId: input.organizationId,
              userId: input.userId,
              facilityId:
                input.facilityId && isValidUuid(input.facilityId) ? input.facilityId : null,
              category: input.category,
              containsPhi: input.containsPhi,
              fileName: input.fileName,
              mimeType: input.mimeType,
              fileSizeBytes: input.fileSizeBytes,
              storageBucket: input.storageBucket,
              storageKey: input.storageKey,
              uploadStatus: "uploaded",
              notes: input.notes,
              createdAt: ts,
            })
            .returning();
          return mapPgPortalDocument(inserted[0]);
        },
        asTenantCapable(pgDb)
      );
    },
  };
}
