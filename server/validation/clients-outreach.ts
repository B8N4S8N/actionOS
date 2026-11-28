import { z } from "zod";

const nonEmptyTrimmedString = (max = 255) => z.string().trim().min(1).max(max);
const optionalNullableString = (max = 2000) =>
  z.string().trim().max(max).optional().nullable();

export const clientLookupQuerySchema = z.object({
  q: z.string().trim().max(120).optional().default(""),
  facility_id: z.string().trim().max(128).optional(),
  limit: z.coerce.number().int().min(1).max(50).optional().default(25),
});

export const clientListQuerySchema = z.object({
  search: z.string().trim().max(120).optional(),
  facility_id: z.string().trim().max(128).optional(),
});

export const createClientPayloadSchema = z.object({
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
  primary_facility_id: optionalNullableString(128),
  assigned_case_manager_id: optionalNullableString(128),
  status: z.enum(["active", "inactive", "exited"]).optional().default("active"),
});

export const updateClientPayloadSchema = createClientPayloadSchema.partial();

export const assignCaseloadSchema = z.object({
  staff_user_id: nonEmptyTrimmedString(128),
  role_in_case: z.enum(["primary", "secondary", "support"]).optional().default("primary"),
  facility_id: optionalNullableString(128),
  replace_primary: z.boolean().optional().default(true),
});

export const createCaseNotePayloadSchema = z.object({
  note: nonEmptyTrimmedString(10_000),
  contains_phi: z.boolean().optional().default(false),
});

export const createHmisPayloadSchema = z.object({
  client_name: nonEmptyTrimmedString(255),
  client_id: optionalNullableString(128),
  facility_id: optionalNullableString(128),
  is_clinical: z.boolean().optional().default(false),
  data_json: z.union([z.record(z.string(), z.unknown()), z.string().min(1)]),
});

export const aiResourcesBodySchema = z
  .object({
    clientId: optionalNullableString(128),
    caseNotes: optionalNullableString(6000),
    needs: z.array(nonEmptyTrimmedString(120)).max(20).optional().default([]),
    location: optionalNullableString(200),
    requestId: optionalNullableString(128),
  })
  .refine(
    (data) =>
      (typeof data.caseNotes === "string" && data.caseNotes.trim().length > 0) ||
      (Array.isArray(data.needs) && data.needs.length > 0),
    {
      message: "Provide either caseNotes or at least one service need.",
    }
  );

export const outreachAiDraftSchema = z.object({
  note: nonEmptyTrimmedString(10_000),
  location_desc: optionalNullableString(500),
});

export const outreachClientDraftSchema = z.object({
  firstName: nonEmptyTrimmedString(120),
  lastName: optionalNullableString(120),
  gender: optionalNullableString(64),
  identity: optionalNullableString(120),
  phone: optionalNullableString(64),
  medical_issues: optionalNullableString(2000),
  addictions: optionalNullableString(2000),
  medications: optionalNullableString(2000),
  tags: z.union([z.array(z.string().trim().max(80)).max(25), z.string().max(1000)]).optional().nullable(),
});

export const outreachConfirmSchema = z.object({
  confirmedByHuman: z.literal(true, {
    error: "Human review and explicit confirmation (confirmedByHuman: true) are required before saving.",
  }),
  aiAssisted: z.boolean().optional().default(true),
  draftId: optionalNullableString(128),
  note: nonEmptyTrimmedString(10_000),
  location_desc: optionalNullableString(500),
  services_provided: z
    .union([z.array(z.string().trim().min(1).max(120)).max(30), z.string().trim().max(1000)])
    .optional()
    .nullable(),
  clientAction: z.enum(["none", "link", "create"]).optional().default("none"),
  client_id: optionalNullableString(128),
  clientData: outreachClientDraftSchema.optional().nullable(),
});

export const manualOutreachCreateSchema = z.object({
  note: nonEmptyTrimmedString(10_000),
  location_desc: optionalNullableString(500),
  services_provided: z
    .union([z.array(z.string().trim().min(1).max(120)).max(30), z.string().trim().max(1000)])
    .optional()
    .nullable(),
  clientAction: z.enum(["none", "link", "create"]).optional().default("none"),
  client_id: optionalNullableString(128),
  clientData: outreachClientDraftSchema.optional().nullable(),
});
