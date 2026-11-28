import { z } from "zod";

const nonEmptyTrimmedString = (max = 255) => z.string().trim().min(1).max(max);
const optionalNullableString = (max = 2000) =>
  z.string().trim().max(max).optional().nullable();

export const idParamSchema = z.object({
  id: nonEmptyTrimmedString(128),
});

// ============================================================================
// Auth Schemas
// ============================================================================

export const authSyncBodySchema = z
  .object({
    firstName: optionalNullableString(120),
    lastName: optionalNullableString(120),
  })
  .passthrough()
  .optional()
  .default({});

// ============================================================================
// Admin Schemas
// ============================================================================

const roleIdEnum = z.enum([
  "org_admin",
  "admin",
  "director",
  "case_manager",
  "facilities",
  "hr",
  "outreach",
  "resident",
]);

export const createAdminUserSchema = z.object({
  email: z.string().trim().email().max(320),
  firstName: optionalNullableString(120),
  lastName: optionalNullableString(120),
  role_id: roleIdEnum.optional(),
  location_id: nonEmptyTrimmedString(128).optional(),
});

export const updateAdminUserSchema = z
  .object({
    role_id: roleIdEnum.optional(),
    location_id: nonEmptyTrimmedString(128).optional(),
    status: z.enum(["Active", "Pending", "Disabled"]).optional(),
  })
  .refine(
    (data) =>
      data.status !== undefined ||
      (data.role_id !== undefined && data.location_id !== undefined),
    {
      message: "Provide status or both role_id and location_id",
    }
  );

export const createLocationSchema = z.object({
  name: nonEmptyTrimmedString(200),
  address: optionalNullableString(500),
  type: optionalNullableString(100),
});

export const auditLogsQuerySchema = z.object({
  resource_type: z.string().trim().max(100).optional(),
  action: z.string().trim().max(100).optional(),
  limit: z.coerce.number().int().min(1).max(500).optional().default(100),
});

// ============================================================================
// Inventory Schemas
// ============================================================================

export const inventoryQuerySchema = z.object({
  category: z.string().trim().max(100).optional(),
  location_id: z.string().trim().max(128).optional(),
});

export const createInventorySchema = z.object({
  location_id: nonEmptyTrimmedString(128),
  category: nonEmptyTrimmedString(100).optional().default("Facility"),
  item_name: nonEmptyTrimmedString(200),
  quantity: z.coerce.number().finite().min(0),
  unit: nonEmptyTrimmedString(64).optional().default("pcs"),
  brought_by: optionalNullableString(200),
  low_stock_limit: z.coerce.number().int().min(0).max(1_000_000).optional().default(10),
  qr_data: optionalNullableString(500),
});

export const updateInventorySchema = z.object({
  quantity: z.coerce.number().finite().min(0),
});

export const inventoryTransactionSchema = z.object({
  client_id: optionalNullableString(128),
  use_case: optionalNullableString(500),
  type: z.enum(["IN", "OUT", "USE"]),
  image_url: optionalNullableString(2000),
  items: z
    .array(
      z.object({
        id: nonEmptyTrimmedString(128),
        quantity_change: z.coerce.number().finite().positive(),
      })
    )
    .min(1)
    .max(100),
});

export const inventoryVisionSchema = z.object({
  image_base64: z.string().min(10).max(8_000_000),
  location_id: nonEmptyTrimmedString(128),
});

// ============================================================================
// Client & Casework Schemas
// ============================================================================

export const createClientSchema = z.object({
  firstName: nonEmptyTrimmedString(120),
  lastName: nonEmptyTrimmedString(120),
  animal_info: optionalNullableString(500),
  summary: optionalNullableString(4000),
  dob: optionalNullableString(64),
  gender: optionalNullableString(64),
  identity: optionalNullableString(120),
  phone: optionalNullableString(64),
  email: z.string().trim().email().max(320).optional().nullable().or(z.literal("")),
  medical_issues: optionalNullableString(2000),
  addictions: optionalNullableString(2000),
  medications: optionalNullableString(2000),
  hmis_id: optionalNullableString(128),
  image_url: optionalNullableString(2000),
  roi_status: z.enum(["None", "Pending", "Signed", "Revoked"]).optional().default("None"),
});

export const assignClientSchema = z.object({
  location_id: optionalNullableString(128),
  room_id: optionalNullableString(128),
});

export const createCaseNoteSchema = z.object({
  note: nonEmptyTrimmedString(10_000),
});

// ============================================================================
// Outreach Schemas
// ============================================================================

export const outreachAiLogSchema = z.object({
  note: nonEmptyTrimmedString(10_000),
  location_desc: optionalNullableString(500),
});

// ============================================================================
// Facilities Schemas
// ============================================================================

export const createRoomSchema = z.object({
  room_number: nonEmptyTrimmedString(64),
  capacity: z.coerce.number().int().min(1).max(500).optional().default(1),
});

export const occupancyQuerySchema = z.object({
  site_id: z.string().trim().min(1).max(128).optional(),
});

// ============================================================================
// HMIS Schemas
// ============================================================================

export const createHmisSchema = z.object({
  client_name: nonEmptyTrimmedString(255),
  data_json: z.union([z.record(z.string(), z.unknown()), z.string().min(1)]),
});

// ============================================================================
// Incidents / SOS Schemas
// ============================================================================

export const createSosSchema = z.object({
  site_id: optionalNullableString(128),
  severity: z.enum(["LOW", "MEDIUM", "HIGH", "CRITICAL"]).optional(),
  severity_level: z.enum(["LOW", "MEDIUM", "HIGH", "CRITICAL"]).optional(),
  location_description: optionalNullableString(500),
});

export const incidentsQuerySchema = z.object({
  site_id: z.string().trim().min(1).max(128).optional(),
  status: z.string().trim().min(1).max(64).optional(),
  limit: z.coerce.number().int().min(1).max(200).optional().default(50),
});

// ============================================================================
// Operations Schemas
// ============================================================================

export const createActionSchema = z
  .object({
    text: optionalNullableString(10_000),
    imageBase64: optionalNullableString(8_000_000),
    site_id: optionalNullableString(128),
  })
  .refine(
    (data) =>
      (typeof data.text === "string" && data.text.trim().length > 0) ||
      (typeof data.imageBase64 === "string" && data.imageBase64.trim().length > 0),
    {
      message: "Either text or imageBase64 is required",
    }
  );

export const logsQuerySchema = z.object({
  site_id: z.string().trim().min(1).max(128).optional(),
  limit: z.coerce.number().int().min(1).max(200).optional().default(50),
});

export const tasksQuerySchema = z.object({
  site_id: z.string().trim().min(1).max(128).optional(),
  status: z.string().trim().min(1).max(64).optional(),
  assigned_to_role: z.string().trim().min(1).max(64).optional(),
  limit: z.coerce.number().int().min(1).max(200).optional().default(50),
});
