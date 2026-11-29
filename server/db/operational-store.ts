import type Database from "better-sqlite3";
import type {
  ActivityLogItem,
  FacilityRoom,
  HrStaffMember,
  MaintenancePriority,
  MaintenanceRequestItem,
  MaintenanceStatus,
  OccupancySummary,
  RoomStatus,
  TaskPriority,
  WorkOrderTaskItem,
} from "../../shared/contracts.js";
import type {
  AuthenticatedContext,
  FacilityAccessCheckResult,
} from "../middleware/auth.js";
import type {
  CommitProductProfilesInput,
  CreateItemInput,
  InventoryItemRecord,
  InventoryMovementType,
  InventoryProfileSource,
  InventoryTransactionItemDetail,
  InventoryTransactionRecord,
  ListInventoryOptions,
  ListTransactionsOptions,
  RecordTransactionInput,
  RecordTransactionResult,
  UpdateItemMetadataInput,
} from "../services/inventory.js";
import type { PostgresDb } from "./postgres.js";
import { createPostgresOperationalStore } from "./operational-store-postgres.js";
import { createSqliteOperationalStore } from "./operational-store-sqlite.js";

export type OperationalStoreBackend = "sqlite" | "postgres";

export class OperationalStoreError extends Error {
  readonly status: number;
  readonly code: string;
  readonly extra?: Record<string, unknown>;

  constructor(
    status: number,
    code: string,
    message: string,
    extra?: Record<string, unknown>
  ) {
    super(message);
    this.name = "OperationalStoreError";
    this.status = status;
    this.code = code;
    this.extra = extra;
  }
}

export interface OrgUserSummary {
  id: string;
  organization_id: string;
  firstName: string | null;
  lastName: string | null;
  email: string;
}

// ============================================================================
// Operations & HR Types
// ============================================================================

export interface CommitActionTaskInput {
  id: string;
  title: string | null;
  description: string;
  assigned_to: string | null;
  assigned_to_role: string;
  category: string | null;
  priority: TaskPriority;
  due_date?: string | null;
}

export interface CommitActionPlanInput {
  organizationId: string;
  userId: string;
  siteId: string | null;
  rawContent: string;
  summary: string;
  tags: string[];
  tasks: CommitActionTaskInput[];
}

export interface CommitActionPlanResult {
  logId: string;
  log: ActivityLogItem;
  tasks: WorkOrderTaskItem[];
  taskIds: string[];
}

export interface ListHrStaffOptions {
  status?: "Active" | "Pending" | "Disabled";
  locationId?: string;
  search?: string;
  isOrgWide: boolean;
  facilityIds: string[];
}

export interface ListLogsOptions {
  siteId?: string | null;
  limit: number;
  isOrgWide: boolean;
  facilityIds: string[];
}

export interface ListTasksOptions {
  siteId?: string | null;
  status?: string;
  assignedToRole?: string;
  limit: number;
  isOrgWide: boolean;
  facilityIds: string[];
}

// ============================================================================
// Facilities / Occupancy / Maintenance Types
// ============================================================================

export interface CreateRoomInput {
  id: string;
  organizationId: string;
  locationId: string;
  roomNumber: string;
  capacity: number;
  status: RoomStatus;
}

export interface CheckInRoomInput {
  authContext: AuthenticatedContext;
  organizationId: string;
  roomId: string;
  clientId?: string | null;
  beds: number;
}

export interface CheckInRoomResult {
  rosterIds: string[];
  room: FacilityRoom;
  previousRoomId: string | null;
  requestedBeds: number;
  normalizedClientId: string | null;
}

export interface CheckOutRoomInput {
  authContext: AuthenticatedContext;
  organizationId: string;
  roomId: string;
  rosterId?: string | null;
  clientId?: string | null;
  beds?: number;
}

export interface CheckOutRoomResult {
  checkedOutCount: number;
  checkedOutRosterIds: string[];
  room: FacilityRoom;
}

export interface UpdateRoomStatusInput {
  authContext: AuthenticatedContext;
  organizationId: string;
  roomId: string;
  status: "available" | "maintenance";
}

export interface ListMaintenanceOptions {
  locationId?: string;
  status?: MaintenanceStatus;
  priority?: MaintenancePriority;
  isOrgWide: boolean;
  facilityIds: string[];
}

export interface CreateMaintenanceInput {
  id: string;
  organizationId: string;
  locationId: string;
  roomId?: string | null;
  requesterId: string;
  description: string;
  status: MaintenanceStatus;
  priority: MaintenancePriority;
}

export interface UpdateMaintenanceInput {
  authContext: AuthenticatedContext;
  organizationId: string;
  requestId: string;
  description?: string;
  priority?: MaintenancePriority;
  status?: MaintenanceStatus;
  roomId?: string | null;
  hasRoomIdField: boolean;
}

export interface UpdateMaintenanceResult {
  previousStatus: string;
  request: MaintenanceRequestItem;
}

// ============================================================================
// Incidents / SOS Types
// ============================================================================

export interface StoredSosIncidentRow {
  id: string;
  organization_id: string;
  facility_id: string | null;
  site_id: string | null;
  facility_name: string | null;
  reported_by: string | null;
  triggered_by: string;
  reported_first_name: string | null;
  reported_last_name: string | null;
  reported_email: string | null;
  severity: string | null;
  location_note: string | null;
  location_description: string | null;
  description: string | null;
  status: string | null;
  lifecycle_status: string | null;
  triggered_at: string | null;
  acknowledged_by: string | null;
  acknowledged_first_name: string | null;
  acknowledged_last_name: string | null;
  acknowledged_email: string | null;
  acknowledged_at: string | null;
  acknowledgment_note: string | null;
  resolved_by: string | null;
  resolved_first_name: string | null;
  resolved_last_name: string | null;
  resolved_email: string | null;
  resolved_at: string | null;
  resolution_notes: string | null;
  response_notes: string | null;
  delivery_status: string | null;
  delivery_receipts_json: string | null;
  delivery_warning: string | null;
}

export interface CreateSosAlertInput {
  id: string;
  organizationId: string;
  facilityId: string | null;
  triggeredBy: string;
  severity: string;
  locationNote: string;
  description: string | null;
  triggeredAt: string;
}

export interface UpdateSosDeliveryInput {
  organizationId: string;
  alertId: string;
  deliveryStatus: string;
  deliveryReceiptsJson: string;
  deliveryWarning: string | null;
}

export interface ListSosAlertsOptions {
  facilityId?: string | null;
  status?: string;
  severity?: string;
  limit: number;
  isOrgWide: boolean;
  facilityIds: string[];
}

export interface AcknowledgeSosInput {
  organizationId: string;
  alertId: string;
  actorUserId: string;
  acknowledgedAt: string;
  note: string | null;
}

export interface ResolveSosInput {
  organizationId: string;
  alertId: string;
  actorUserId: string;
  resolvedAt: string;
  resolutionNotes: string;
}

// ============================================================================
// Inventory Store Types
// ============================================================================

export interface InventoryTransactionCommitResult extends RecordTransactionResult {
  type: InventoryMovementType;
}

export interface CommitProductProfilesStoreResult {
  facility_id: string;
  transaction_id: string | null;
  created_count: number;
  restocked_count: number;
  items: InventoryItemRecord[];
  transaction: RecordTransactionResult | null;
  auditEntries: Array<{
    action: string;
    resourceId: string;
    metadata: Record<string, unknown>;
  }>;
  useCaseLabel: string;
  defaultSource: InventoryProfileSource;
  transactionLines: InventoryTransactionItemDetail[];
}

// ============================================================================
// Clients / Caseload / Outreach / HMIS Types
// ============================================================================

export interface StoredClientRow extends Record<string, unknown> {
  id: string;
  organization_id: string;
  firstName: string;
  lastName: string;
  dob: string | null;
  gender: string | null;
  identity: string | null;
  phone: string | null;
  email: string | null;
  medical_issues: string | null;
  addictions: string | null;
  medications: string | null;
  hmis_id: string | null;
  roi_status: string | null;
  roi_url: string | null;
  tags: string | null;
  image_url: string | null;
  animal_info: string | null;
  summary: string | null;
  assigned_case_manager_id: string | null;
  primary_facility_id: string | null;
  status: string | null;
  created_at: string | null;
  room_number?: string | null;
  location_name?: string | null;
  facility_id?: string | null;
}

export interface MinimalClientLookupSourceRow {
  id: string;
  firstName: string;
  lastName: string;
  status: string | null;
  facility_id: string | null;
  facility_name: string | null;
  assigned_to_me: boolean;
}

export interface ClientAccessCheckResult {
  ok: boolean;
  status?: number;
  code?: string;
  error?: string;
  client?: StoredClientRow;
}

export interface ClientCaseloadAssignmentRow {
  id: string;
  staff_user_id: string;
  role_in_case: string;
  facility_id: string | null;
  assigned_at: string | null;
  firstName: string | null;
  lastName: string | null;
  email: string | null;
}

export interface ClientDetailExtra {
  room_number: string | null;
  location_name: string | null;
  facility_id: string | null;
  assignments: ClientCaseloadAssignmentRow[];
}

export interface CreateClientInput {
  id: string;
  organizationId: string;
  firstName: string;
  lastName: string;
  animalInfo: string | null;
  summary: string | null;
  dob: string | null;
  gender: string | null;
  identity: string | null;
  phone: string | null;
  email: string | null;
  medicalIssues: string | null;
  addictions: string | null;
  medications: string | null;
  hmisId: string | null;
  imageUrl: string | null;
  roiStatus: string;
  tags: string | null;
  assignedCaseManagerId: string;
  primaryFacilityId: string | null;
  status: string;
  assignedBy: string;
}

export interface UpdateClientFields {
  firstName?: string | null;
  lastName?: string | null;
  animal_info?: string | null;
  gender?: string | null;
  identity?: string | null;
  image_url?: string | null;
  roi_status?: string | null;
  status?: string | null;
  tags?: string | null;
  dob?: string | null;
  phone?: string | null;
  email?: string | null;
  medical_issues?: string | null;
  addictions?: string | null;
  medications?: string | null;
  hmis_id?: string | null;
  summary?: string | null;
}

export interface AssignCaseloadInput {
  organizationId: string;
  clientId: string;
  staffUserId: string;
  facilityId?: string | null;
  roleInCase?: string;
  assignedBy: string;
  replacePrimary?: boolean;
}

export interface AssignClientRoomInput {
  authContext: AuthenticatedContext;
  organizationId: string;
  clientId: string;
  locationId: string | null;
  roomId: string | null;
}

export interface StoredCaseNoteRow extends Record<string, unknown> {
  id: string;
  organization_id: string;
  client_id: string;
  author_id: string | null;
  note: string;
  created_at: string;
  firstName: string | null;
  lastName: string | null;
}

export interface StoredOutreachRow extends Record<string, unknown> {
  id: string;
  organization_id: string;
  client_id: string | null;
  user_id: string | null;
  location_desc: string | null;
  services_provided: string | null;
  notes: string;
  ai_assisted: number;
  confirmed_by: string | null;
  confirmed_at: string | null;
  created_at: string;
  firstName: string | null;
  lastName: string | null;
  user_firstName: string | null;
  user_lastName: string | null;
}

export interface CreateOutreachInput {
  id: string;
  organizationId: string;
  facilityId: string | null;
  clientId: string | null;
  userId: string;
  locationDesc: string | null;
  servicesProvided: string | null;
  notes: string;
  aiAssisted: boolean;
  confirmedBy: string;
}

export interface StoredHmisRow {
  id: string;
  organization_id: string;
  client_id: string | null;
  facility_id: string | null;
  client_name_hash: string | null;
  data_json: string | null;
  encryption_key_version: string | null;
  created_by: string | null;
  created_at: string;
  updated_at: string;
}

export interface CreateHmisInput {
  id: string;
  organizationId: string;
  clientId: string | null;
  facilityId: string | null;
  clientNameHash: string;
  dataJson: string;
  encryptionKeyVersion: string;
  createdBy: string;
}

// ============================================================================
// Resident Portal Types
// ============================================================================

export interface PortalMeData {
  organization: { id: string; name: string };
  facility: { id: string; name: string; address: string | null; type: string | null } | null;
  language: string;
  counts: {
    requests: {
      total: number;
      active: number;
      submitted: number;
      in_review: number;
      scheduled: number;
      completed: number;
    };
    messages: number;
    documents: number;
  };
}

export interface PortalRequestRow {
  id: string;
  organization_id: string;
  user_id: string;
  facility_id: string | null;
  category: string;
  title: string;
  description: string;
  preferred_time: string | null;
  priority: string;
  status: string;
  created_at: string;
  updated_at: string;
}

export interface PortalMessageRow {
  id: string;
  organization_id: string;
  user_id: string;
  request_id: string | null;
  sender_type: string;
  sender_id: string;
  subject: string | null;
  body: string;
  created_at: string;
}

export interface PortalDocumentRow {
  id: string;
  organization_id: string;
  user_id: string;
  facility_id: string | null;
  category: string;
  contains_phi: boolean;
  file_name: string;
  mime_type: string;
  file_size_bytes: number;
  storage_bucket: string;
  storage_key: string;
  upload_status: string;
  notes: string | null;
  created_at: string;
}

// ============================================================================
// OperationalStore Interface
// ============================================================================

export interface OperationalStore {
  readonly backend: OperationalStoreBackend;
  readonly sqliteDb: Database.Database | null;

  verifyFacilityAccess(
    authContext: AuthenticatedContext,
    facilityId: string | null | undefined
  ): Promise<FacilityAccessCheckResult>;

  getOrganizationSettingsJson(organizationId: string): Promise<string | null>;

  getOrganizationUserById(
    organizationId: string,
    userId: string
  ): Promise<{
    exists: boolean;
    inOrganization: boolean;
    user: OrgUserSummary | null;
  }>;

  getFacilityName(organizationId: string, facilityId: string): Promise<string | null>;

  // Operations & HR
  commitActionPlan(input: CommitActionPlanInput): Promise<CommitActionPlanResult>;
  listHrStaff(organizationId: string, options: ListHrStaffOptions): Promise<HrStaffMember[]>;
  listActivityLogs(organizationId: string, options: ListLogsOptions): Promise<ActivityLogItem[]>;
  listTasks(organizationId: string, options: ListTasksOptions): Promise<WorkOrderTaskItem[]>;

  // Facilities / Occupancy / Maintenance
  listFacilityRooms(organizationId: string, facilityId: string): Promise<FacilityRoom[]>;
  createRoom(input: CreateRoomInput): Promise<FacilityRoom>;
  checkInRoom(input: CheckInRoomInput): Promise<CheckInRoomResult>;
  checkOutRoom(input: CheckOutRoomInput): Promise<CheckOutRoomResult>;
  updateRoomStatus(input: UpdateRoomStatusInput): Promise<FacilityRoom>;
  listMaintenanceRequests(
    organizationId: string,
    options: ListMaintenanceOptions
  ): Promise<MaintenanceRequestItem[]>;
  createMaintenanceRequest(input: CreateMaintenanceInput): Promise<MaintenanceRequestItem>;
  updateMaintenanceRequest(input: UpdateMaintenanceInput): Promise<UpdateMaintenanceResult>;
  getOccupancySummary(organizationId: string, siteId: string): Promise<OccupancySummary>;

  // Incidents / SOS
  createSosAlert(input: CreateSosAlertInput): Promise<void>;
  updateSosDeliveryResult(input: UpdateSosDeliveryInput): Promise<StoredSosIncidentRow | null>;
  listSosAlerts(
    organizationId: string,
    options: ListSosAlertsOptions
  ): Promise<StoredSosIncidentRow[]>;
  getSosAlertById(
    organizationId: string,
    alertId: string
  ): Promise<{
    exists: boolean;
    inOrganization: boolean;
    incident: StoredSosIncidentRow | null;
  }>;
  acknowledgeSosAlert(input: AcknowledgeSosInput): Promise<{
    updated: boolean;
    incident: StoredSosIncidentRow | null;
  }>;
  resolveSosAlert(input: ResolveSosInput): Promise<{
    updated: boolean;
    incident: StoredSosIncidentRow | null;
  }>;

  // Inventory
  listInventoryItems(
    authContext: AuthenticatedContext,
    options: ListInventoryOptions
  ): Promise<InventoryItemRecord[]>;
  getInventoryItemById(
    authContext: AuthenticatedContext,
    itemId: string
  ): Promise<InventoryItemRecord>;
  createInventoryItem(
    authContext: AuthenticatedContext,
    input: CreateItemInput
  ): Promise<{ item: InventoryItemRecord; initialTransactionId: string | null }>;
  updateInventoryItemMetadata(
    authContext: AuthenticatedContext,
    itemId: string,
    input: UpdateItemMetadataInput
  ): Promise<{ previous: InventoryItemRecord; updated: InventoryItemRecord }>;
  recordInventoryTransaction(
    authContext: AuthenticatedContext,
    input: RecordTransactionInput
  ): Promise<InventoryTransactionCommitResult>;
  listInventoryTransactions(
    authContext: AuthenticatedContext,
    options: ListTransactionsOptions
  ): Promise<InventoryTransactionRecord[]>;
  commitInventoryProductProfiles(
    authContext: AuthenticatedContext,
    input: CommitProductProfilesInput
  ): Promise<CommitProductProfilesStoreResult>;

  // Clients / Caseload
  lookupClientsMinimal(
    authContext: AuthenticatedContext,
    options: { query?: string; firstName?: string; lastName?: string; facilityId?: string | null; limit: number }
  ): Promise<MinimalClientLookupSourceRow[]>;
  listClients(
    authContext: AuthenticatedContext,
    hasOrgWideOverride: boolean,
    options?: { search?: string; facilityId?: string | null }
  ): Promise<StoredClientRow[]>;
  verifyClientCaseloadAccess(
    authContext: AuthenticatedContext,
    clientId: string,
    hasOrgWideOverride: boolean
  ): Promise<ClientAccessCheckResult>;
  getClientDetailExtra(
    organizationId: string,
    clientId: string,
    primaryFacilityId: string | null
  ): Promise<ClientDetailExtra>;
  getClientOrgStatus(
    organizationId: string,
    clientId: string
  ): Promise<{ exists: boolean; inOrganization: boolean; id: string | null }>;
  createClient(input: CreateClientInput): Promise<void>;
  updateClient(
    organizationId: string,
    clientId: string,
    fields: UpdateClientFields
  ): Promise<void>;
  assignClientToCaseload(input: AssignCaseloadInput): Promise<string>;
  assignClientRoom(input: AssignClientRoomInput): Promise<void>;
  listClientNotes(organizationId: string, clientId: string): Promise<StoredCaseNoteRow[]>;
  createClientNote(input: {
    id: string;
    organizationId: string;
    clientId: string;
    facilityId: string | null;
    authorId: string;
    noteEncrypted: string;
  }): Promise<void>;

  // Outreach
  listOutreachInteractions(
    authContext: AuthenticatedContext,
    hasOrgWideOverride: boolean
  ): Promise<StoredOutreachRow[]>;
  createOutreachInteraction(input: CreateOutreachInput): Promise<void>;

  // HMIS
  listHmisRecords(
    authContext: AuthenticatedContext,
    hasOrgWideOverride: boolean
  ): Promise<StoredHmisRow[]>;
  createHmisRecord(input: CreateHmisInput): Promise<void>;

  // Resident Portal
  getPortalMe(authContext: AuthenticatedContext): Promise<PortalMeData>;
  upsertPortalLanguage(
    organizationId: string,
    userId: string,
    language: string,
    updatedAt: string
  ): Promise<void>;
  listPortalRequests(
    organizationId: string,
    userId: string,
    options: { status?: string; category?: string; limit: number }
  ): Promise<PortalRequestRow[]>;
  getPortalRequestById(
    organizationId: string,
    userId: string,
    requestId: string
  ): Promise<PortalRequestRow | null>;
  createPortalRequest(input: {
    id: string;
    organizationId: string;
    userId: string;
    facilityId: string | null;
    category: string;
    title: string;
    description: string;
    preferredTime: string | null;
    priority: string;
    now: string;
  }): Promise<PortalRequestRow>;
  listPortalMessages(
    organizationId: string,
    userId: string,
    options: { requestId?: string | null; limit: number }
  ): Promise<PortalMessageRow[]>;
  createPortalMessage(input: {
    id: string;
    organizationId: string;
    userId: string;
    requestId: string | null;
    senderType: string;
    senderId: string;
    subject: string | null;
    body: string;
    now: string;
  }): Promise<PortalMessageRow>;
  listPortalDocuments(
    organizationId: string,
    userId: string,
    options: { category?: string | null; limit: number }
  ): Promise<PortalDocumentRow[]>;
  hasPortalDocumentWithStorageKey(
    organizationId: string,
    storageKey: string
  ): Promise<boolean>;
  createPortalDocument(input: {
    id: string;
    organizationId: string;
    userId: string;
    facilityId: string | null;
    category: string;
    containsPhi: boolean;
    fileName: string;
    mimeType: string;
    fileSizeBytes: number;
    storageBucket: string;
    storageKey: string;
    notes: string | null;
    now: string;
  }): Promise<PortalDocumentRow>;
}

export interface CreateOperationalStoreOptions {
  sqliteDb?: Database.Database | null;
  postgresDb?: PostgresDb | null;
}

export function createOperationalStore(
  options: CreateOperationalStoreOptions
): OperationalStore {
  if (options.postgresDb) {
    return createPostgresOperationalStore(options.postgresDb);
  }
  if (options.sqliteDb) {
    return createSqliteOperationalStore(options.sqliteDb);
  }
  throw new Error("createOperationalStore requires either postgresDb or sqliteDb.");
}

export function isOperationalStore(value: unknown): value is OperationalStore {
  return (
    Boolean(value) &&
    typeof value === "object" &&
    "backend" in (value as Record<string, unknown>) &&
    "verifyFacilityAccess" in (value as Record<string, unknown>)
  );
}

const sqliteStoreCache = new WeakMap<Database.Database, OperationalStore>();

export function resolveOperationalStore(
  storeOrDb: OperationalStore | Database.Database
): OperationalStore {
  if (isOperationalStore(storeOrDb)) {
    return storeOrDb;
  }
  let cached = sqliteStoreCache.get(storeOrDb);
  if (!cached) {
    cached = createSqliteOperationalStore(storeOrDb);
    sqliteStoreCache.set(storeOrDb, cached);
  }
  return cached;
}
