import {
  boolean,
  index,
  integer,
  jsonb,
  numeric,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
  uuid,
  type AnyPgColumn,
} from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";

// ============================================================================
// Multi-Tenant Foundation Tables
// ============================================================================

export const organizations = pgTable(
  "organizations",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    name: text("name").notNull(),
    slug: text("slug").notNull(),
    status: text("status").notNull().default("active"),
    planTier: text("plan_tier").notNull().default("free_full_access"),
    subscriptionStatus: text("subscription_status").notNull().default("active"),
    organizationType: text("organization_type"),
    timezone: text("timezone").notNull().default("UTC"),
    settingsJson: jsonb("settings_json").$type<Record<string, unknown>>().notNull().default({}),
    createdBy: uuid("created_by").references((): AnyPgColumn => users.id, {
      onDelete: "set null",
    }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [uniqueIndex("organizations_slug_uq").on(table.slug)]
);

export const facilities = pgTable(
  "facilities",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    address: text("address"),
    facilityType: text("facility_type").notNull().default("facility"),
    timezone: text("timezone").notNull().default("UTC"),
    capacity: integer("capacity").notNull().default(0),
    status: text("status").notNull().default("active"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index("facilities_org_idx").on(table.organizationId)]
);

export const users = pgTable(
  "users",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    clerkUserId: text("clerk_user_id"),
    email: text("email").notNull(),
    firstName: text("first_name"),
    lastName: text("last_name"),
    status: text("status").notNull().default("pending"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex("users_email_uq").on(table.email),
    uniqueIndex("users_clerk_user_id_uq").on(table.clerkUserId),
  ]
);

export const roleDefinitions = pgTable(
  "role_definitions",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    organizationId: uuid("organization_id").references(() => organizations.id, {
      onDelete: "cascade",
    }),
    key: text("key").notNull(),
    name: text("name").notNull(),
    description: text("description"),
    isSystem: boolean("is_system").notNull().default(false),
    isMeta: boolean("is_meta").notNull().default(false),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index("role_definitions_org_idx").on(table.organizationId),
    uniqueIndex("role_definitions_org_key_uq").on(table.organizationId, table.key),
    uniqueIndex("role_definitions_system_key_uq")
      .on(table.key)
      .where(sql`${table.organizationId} IS NULL`),
  ]
);

export const permissions = pgTable(
  "permissions",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    key: text("key").notNull(),
    resource: text("resource").notNull(),
    action: text("action").notNull(),
    description: text("description"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [uniqueIndex("permissions_key_uq").on(table.key)]
);

export const rolePermissions = pgTable(
  "role_permissions",
  {
    roleId: uuid("role_id")
      .notNull()
      .references(() => roleDefinitions.id, { onDelete: "cascade" }),
    permissionId: uuid("permission_id")
      .notNull()
      .references(() => permissions.id, { onDelete: "cascade" }),
  },
  (table) => [primaryKey({ columns: [table.roleId, table.permissionId] })]
);

export const organizationMemberships = pgTable(
  "organization_memberships",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    roleId: uuid("role_id")
      .notNull()
      .references(() => roleDefinitions.id, { onDelete: "restrict" }),
    status: text("status").notNull().default("active"),
    invitedBy: uuid("invited_by").references(() => users.id, { onDelete: "set null" }),
    joinedAt: timestamp("joined_at", { withTimezone: true }).notNull().defaultNow(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index("org_memberships_org_idx").on(table.organizationId),
    index("org_memberships_user_idx").on(table.userId),
    uniqueIndex("org_memberships_org_user_uq").on(table.organizationId, table.userId),
  ]
);

export const membershipRoles = pgTable(
  "membership_roles",
  {
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    membershipId: uuid("membership_id")
      .notNull()
      .references(() => organizationMemberships.id, { onDelete: "cascade" }),
    roleId: uuid("role_id")
      .notNull()
      .references(() => roleDefinitions.id, { onDelete: "cascade" }),
  },
  (table) => [
    primaryKey({ columns: [table.membershipId, table.roleId] }),
    index("membership_roles_org_idx").on(table.organizationId),
  ]
);

export const facilityAssignments = pgTable(
  "facility_assignments",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    membershipId: uuid("membership_id")
      .notNull()
      .references(() => organizationMemberships.id, { onDelete: "cascade" }),
    facilityId: uuid("facility_id")
      .notNull()
      .references(() => facilities.id, { onDelete: "cascade" }),
    roleId: uuid("role_id").references(() => roleDefinitions.id, { onDelete: "set null" }),
    isPrimary: boolean("is_primary").notNull().default(false),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index("facility_assignments_org_idx").on(table.organizationId),
    index("facility_assignments_facility_idx").on(table.facilityId),
    uniqueIndex("facility_assignments_membership_facility_uq").on(
      table.membershipId,
      table.facilityId
    ),
  ]
);

export const moduleEntitlements = pgTable(
  "module_entitlements",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    moduleKey: text("module_key").notNull(),
    enabled: boolean("enabled").notNull().default(true),
    configJson: jsonb("config_json").$type<Record<string, unknown>>().notNull().default({}),
    grantedBy: uuid("granted_by").references(() => users.id, { onDelete: "set null" }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index("module_entitlements_org_idx").on(table.organizationId),
    uniqueIndex("module_entitlements_org_module_uq").on(table.organizationId, table.moduleKey),
  ]
);

export const organizationInvitations = pgTable(
  "organization_invitations",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    email: text("email").notNull(),
    role: text("role").notNull(),
    facilityIds: jsonb("facility_ids").$type<string[]>().notNull().default([]),
    tokenHash: text("token_hash").notNull(),
    invitedBy: uuid("invited_by").references(() => users.id, { onDelete: "set null" }),
    status: text("status").notNull().default("pending"),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    acceptedAt: timestamp("accepted_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex("org_invitations_token_hash_uq").on(table.tokenHash),
    index("org_invitations_org_idx").on(table.organizationId),
    index("org_invitations_org_email_idx").on(table.organizationId, table.email),
    index("org_invitations_status_idx").on(table.status),
  ]
);

export const dashboardTemplates = pgTable(
  "dashboard_templates",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    facilityId: uuid("facility_id").references(() => facilities.id, { onDelete: "set null" }),
    roleId: uuid("role_id").references(() => roleDefinitions.id, { onDelete: "set null" }),
    roleKey: text("role_key"),
    name: text("name").notNull(),
    description: text("description"),
    layoutJson: jsonb("layout_json").$type<unknown>().notNull().default([]),
    isDefault: boolean("is_default").notNull().default(false),
    createdBy: uuid("created_by").references(() => users.id, { onDelete: "set null" }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index("dashboard_templates_org_idx").on(table.organizationId)]
);

export const dashboardWidgetGrants = pgTable(
  "dashboard_widget_grants",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    widgetKey: text("widget_key").notNull(),
    effect: text("effect").notNull().default("allow"),
    grantedBy: uuid("granted_by").references(() => users.id, { onDelete: "set null" }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index("dashboard_widget_grants_org_idx").on(table.organizationId),
    uniqueIndex("dashboard_widget_grants_org_user_widget_uq").on(
      table.organizationId,
      table.userId,
      table.widgetKey
    ),
  ]
);

export const userDashboardLayouts = pgTable(
  "user_dashboard_layouts",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    facilityId: uuid("facility_id").references(() => facilities.id, { onDelete: "set null" }),
    templateId: uuid("template_id").references(() => dashboardTemplates.id, {
      onDelete: "set null",
    }),
    layoutJson: jsonb("layout_json").$type<unknown>().notNull().default([]),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index("user_dashboard_layouts_org_idx").on(table.organizationId),
    index("user_dashboard_layouts_user_idx").on(table.userId),
    uniqueIndex("user_dashboard_layouts_org_user_uq").on(table.organizationId, table.userId),
  ]
);

// ============================================================================
// Operational Domain Tables (Tenant-Scoped)
// ============================================================================

export const staff = pgTable(
  "staff",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    userId: uuid("user_id").references(() => users.id, { onDelete: "set null" }),
    primaryFacilityId: uuid("primary_facility_id").references(() => facilities.id, {
      onDelete: "set null",
    }),
    employeeCode: text("employee_code"),
    jobTitle: text("job_title"),
    department: text("department"),
    employmentStatus: text("employment_status").notNull().default("active"),
    phone: text("phone"),
    hireDate: timestamp("hire_date", { withTimezone: true }),
    certificationsJson: jsonb("certifications_json")
      .$type<Array<Record<string, unknown>>>()
      .notNull()
      .default([]),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index("staff_org_idx").on(table.organizationId),
    index("staff_facility_idx").on(table.primaryFacilityId),
  ]
);

export const hrDocuments = pgTable(
  "hr_documents",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    facilityId: uuid("facility_id").references(() => facilities.id, { onDelete: "set null" }),
    staffId: uuid("staff_id")
      .notNull()
      .references(() => staff.id, { onDelete: "cascade" }),
    uploadedBy: uuid("uploaded_by").references(() => users.id, { onDelete: "set null" }),
    documentType: text("document_type").notNull(),
    title: text("title").notNull(),
    storageKey: text("storage_key").notNull(),
    mimeType: text("mime_type"),
    sizeBytes: integer("size_bytes"),
    expiresAt: timestamp("expires_at", { withTimezone: true }),
    status: text("status").notNull().default("active"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index("hr_documents_org_idx").on(table.organizationId),
    index("hr_documents_staff_idx").on(table.staffId),
  ]
);

export const clients = pgTable(
  "clients",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    primaryFacilityId: uuid("primary_facility_id").references(() => facilities.id, {
      onDelete: "set null",
    }),
    assignedCaseManagerId: uuid("assigned_case_manager_id").references(() => users.id, {
      onDelete: "set null",
    }),
    firstName: text("first_name").notNull(),
    lastName: text("last_name").notNull(),
    imageUrl: text("image_url"),
    animalInfo: text("animal_info"),
    summary: text("summary"),
    dob: text("dob"),
    gender: text("gender"),
    identity: text("identity"),
    phone: text("phone"),
    email: text("email"),
    medicalIssues: text("medical_issues"),
    addictions: text("addictions"),
    medications: text("medications"),
    hmisId: text("hmis_id"),
    roiStatus: text("roi_status").notNull().default("none"),
    roiUrl: text("roi_url"),
    tags: text("tags"),
    status: text("status").notNull().default("active"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index("clients_org_idx").on(table.organizationId),
    index("clients_facility_idx").on(table.primaryFacilityId),
    index("clients_assigned_cm_idx").on(table.assignedCaseManagerId),
  ]
);

export const caseAssignments = pgTable(
  "case_assignments",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    clientId: uuid("client_id")
      .notNull()
      .references(() => clients.id, { onDelete: "cascade" }),
    staffUserId: uuid("staff_user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    facilityId: uuid("facility_id").references(() => facilities.id, { onDelete: "set null" }),
    roleInCase: text("role_in_case").notNull().default("primary"),
    active: boolean("active").notNull().default(true),
    assignedBy: uuid("assigned_by").references(() => users.id, { onDelete: "set null" }),
    assignedAt: timestamp("assigned_at", { withTimezone: true }).notNull().defaultNow(),
    unassignedAt: timestamp("unassigned_at", { withTimezone: true }),
  },
  (table) => [
    index("case_assignments_org_idx").on(table.organizationId),
    index("case_assignments_client_idx").on(table.clientId),
    index("case_assignments_staff_idx").on(table.staffUserId),
  ]
);

export const rooms = pgTable(
  "rooms",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    facilityId: uuid("facility_id")
      .notNull()
      .references(() => facilities.id, { onDelete: "cascade" }),
    roomNumber: text("room_number").notNull(),
    roomType: text("room_type").notNull().default("standard"),
    capacity: integer("capacity").notNull().default(1),
    status: text("status").notNull().default("available"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index("rooms_org_idx").on(table.organizationId),
    index("rooms_facility_idx").on(table.facilityId),
    uniqueIndex("rooms_facility_room_number_uq").on(table.facilityId, table.roomNumber),
  ]
);

export const clientRoster = pgTable(
  "client_roster",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    clientId: uuid("client_id").references(() => clients.id, { onDelete: "cascade" }),
    facilityId: uuid("facility_id")
      .notNull()
      .references(() => facilities.id, { onDelete: "cascade" }),
    roomId: uuid("room_id").references(() => rooms.id, { onDelete: "set null" }),
    checkInDate: timestamp("check_in_date", { withTimezone: true }).notNull().defaultNow(),
    checkOutDate: timestamp("check_out_date", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index("client_roster_org_idx").on(table.organizationId),
    index("client_roster_facility_idx").on(table.facilityId),
    index("client_roster_client_idx").on(table.clientId),
  ]
);

export const caseNotes = pgTable(
  "case_notes",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    clientId: uuid("client_id")
      .notNull()
      .references(() => clients.id, { onDelete: "cascade" }),
    facilityId: uuid("facility_id").references(() => facilities.id, { onDelete: "set null" }),
    authorId: uuid("author_id").references(() => users.id, { onDelete: "set null" }),
    note: text("note").notNull(),
    isSensitive: boolean("is_sensitive").notNull().default(true),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index("case_notes_org_idx").on(table.organizationId),
    index("case_notes_client_idx").on(table.clientId),
  ]
);

export const outreachInteractions = pgTable(
  "outreach_interactions",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    facilityId: uuid("facility_id").references(() => facilities.id, { onDelete: "set null" }),
    clientId: uuid("client_id").references(() => clients.id, { onDelete: "set null" }),
    userId: uuid("user_id").references(() => users.id, { onDelete: "set null" }),
    locationDesc: text("location_desc"),
    servicesProvided: text("services_provided"),
    notes: text("notes").notNull(),
    aiAssisted: boolean("ai_assisted").notNull().default(false),
    confirmedBy: uuid("confirmed_by").references(() => users.id, { onDelete: "set null" }),
    confirmedAt: timestamp("confirmed_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index("outreach_interactions_org_idx").on(table.organizationId),
    index("outreach_interactions_client_idx").on(table.clientId),
  ]
);

export const inventoryItems = pgTable(
  "inventory_items",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    facilityId: uuid("facility_id")
      .notNull()
      .references(() => facilities.id, { onDelete: "cascade" }),
    category: text("category").notNull().default("general"),
    itemName: text("item_name").notNull(),
    quantity: numeric("quantity", { precision: 12, scale: 2 }).notNull().default("0"),
    unit: text("unit").notNull().default("units"),
    minThreshold: numeric("min_threshold", { precision: 12, scale: 2 }),
    lowStockLimit: integer("low_stock_limit").notNull().default(10),
    qrData: text("qr_data"),
    broughtBy: text("brought_by"),
    brand: text("brand"),
    skuUpc: text("sku_upc"),
    unitSize: text("unit_size"),
    storageNotes: text("storage_notes"),
    description: text("description"),
    tagsJson: jsonb("tags_json").$type<string[]>().notNull().default([]),
    profileSource: text("profile_source").notNull().default("manual"),
    updatedBy: uuid("updated_by").references(() => users.id, { onDelete: "set null" }),
    lastUpdated: timestamp("last_updated", { withTimezone: true }).notNull().defaultNow(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index("inventory_items_org_idx").on(table.organizationId),
    index("inventory_items_facility_idx").on(table.facilityId),
  ]
);

export const inventoryTransactions = pgTable(
  "inventory_transactions",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    facilityId: uuid("facility_id")
      .notNull()
      .references(() => facilities.id, { onDelete: "cascade" }),
    itemId: uuid("item_id").references(() => inventoryItems.id, { onDelete: "set null" }),
    staffId: uuid("staff_id").references(() => users.id, { onDelete: "set null" }),
    clientId: uuid("client_id").references(() => clients.id, { onDelete: "set null" }),
    useCase: text("use_case"),
    transactionType: text("transaction_type").notNull(),
    quantityDelta: numeric("quantity_delta", { precision: 12, scale: 2 }),
    itemsJson: jsonb("items_json").$type<Array<Record<string, unknown>>>().notNull().default([]),
    imageUrl: text("image_url"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index("inventory_transactions_org_idx").on(table.organizationId),
    index("inventory_transactions_facility_idx").on(table.facilityId),
    index("inventory_transactions_created_idx").on(table.createdAt),
  ]
);

export const maintenanceRequests = pgTable(
  "maintenance_requests",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    facilityId: uuid("facility_id")
      .notNull()
      .references(() => facilities.id, { onDelete: "cascade" }),
    roomId: uuid("room_id").references(() => rooms.id, { onDelete: "set null" }),
    requesterId: uuid("requester_id").references(() => users.id, { onDelete: "set null" }),
    assignedTo: uuid("assigned_to").references(() => users.id, { onDelete: "set null" }),
    description: text("description").notNull(),
    status: text("status").notNull().default("open"),
    priority: text("priority").notNull().default("medium"),
    resolvedAt: timestamp("resolved_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index("maintenance_requests_org_idx").on(table.organizationId),
    index("maintenance_requests_facility_idx").on(table.facilityId),
    index("maintenance_requests_room_idx").on(table.roomId),
  ]
);

export const sosAlerts = pgTable(
  "sos_alerts",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    facilityId: uuid("facility_id").references(() => facilities.id, { onDelete: "set null" }),
    triggeredBy: uuid("triggered_by").references(() => users.id, { onDelete: "set null" }),
    acknowledgedBy: uuid("acknowledged_by").references(() => users.id, { onDelete: "set null" }),
    resolvedBy: uuid("resolved_by").references(() => users.id, { onDelete: "set null" }),
    severity: text("severity").notNull().default("HIGH"),
    locationDescription: text("location_description"),
    description: text("description"),
    status: text("status").notNull().default("ACTIVE"),
    deliveryStatus: text("delivery_status").notNull().default("QUEUED"),
    deliveryReceiptsJson: jsonb("delivery_receipts_json")
      .$type<Array<Record<string, unknown>>>()
      .notNull()
      .default([]),
    deliveryWarning: text("delivery_warning"),
    acknowledgmentNote: text("acknowledgment_note"),
    responseNotes: text("response_notes"),
    triggeredAt: timestamp("triggered_at", { withTimezone: true }).notNull().defaultNow(),
    acknowledgedAt: timestamp("acknowledged_at", { withTimezone: true }),
    resolvedAt: timestamp("resolved_at", { withTimezone: true }),
  },
  (table) => [
    index("sos_alerts_org_idx").on(table.organizationId),
    index("sos_alerts_facility_idx").on(table.facilityId),
  ]
);

export const activityLogs = pgTable(
  "activity_logs",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    facilityId: uuid("facility_id").references(() => facilities.id, { onDelete: "set null" }),
    userId: uuid("user_id").references(() => users.id, { onDelete: "set null" }),
    rawContent: text("raw_content"),
    aiSummary: text("ai_summary"),
    tagsJson: jsonb("tags_json").$type<string[]>().notNull().default([]),
    needsSync: boolean("needs_sync").notNull().default(false),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index("activity_logs_org_idx").on(table.organizationId),
    index("activity_logs_facility_idx").on(table.facilityId),
  ]
);

export const tasksWorkOrders = pgTable(
  "tasks_work_orders",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    facilityId: uuid("facility_id").references(() => facilities.id, { onDelete: "set null" }),
    createdBy: uuid("created_by").references(() => users.id, { onDelete: "set null" }),
    assignedTo: uuid("assigned_to").references(() => users.id, { onDelete: "set null" }),
    assignedToRole: text("assigned_to_role"),
    category: text("category"),
    priority: text("priority").notNull().default("medium"),
    title: text("title"),
    description: text("description").notNull(),
    status: text("status").notNull().default("open"),
    dueDate: timestamp("due_date", { withTimezone: true }),
    completedAt: timestamp("completed_at", { withTimezone: true }),
    linkedClientId: uuid("linked_client_id").references(() => clients.id, {
      onDelete: "set null",
    }),
    linkedLogId: uuid("linked_log_id").references(() => activityLogs.id, {
      onDelete: "set null",
    }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index("tasks_work_orders_org_idx").on(table.organizationId),
    index("tasks_work_orders_facility_idx").on(table.facilityId),
  ]
);

export const hmisRecords = pgTable(
  "hmis_records",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    facilityId: uuid("facility_id").references(() => facilities.id, { onDelete: "set null" }),
    clientId: uuid("client_id").references(() => clients.id, { onDelete: "set null" }),
    clientNameHash: text("client_name_hash").notNull(),
    encryptedPayload: text("encrypted_payload").notNull(),
    encryptionKeyVersion: text("encryption_key_version").notNull().default("v1"),
    createdBy: uuid("created_by").references(() => users.id, { onDelete: "set null" }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index("hmis_records_org_idx").on(table.organizationId)]
);

// ============================================================================
// Resident Portal Tables (WS-2D / Phase 3)
// ============================================================================

export const portalPreferences = pgTable(
  "portal_preferences",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    language: text("language").notNull().default("en"),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index("portal_preferences_org_idx").on(table.organizationId),
    uniqueIndex("portal_preferences_org_user_uq").on(table.organizationId, table.userId),
  ]
);

export const portalRequests = pgTable(
  "portal_requests",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    facilityId: uuid("facility_id").references(() => facilities.id, { onDelete: "set null" }),
    category: text("category").notNull(),
    title: text("title").notNull(),
    description: text("description").notNull(),
    preferredTime: text("preferred_time"),
    priority: text("priority").notNull().default("normal"),
    status: text("status").notNull().default("submitted"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index("portal_requests_org_idx").on(table.organizationId),
    index("portal_requests_user_idx").on(table.organizationId, table.userId),
  ]
);

export const portalMessages = pgTable(
  "portal_messages",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    requestId: uuid("request_id").references(() => portalRequests.id, { onDelete: "set null" }),
    senderType: text("sender_type").notNull(),
    senderId: uuid("sender_id").references(() => users.id, { onDelete: "set null" }),
    subject: text("subject"),
    body: text("body").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index("portal_messages_org_idx").on(table.organizationId),
    index("portal_messages_user_idx").on(table.organizationId, table.userId),
  ]
);

export const portalDocuments = pgTable(
  "portal_documents",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    facilityId: uuid("facility_id").references(() => facilities.id, { onDelete: "set null" }),
    category: text("category").notNull().default("general"),
    containsPhi: boolean("contains_phi").notNull().default(false),
    fileName: text("file_name").notNull(),
    mimeType: text("mime_type").notNull(),
    fileSizeBytes: integer("file_size_bytes").notNull(),
    storageBucket: text("storage_bucket").notNull(),
    storageKey: text("storage_key").notNull().unique(),
    uploadStatus: text("upload_status").notNull().default("ready"),
    notes: text("notes"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index("portal_documents_org_idx").on(table.organizationId),
    index("portal_documents_user_idx").on(table.organizationId, table.userId),
  ]
);

// ============================================================================
// Append-Only Audit Log (Immutable via PostgreSQL Trigger)
// ============================================================================

export const auditLogs = pgTable(
  "audit_logs",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    organizationId: uuid("organization_id").references(() => organizations.id, {
      onDelete: "restrict",
    }),
    facilityId: uuid("facility_id").references(() => facilities.id, {
      onDelete: "set null",
    }),
    actorId: text("actor_id").notNull().default("system"),
    action: text("action").notNull(),
    resourceType: text("resource_type").notNull(),
    resourceId: text("resource_id"),
    ipAddress: text("ip_address"),
    userAgent: text("user_agent"),
    metadata: jsonb("metadata").$type<Record<string, unknown>>().notNull().default({}),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index("audit_logs_org_created_idx").on(table.organizationId, table.createdAt),
    index("audit_logs_resource_idx").on(table.resourceType, table.resourceId),
    index("audit_logs_actor_idx").on(table.actorId),
  ]
);

/**
 * Complete list of tenant-scoped tables protected by PostgreSQL RLS policies.
 * Used by migration verification tests and operational checks.
 */
export const TENANT_SCOPED_TABLES = [
  "organizations",
  "facilities",
  "role_definitions",
  "organization_memberships",
  "membership_roles",
  "facility_assignments",
  "module_entitlements",
  "organization_invitations",
  "dashboard_templates",
  "dashboard_widget_grants",
  "user_dashboard_layouts",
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
  "portal_preferences",
  "portal_requests",
  "portal_messages",
  "portal_documents",
  "audit_logs",
] as const;

export type TenantScopedTableName = (typeof TENANT_SCOPED_TABLES)[number];

export const schema = {
  organizations,
  facilities,
  users,
  roleDefinitions,
  permissions,
  rolePermissions,
  organizationMemberships,
  membershipRoles,
  facilityAssignments,
  moduleEntitlements,
  organizationInvitations,
  dashboardTemplates,
  dashboardWidgetGrants,
  userDashboardLayouts,
  staff,
  hrDocuments,
  clients,
  caseAssignments,
  rooms,
  clientRoster,
  caseNotes,
  outreachInteractions,
  inventoryItems,
  inventoryTransactions,
  maintenanceRequests,
  sosAlerts,
  activityLogs,
  tasksWorkOrders,
  hmisRecords,
  portalPreferences,
  portalRequests,
  portalMessages,
  portalDocuments,
  auditLogs,
};
