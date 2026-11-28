import { z } from "zod";

export const SOS_SEVERITIES = ["critical", "high", "medium", "low"] as const;
export type SosSeverity = (typeof SOS_SEVERITIES)[number];

export const SOS_LIFECYCLE_STATUSES = ["ACTIVE", "ACKNOWLEDGED", "RESOLVED"] as const;
export type SosLifecycleStatus = (typeof SOS_LIFECYCLE_STATUSES)[number];

export const ALERT_DELIVERY_STATUSES = [
  "delivered",
  "partial",
  "failed",
  "unconfigured",
] as const;
export type AlertDeliveryStatus = (typeof ALERT_DELIVERY_STATUSES)[number];

const nonEmptyTrimmedString = (max = 255) => z.string().trim().min(1).max(max);
const optionalNullableString = (max = 2000) =>
  z.string().trim().max(max).optional().nullable();

/**
 * Normalizes legacy uppercase/mixed-case severity values (e.g. "HIGH", "Critical")
 * into the canonical lowercase severity contract (`critical | high | medium | low`),
 * while rejecting unknown or empty values with a Zod validation error.
 */
export const sosSeveritySchema = z.preprocess(
  (value) => (typeof value === "string" ? value.trim().toLowerCase() : value),
  z.enum(SOS_SEVERITIES)
);

/**
 * Normalizes lifecycle status filters case-insensitively into canonical uppercase
 * lifecycle states (`ACTIVE | ACKNOWLEDGED | RESOLVED`).
 */
export const sosLifecycleStatusSchema = z.preprocess(
  (value) => (typeof value === "string" ? value.trim().toUpperCase() : value),
  z.enum(SOS_LIFECYCLE_STATUSES)
);

export const sosIdParamSchema = z.object({
  id: nonEmptyTrimmedString(128),
});

export const createSosBodySchema = z.object({
  facility_id: optionalNullableString(128),
  site_id: optionalNullableString(128),
  severity: sosSeveritySchema.optional(),
  severity_level: sosSeveritySchema.optional(),
  location_note: optionalNullableString(500),
  location_description: optionalNullableString(500),
  description: optionalNullableString(2000),
});

export type CreateSosBody = z.infer<typeof createSosBodySchema>;

export const listSosQuerySchema = z.object({
  facility_id: z.string().trim().min(1).max(128).optional(),
  site_id: z.string().trim().min(1).max(128).optional(),
  status: sosLifecycleStatusSchema.optional(),
  severity: sosSeveritySchema.optional(),
  limit: z.coerce.number().int().min(1).max(200).optional().default(50),
});

export type ListSosQuery = z.infer<typeof listSosQuerySchema>;

export const acknowledgeSosBodySchema = z
  .object({
    note: optionalNullableString(2000),
    responder_note: optionalNullableString(2000),
    acknowledgment_note: optionalNullableString(2000),
  })
  .optional()
  .default({});

export type AcknowledgeSosBody = z.infer<typeof acknowledgeSosBodySchema>;

export const resolveSosBodySchema = z.object({
  resolution_notes: z
    .string()
    .trim()
    .min(1, "Resolution notes are required to resolve an SOS incident.")
    .max(4000),
});

export type ResolveSosBody = z.infer<typeof resolveSosBodySchema>;

export function normalizeStoredSeverity(raw: unknown): SosSeverity {
  if (typeof raw === "string") {
    const normalized = raw.trim().toLowerCase();
    if ((SOS_SEVERITIES as readonly string[]).includes(normalized)) {
      return normalized as SosSeverity;
    }
  }
  return "high";
}

export function normalizeStoredLifecycleStatus(raw: unknown): SosLifecycleStatus {
  if (typeof raw === "string") {
    const normalized = raw.trim().toUpperCase();
    if ((SOS_LIFECYCLE_STATUSES as readonly string[]).includes(normalized)) {
      return normalized as SosLifecycleStatus;
    }
  }
  return "ACTIVE";
}

export function normalizeStoredDeliveryStatus(raw: unknown): AlertDeliveryStatus {
  if (typeof raw === "string") {
    const normalized = raw.trim().toLowerCase();
    if ((ALERT_DELIVERY_STATUSES as readonly string[]).includes(normalized)) {
      return normalized as AlertDeliveryStatus;
    }
  }
  return "unconfigured";
}
