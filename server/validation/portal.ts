import { z } from "zod";

export const PORTAL_LANGUAGES = ["en", "es"] as const;
export type PortalLanguage = (typeof PORTAL_LANGUAGES)[number];

export const PORTAL_REQUEST_CATEGORIES = [
  "bed",
  "shower",
  "appointment",
  "maintenance",
  "supplies",
  "support",
] as const;
export type PortalRequestCategory = (typeof PORTAL_REQUEST_CATEGORIES)[number];

export const PORTAL_REQUEST_STATUSES = [
  "submitted",
  "in_review",
  "scheduled",
  "completed",
] as const;
export type PortalRequestStatus = (typeof PORTAL_REQUEST_STATUSES)[number];

export const PORTAL_REQUEST_PRIORITIES = ["low", "normal", "urgent"] as const;
export type PortalRequestPriority = (typeof PORTAL_REQUEST_PRIORITIES)[number];

export const NON_PHI_DOCUMENT_CATEGORIES = [
  "proof_of_residency",
  "housing_checklist",
  "id_intake_receipt",
  "benefits_correspondence",
  "other_operational",
] as const;
export type NonPhiDocumentCategory = (typeof NON_PHI_DOCUMENT_CATEGORIES)[number];

export const PHI_DOCUMENT_CATEGORIES = [
  "medical_record",
  "prescription_medication",
  "clinical_assessment",
  "insurance_health_plan",
] as const;
export type PhiDocumentCategory = (typeof PHI_DOCUMENT_CATEGORIES)[number];

export const ALL_DOCUMENT_CATEGORIES = [
  ...NON_PHI_DOCUMENT_CATEGORIES,
  ...PHI_DOCUMENT_CATEGORIES,
] as const;
export type PortalDocumentCategory = (typeof ALL_DOCUMENT_CATEGORIES)[number];

export const ALLOWED_PORTAL_UPLOAD_MIME_TYPES = [
  "application/pdf",
  "image/jpeg",
  "image/png",
  "image/webp",
] as const;
export type AllowedPortalUploadMimeType =
  (typeof ALLOWED_PORTAL_UPLOAD_MIME_TYPES)[number];

export const MAX_PORTAL_UPLOAD_FILE_BYTES = 10 * 1024 * 1024; // 10 MB

const nonEmptyTrimmedString = (min: number, max: number) =>
  z.string().trim().min(min).max(max);

const optionalNullableString = (max: number) =>
  z
    .string()
    .trim()
    .max(max)
    .transform((val) => (val.length === 0 ? null : val))
    .optional()
    .nullable();

export const portalResourceIdParamSchema = z.object({
  id: nonEmptyTrimmedString(1, 128),
});

export const updatePortalPreferencesSchema = z.object({
  language: z.enum(PORTAL_LANGUAGES),
});

export const listPortalRequestsQuerySchema = z.object({
  status: z.enum(PORTAL_REQUEST_STATUSES).optional(),
  category: z.enum(PORTAL_REQUEST_CATEGORIES).optional(),
  limit: z.coerce.number().int().min(1).max(100).optional().default(50),
});

export const createPortalRequestSchema = z.object({
  category: z.enum(PORTAL_REQUEST_CATEGORIES),
  title: nonEmptyTrimmedString(2, 160),
  description: nonEmptyTrimmedString(2, 2000),
  preferred_time: optionalNullableString(120),
  priority: z.enum(PORTAL_REQUEST_PRIORITIES).optional().default("normal"),
});

export const listPortalMessagesQuerySchema = z.object({
  request_id: z.string().trim().min(1).max(128).optional(),
  limit: z.coerce.number().int().min(1).max(100).optional().default(50),
});

export const createPortalMessageSchema = z.object({
  subject: optionalNullableString(160),
  body: nonEmptyTrimmedString(1, 2000),
  request_id: optionalNullableString(128),
});

export const listPortalDocumentsQuerySchema = z.object({
  category: z.enum(ALL_DOCUMENT_CATEGORIES).optional(),
  limit: z.coerce.number().int().min(1).max(100).optional().default(50),
});

export const createPortalUploadUrlSchema = z.object({
  file_name: nonEmptyTrimmedString(1, 255),
  mime_type: nonEmptyTrimmedString(1, 128),
  file_size_bytes: z.coerce.number().int().min(1),
  category: z.enum(ALL_DOCUMENT_CATEGORIES),
  contains_phi: z.boolean().optional(),
});

export const registerPortalDocumentSchema = z.object({
  storage_key: nonEmptyTrimmedString(1, 512),
  file_name: nonEmptyTrimmedString(1, 255),
  mime_type: nonEmptyTrimmedString(1, 128),
  file_size_bytes: z.coerce.number().int().min(1),
  category: z.enum(ALL_DOCUMENT_CATEGORIES),
  contains_phi: z.boolean().optional(),
  notes: optionalNullableString(500),
});

export type UpdatePortalPreferencesInput = z.infer<typeof updatePortalPreferencesSchema>;
export type ListPortalRequestsQuery = z.infer<typeof listPortalRequestsQuerySchema>;
export type CreatePortalRequestInput = z.infer<typeof createPortalRequestSchema>;
export type ListPortalMessagesQuery = z.infer<typeof listPortalMessagesQuerySchema>;
export type CreatePortalMessageInput = z.infer<typeof createPortalMessageSchema>;
export type ListPortalDocumentsQuery = z.infer<typeof listPortalDocumentsQuerySchema>;
export type CreatePortalUploadUrlInput = z.infer<typeof createPortalUploadUrlSchema>;
export type RegisterPortalDocumentInput = z.infer<typeof registerPortalDocumentSchema>;
