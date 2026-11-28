import { z } from "zod";

const nonEmptyTrimmedString = (max = 255) => z.string().trim().min(1).max(max);
const optionalNullableString = (max = 2000) =>
  z.string().trim().max(max).optional().nullable();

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

export type InventoryListQuery = z.infer<typeof inventoryListQuerySchema>;
export type InventoryTransactionsQuery = z.infer<typeof inventoryTransactionsQuerySchema>;
export type CreateInventoryItemInput = z.infer<typeof createInventoryItemSchema>;
export type UpdateInventoryItemInput = z.infer<typeof updateInventoryItemSchema>;
export type InventoryTransactionBody = z.infer<typeof inventoryTransactionBodySchema>;
export type InventoryAdjustBody = z.infer<typeof inventoryAdjustBodySchema>;
export type InventoryVisionBody = z.infer<typeof inventoryVisionBodySchema>;
export type InventoryReorderBody = z.infer<typeof inventoryReorderBodySchema>;
