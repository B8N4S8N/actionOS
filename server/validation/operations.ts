import { z } from "zod";

const nonEmptyTrimmedString = (max = 255) => z.string().trim().min(1).max(max);
const optionalNullableString = (max = 2000) =>
  z.string().trim().max(max).optional().nullable();

// ============================================================================
// Facilities, Rooms & Occupancy Validation Schemas (DATA-03)
// ============================================================================

export const roomIdParamSchema = z.object({
  id: nonEmptyTrimmedString(128),
});

export const createRoomOpsSchema = z.object({
  room_number: nonEmptyTrimmedString(64),
  capacity: z.coerce.number().int().min(1).max(500).optional().default(1),
  status: z.enum(["available", "maintenance"]).optional().default("available"),
});

export const roomCheckInSchema = z
  .object({
    client_id: optionalNullableString(128),
    beds: z.coerce.number().int().min(1).max(500).optional(),
    notes: optionalNullableString(1000),
  })
  .refine(
    (data) => !(data.client_id && data.beds !== undefined && data.beds > 1),
    {
      message: "Checking in a specific client occupies 1 bed at a time",
      path: ["beds"],
    }
  );

export const roomCheckOutSchema = z.object({
  roster_id: optionalNullableString(128),
  client_id: optionalNullableString(128),
  beds: z.coerce.number().int().min(1).max(500).optional(),
  notes: optionalNullableString(1000),
});

export const updateRoomStatusSchema = z.object({
  status: z.enum(["available", "maintenance"]),
});

// ============================================================================
// Maintenance Request Validation Schemas
// ============================================================================

export const maintenancePriorityEnum = z.enum([
  "Low",
  "Medium",
  "High",
  "Critical",
]);

export const maintenanceStatusEnum = z.enum([
  "Open",
  "In Progress",
  "Completed",
  "Cancelled",
]);

export const maintenanceQuerySchema = z.object({
  location_id: z.string().trim().min(1).max(128).optional(),
  site_id: z.string().trim().min(1).max(128).optional(),
  status: maintenanceStatusEnum.optional(),
  priority: maintenancePriorityEnum.optional(),
});

export const createMaintenanceSchema = z.object({
  location_id: z.string().trim().min(1).max(128).optional(),
  room_id: optionalNullableString(128),
  description: nonEmptyTrimmedString(2000),
  priority: maintenancePriorityEnum.optional().default("Medium"),
  status: maintenanceStatusEnum.optional().default("Open"),
});

export const updateMaintenanceSchema = z
  .object({
    description: nonEmptyTrimmedString(2000).optional(),
    priority: maintenancePriorityEnum.optional(),
    status: maintenanceStatusEnum.optional(),
    room_id: optionalNullableString(128),
  })
  .refine(
    (data) =>
      data.description !== undefined ||
      data.priority !== undefined ||
      data.status !== undefined ||
      data.room_id !== undefined,
    {
      message: "At least one maintenance field must be provided for update",
    }
  );

// ============================================================================
// ActionButton Propose/Confirm Validation Schemas (API-02, DEC-08)
// ============================================================================

export const taskPriorityEnum = z.enum(["Low", "Medium", "High", "Critical"]);

export const proposedTaskSchema = z.object({
  title: optionalNullableString(200).transform((v) => v || undefined),
  description: nonEmptyTrimmedString(2000),
  assigned_to_role: nonEmptyTrimmedString(100).optional().default("Facilities"),
  priority: taskPriorityEnum.optional().default("Medium"),
  category: optionalNullableString(100).transform((v) => v || undefined),
});

export const actionProposeSchema = z
  .object({
    text: optionalNullableString(10_000),
    imageBase64: optionalNullableString(8_000_000),
    site_id: optionalNullableString(128),
  })
  .refine(
    (data) => typeof data.text === "string" && data.text.trim().length > 0,
    {
      message: "Text input is required to draft an operational action",
      path: ["text"],
    }
  );

export const actionCommitSchema = z.object({
  site_id: optionalNullableString(128),
  raw_content: nonEmptyTrimmedString(10_000),
  summary: nonEmptyTrimmedString(4_000),
  tags: z.array(nonEmptyTrimmedString(64)).max(20).optional().default([]),
  source: z.enum(["ai_reviewed", "manual"]),
  proposal_id: optionalNullableString(128),
  tasks: z.array(proposedTaskSchema).max(20).optional().default([]),
});

// ============================================================================
// HR Staff & Propose/Confirm Validation Schemas (API-01, DEC-08)
// ============================================================================

export const hrStaffQuerySchema = z.object({
  status: z.enum(["Active", "Pending", "Disabled"]).optional(),
  location_id: z.string().trim().min(1).max(128).optional(),
  search: z.string().trim().max(200).optional(),
});

export const hrProposalSchema = z.object({
  prompt: nonEmptyTrimmedString(5_000),
  staff_user_id: optionalNullableString(128),
  site_id: optionalNullableString(128),
});

export const hrProposalCommitSchema = z.object({
  raw_content: nonEmptyTrimmedString(5_000),
  summary: nonEmptyTrimmedString(4_000),
  site_id: optionalNullableString(128),
  staff_user_id: optionalNullableString(128),
  source: z.enum(["ai_reviewed", "manual"]),
  proposal_id: optionalNullableString(128),
  tasks: z.array(proposedTaskSchema).max(20).optional().default([]),
});
