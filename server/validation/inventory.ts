import { z } from "zod";

const nonEmptyTrimmedString = (max = 255) => z.string().trim().min(1).max(max);
const optionalNullableString = (max = 2000) =>
  z.string().trim().max(max).optional().nullable();

const ALLOWED_IMAGE_MIME_TYPES = [
  "image/jpeg",
  "image/jpg",
  "image/png",
  "image/webp",
  "image/gif",
  "image/heic",
  "image/heif",
] as const;

const productTagsSchema = z
  .array(z.string().trim().min(1).max(50))
  .max(15)
  .optional()
  .transform((tags) => {
    if (!tags) return undefined;
    const seen = new Set<string>();
    const deduped: string[] = [];
    for (const tag of tags) {
      const key = tag.toLowerCase();
      if (!seen.has(key)) {
        seen.add(key);
        deduped.push(tag);
      }
    }
    return deduped;
  });

const profileSourceSchema = z.enum(["manual", "ai_camera", "ai_upload", "ai_enriched"]);

const optionalFacilityIdField = z
  .string()
  .trim()
  .min(1, "Facility identifier cannot be empty")
  .max(128)
  .optional();

const booleanQueryFlag = z
  .union([z.boolean(), z.string()])
  .optional()
  .transform((val) => {
    if (typeof val === "boolean") return val;
    if (typeof val === "string") {
      const normalized = val.trim().toLowerCase();
      if (normalized === "true" || normalized === "1") return true;
      if (normalized === "false" || normalized === "0" || normalized === "") return false;
    }
    return undefined;
  });

export const inventoryIdParamSchema = z.object({
  id: nonEmptyTrimmedString(128),
});

export const inventoryListQuerySchema = z
  .object({
    category: z.string().trim().max(100).optional(),
    location_id: z.string().trim().max(128).optional(),
    facility_id: z.string().trim().max(128).optional(),
    low_stock_only: booleanQueryFlag,
    search: z.string().trim().max(200).optional(),
  })
  .superRefine((data, ctx) => {
    if (
      data.location_id &&
      data.facility_id &&
      data.location_id !== data.facility_id
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["facility_id"],
        message: "location_id and facility_id must match when both are provided",
      });
    }
  });

export const inventoryTransactionsQuerySchema = z
  .object({
    location_id: z.string().trim().max(128).optional(),
    facility_id: z.string().trim().max(128).optional(),
    item_id: z.string().trim().max(128).optional(),
    type: z.enum(["IN", "OUT", "USE", "ADJUST"]).optional(),
    limit: z.coerce.number().int().min(1).max(500).optional().default(100),
  })
  .superRefine((data, ctx) => {
    if (
      data.location_id &&
      data.facility_id &&
      data.location_id !== data.facility_id
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["facility_id"],
        message: "location_id and facility_id must match when both are provided",
      });
    }
  });

export const createInventoryItemSchema = z
  .object({
    location_id: optionalFacilityIdField,
    facility_id: optionalFacilityIdField,
    category: nonEmptyTrimmedString(100).optional().default("Facility"),
    item_name: nonEmptyTrimmedString(200),
    quantity: z.coerce
      .number()
      .finite("Quantity must be a finite number")
      .min(0, "Quantity cannot be negative"),
    unit: nonEmptyTrimmedString(64).optional().default("pcs"),
    brought_by: optionalNullableString(200),
    low_stock_limit: z.coerce.number().int().min(0).max(1_000_000).optional(),
    min_threshold: z.coerce.number().int().min(0).max(1_000_000).optional(),
    qr_data: optionalNullableString(500),
    brand: optionalNullableString(120),
    sku_upc: optionalNullableString(128),
    unit_size: optionalNullableString(160),
    storage_notes: optionalNullableString(500),
    description: optionalNullableString(1000),
    tags: productTagsSchema,
    profile_source: profileSourceSchema.optional(),
  })
  .superRefine((data, ctx) => {
    if (!data.location_id && !data.facility_id) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["location_id"],
        message: "A facility identifier (location_id or facility_id) is required",
      });
    }
    if (
      data.location_id &&
      data.facility_id &&
      data.location_id !== data.facility_id
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["facility_id"],
        message: "location_id and facility_id must match when both are provided",
      });
    }
  });

/**
 * Metadata update schema for PUT/PATCH /api/inventory/:id.
 * Direct `quantity` overwrites are retired (DATA-01): `quantity` is accepted at
 * schema parsing only so route handlers check tenant/facility authorization first,
 * then reject raw quantity overwrites with a structured error.
 */
export const updateInventoryItemSchema = z
  .object({
    item_name: nonEmptyTrimmedString(200).optional(),
    category: nonEmptyTrimmedString(100).optional(),
    unit: nonEmptyTrimmedString(64).optional(),
    brought_by: optionalNullableString(200),
    low_stock_limit: z.coerce.number().int().min(0).max(1_000_000).optional(),
    min_threshold: z.coerce.number().int().min(0).max(1_000_000).optional(),
    qr_data: optionalNullableString(500),
    brand: optionalNullableString(120),
    sku_upc: optionalNullableString(128),
    unit_size: optionalNullableString(160),
    storage_notes: optionalNullableString(500),
    description: optionalNullableString(1000),
    tags: productTagsSchema,
    profile_source: profileSourceSchema.optional(),
    quantity: z.unknown().optional(),
  })
  .refine(
    (data) =>
      data.item_name !== undefined ||
      data.category !== undefined ||
      data.unit !== undefined ||
      data.brought_by !== undefined ||
      data.low_stock_limit !== undefined ||
      data.min_threshold !== undefined ||
      data.qr_data !== undefined ||
      data.brand !== undefined ||
      data.sku_upc !== undefined ||
      data.unit_size !== undefined ||
      data.storage_notes !== undefined ||
      data.description !== undefined ||
      data.tags !== undefined ||
      data.profile_source !== undefined ||
      data.quantity !== undefined,
    {
      message: "At least one updatable inventory field must be provided",
    }
  );

export const inventoryTransactionItemSchema = z.object({
  id: nonEmptyTrimmedString(128),
  quantity_change: z.coerce.number().finite("quantity_change must be a finite number"),
});

export const inventoryTransactionBodySchema = z
  .object({
    client_id: optionalNullableString(128),
    use_case: optionalNullableString(500),
    location_id: optionalNullableString(128),
    facility_id: optionalNullableString(128),
    type: z.enum(["IN", "OUT", "USE", "ADJUST"]),
    image_url: optionalNullableString(2000),
    items: z.array(inventoryTransactionItemSchema).min(1).max(100),
  })
  .superRefine((data, ctx) => {
    const locId = data.location_id?.trim() || null;
    const facId = data.facility_id?.trim() || null;
    if (locId && facId && locId !== facId) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["facility_id"],
        message: "location_id and facility_id must match when both are provided",
      });
    }

    data.items.forEach((item, index) => {
      if (data.type === "ADJUST") {
        if (item.quantity_change === 0) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ["items", index, "quantity_change"],
            message: "ADJUST transactions require a non-zero quantity_change",
          });
        }
      } else if (item.quantity_change <= 0) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["items", index, "quantity_change"],
          message: `quantity_change must be a positive number for ${data.type} transactions`,
        });
      }
    });
  });

export const inventoryAdjustBodySchema = z.object({
  delta: z.coerce
    .number()
    .finite("delta must be a finite number")
    .refine((val) => val !== 0, "delta must be non-zero"),
  type: z.enum(["IN", "OUT", "USE", "ADJUST"]).optional(),
  client_id: optionalNullableString(128),
  use_case: optionalNullableString(500),
});

export const inventoryVisionBodySchema = z
  .object({
    image_base64: z.string().min(10).max(8_000_000),
    location_id: optionalFacilityIdField,
    facility_id: optionalFacilityIdField,
  })
  .superRefine((data, ctx) => {
    if (!data.location_id && !data.facility_id) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["location_id"],
        message: "A facility identifier (location_id or facility_id) is required",
      });
    }
    if (
      data.location_id &&
      data.facility_id &&
      data.location_id !== data.facility_id
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["facility_id"],
        message: "location_id and facility_id must match when both are provided",
      });
    }
  });

export const inventoryReorderBodySchema = z
  .object({
    location_id: z.string().trim().max(128).optional(),
    facility_id: z.string().trim().max(128).optional(),
  })
  .optional()
  .default({});

export const inventoryProfileProposeBodySchema = z
  .object({
    imageBase64: z.string().min(10).max(8_000_000).optional(),
    image_base64: z.string().min(10).max(8_000_000).optional(),
    mimeType: z.enum(ALLOWED_IMAGE_MIME_TYPES).optional(),
    mime_type: z.enum(ALLOWED_IMAGE_MIME_TYPES).optional(),
    facilityId: optionalFacilityIdField,
    facility_id: optionalFacilityIdField,
    location_id: optionalFacilityIdField,
    barcode: optionalNullableString(128),
    staffNotes: optionalNullableString(1000),
    staff_notes: optionalNullableString(1000),
    source: z.enum(["ai_camera", "ai_upload"]).optional().default("ai_camera"),
  })
  .superRefine((data, ctx) => {
    const img = data.imageBase64 ?? data.image_base64;
    if (!img || img.trim().length < 10) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["imageBase64"],
        message: "imageBase64 is required and must contain a valid image payload",
      });
    }

    const facilityCandidates = [data.facilityId, data.facility_id, data.location_id].filter(
      (v): v is string => typeof v === "string" && v.trim().length > 0
    );
    const uniqueFacilities = new Set(facilityCandidates);
    if (uniqueFacilities.size > 1) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["facilityId"],
        message: "facilityId, facility_id, and location_id must match when multiple are provided",
      });
    }
  });

export const inventoryProfileCommitEntrySchema = z
  .object({
    action: z.enum(["create_new", "restock_existing"]).optional(),
    matched_item_id: optionalNullableString(128),
    enrich_existing: z.boolean().optional().default(true),
    name: nonEmptyTrimmedString(200),
    brand: optionalNullableString(120),
    category: nonEmptyTrimmedString(100).optional().default("Facility"),
    sku_upc: optionalNullableString(128),
    unit: nonEmptyTrimmedString(64).optional().default("pcs"),
    unit_size: optionalNullableString(160),
    suggested_min_threshold: z.coerce.number().int().min(0).max(1_000_000).optional(),
    low_stock_limit: z.coerce.number().int().min(0).max(1_000_000).optional(),
    storage_notes: optionalNullableString(500),
    description: optionalNullableString(1000),
    tags: productTagsSchema.default([]),
    quantity: z.coerce
      .number()
      .finite("Quantity must be a finite number")
      .min(0, "Quantity cannot be negative")
      .max(1_000_000),
    qr_data: optionalNullableString(500),
    brought_by: optionalNullableString(200),
    profile_source: profileSourceSchema.optional(),
    agent_reasoning: optionalNullableString(1000),
  })
  .superRefine((entry, ctx) => {
    const resolvedAction =
      entry.action ?? (entry.matched_item_id ? "restock_existing" : "create_new");

    if (resolvedAction === "restock_existing") {
      if (!entry.matched_item_id || entry.matched_item_id.trim().length === 0) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["matched_item_id"],
          message: "matched_item_id is required when restocking an existing inventory item",
        });
      }
      if (entry.quantity <= 0) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["quantity"],
          message: "quantity must be a positive number when restocking an existing item",
        });
      }
    }
  });

export const inventoryProfileCommitBodySchema = z
  .object({
    facilityId: optionalFacilityIdField,
    facility_id: optionalFacilityIdField,
    location_id: optionalFacilityIdField,
    use_case: optionalNullableString(500),
    brought_by: optionalNullableString(200),
    source: z.enum(["ai_camera", "ai_upload", "manual"]).optional().default("ai_camera"),
    profiles: z.array(inventoryProfileCommitEntrySchema).min(1).max(50),
  })
  .superRefine((data, ctx) => {
    const facilityCandidates = [data.facilityId, data.facility_id, data.location_id].filter(
      (v): v is string => typeof v === "string" && v.trim().length > 0
    );
    if (facilityCandidates.length === 0) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["facility_id"],
        message: "A facility identifier (facilityId, facility_id, or location_id) is required",
      });
    }
    if (new Set(facilityCandidates).size > 1) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["facility_id"],
        message: "facilityId, facility_id, and location_id must match when multiple are provided",
      });
    }
  });

export type InventoryListQuery = z.infer<typeof inventoryListQuerySchema>;
export type InventoryTransactionsQuery = z.infer<typeof inventoryTransactionsQuerySchema>;
export type CreateInventoryItemInput = z.infer<typeof createInventoryItemSchema>;
export type UpdateInventoryItemInput = z.infer<typeof updateInventoryItemSchema>;
export type InventoryTransactionBody = z.infer<typeof inventoryTransactionBodySchema>;
export type InventoryAdjustBody = z.infer<typeof inventoryAdjustBodySchema>;
export type InventoryVisionBody = z.infer<typeof inventoryVisionBodySchema>;
export type InventoryReorderBody = z.infer<typeof inventoryReorderBodySchema>;
export type InventoryProfileProposeBody = z.infer<typeof inventoryProfileProposeBodySchema>;
export type InventoryProfileCommitEntry = z.infer<typeof inventoryProfileCommitEntrySchema>;
export type InventoryProfileCommitBody = z.infer<typeof inventoryProfileCommitBodySchema>;
