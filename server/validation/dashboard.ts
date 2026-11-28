import { z } from "zod";
import {
  DASHBOARD_MODULE_KEYS,
  resolveModuleByKeyOrEntitlement,
  type DashboardModuleKey,
  type ModuleOverrideSetting,
} from "../../shared/modules.js";

export const dashboardModuleKeySchema = z.enum(DASHBOARD_MODULE_KEYS);

export const dashboardWidthSchema = z.enum(["half", "full"]);

export const layoutItemSchema = z.object({
  moduleKey: dashboardModuleKeySchema,
  visible: z.boolean(),
  width: dashboardWidthSchema,
  order: z.coerce.number().int().min(0).max(100),
});

export type LayoutItemInput = z.infer<typeof layoutItemSchema>;

function ensureUniqueModuleKeys(items: LayoutItemInput[], ctx: z.RefinementCtx): void {
  const seen = new Set<DashboardModuleKey>();
  for (let i = 0; i < items.length; i += 1) {
    const key = items[i].moduleKey;
    if (seen.has(key)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: [i, "moduleKey"],
        message: `Duplicate moduleKey "${key}" in layout.`,
      });
    }
    seen.add(key);
  }
}

export const saveLayoutSchema = z
  .union([
    z.object({
      layout: z.array(layoutItemSchema).min(1).max(DASHBOARD_MODULE_KEYS.length),
    }),
    z.object({
      items: z.array(layoutItemSchema).min(1).max(DASHBOARD_MODULE_KEYS.length),
    }),
  ])
  .transform((val) => ("layout" in val ? val.layout : val.items))
  .superRefine(ensureUniqueModuleKeys)
  .transform((layout) => ({ layout }));

export type SaveLayoutInput = z.infer<typeof saveLayoutSchema>;

const optionalNullableText = (max: number) =>
  z.string().trim().max(max).optional().nullable();

export const createTemplateSchema = z
  .object({
    name: z.string().trim().min(1).max(120),
    description: optionalNullableText(500),
    roleId: optionalNullableText(64),
    facilityId: optionalNullableText(128),
    isDefault: z.boolean().optional().default(false),
    presetId: optionalNullableText(128),
    layout: z.array(layoutItemSchema).min(1).max(DASHBOARD_MODULE_KEYS.length).optional(),
  })
  .superRefine((data, ctx) => {
    if (!data.presetId && (!data.layout || data.layout.length === 0)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["layout"],
        message: "Provide either a non-empty layout array or a valid presetId.",
      });
    }
    if (data.layout) {
      ensureUniqueModuleKeys(data.layout, ctx);
    }
  });

export type CreateTemplateInput = z.infer<typeof createTemplateSchema>;

export const updateTemplateSchema = z
  .object({
    name: z.string().trim().min(1).max(120).optional(),
    description: optionalNullableText(500),
    roleId: optionalNullableText(64),
    facilityId: optionalNullableText(128),
    isDefault: z.boolean().optional(),
    layout: z.array(layoutItemSchema).min(1).max(DASHBOARD_MODULE_KEYS.length).optional(),
  })
  .superRefine((data, ctx) => {
    const hasAnyField =
      data.name !== undefined ||
      data.description !== undefined ||
      data.roleId !== undefined ||
      data.facilityId !== undefined ||
      data.isDefault !== undefined ||
      data.layout !== undefined;
    if (!hasAnyField) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["name"],
        message: "At least one template field must be provided for update.",
      });
    }
    if (data.layout) {
      ensureUniqueModuleKeys(data.layout, ctx);
    }
  });

export type UpdateTemplateInput = z.infer<typeof updateTemplateSchema>;

export const templateIdParamSchema = z.object({
  id: z.string().trim().min(1).max(128),
});

export const grantUserIdParamSchema = z.object({
  userId: z.string().trim().min(1).max(128),
});

const rawEntitlementEntrySchema = z.object({
  moduleKey: z.string().trim().min(1).max(64),
  enabled: z.boolean(),
});

export interface NormalizedEntitlementUpdate {
  moduleKey: DashboardModuleKey;
  enabled: boolean;
}

export const updateEntitlementsSchema = z
  .union([
    z.object({
      entitlements: z.array(rawEntitlementEntrySchema).min(1).max(32),
    }),
    z.object({
      entitlements: z.record(z.string(), z.boolean()),
    }),
    rawEntitlementEntrySchema,
  ])
  .superRefine((val, ctx) => {
    const entries: Array<{ moduleKey: string; enabled: boolean }> =
      "entitlements" in val
        ? Array.isArray(val.entitlements)
          ? val.entitlements
          : Object.entries(val.entitlements).map(([moduleKey, enabled]) => ({
              moduleKey,
              enabled,
            }))
        : [val];

    if (entries.length === 0) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["entitlements"],
        message: "At least one module entitlement update is required.",
      });
      return;
    }

    for (let i = 0; i < entries.length; i += 1) {
      const resolved = resolveModuleByKeyOrEntitlement(entries[i].moduleKey);
      if (!resolved) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["entitlements", i, "moduleKey"],
          message: `Unknown module key "${entries[i].moduleKey}".`,
        });
      }
    }
  })
  .transform((val): { updates: NormalizedEntitlementUpdate[] } => {
    const entries: Array<{ moduleKey: string; enabled: boolean }> =
      "entitlements" in val
        ? Array.isArray(val.entitlements)
          ? val.entitlements
          : Object.entries(val.entitlements).map(([moduleKey, enabled]) => ({
              moduleKey,
              enabled,
            }))
        : [val];

    const deduped = new Map<DashboardModuleKey, boolean>();
    for (const entry of entries) {
      const resolved = resolveModuleByKeyOrEntitlement(entry.moduleKey);
      if (resolved) {
        deduped.set(resolved.key, entry.enabled);
      }
    }
    return {
      updates: Array.from(deduped.entries()).map(([moduleKey, enabled]) => ({
        moduleKey,
        enabled,
      })),
    };
  });

export type UpdateEntitlementsInput = z.infer<typeof updateEntitlementsSchema>;

const overrideEffectSettingSchema = z.enum(["grant", "revoke", "inherit"]);

const overrideEntrySchema = z.object({
  moduleKey: dashboardModuleKeySchema,
  effect: overrideEffectSettingSchema,
});

export interface NormalizedOverrideUpdate {
  moduleKey: DashboardModuleKey;
  effect: ModuleOverrideSetting;
}

export const updateUserGrantsSchema = z
  .union([
    z.object({
      overrides: z.array(overrideEntrySchema).min(1).max(DASHBOARD_MODULE_KEYS.length),
    }),
    z.object({
      overrides: z.record(z.string(), overrideEffectSettingSchema),
    }),
  ])
  .superRefine((val, ctx) => {
    if (!Array.isArray(val.overrides)) {
      const keys = Object.keys(val.overrides);
      if (keys.length === 0) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["overrides"],
          message: "At least one module override must be provided.",
        });
        return;
      }
      for (const k of keys) {
        if (!dashboardModuleKeySchema.safeParse(k).success) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ["overrides", k],
            message: `Unknown module key "${k}".`,
          });
        }
      }
    }
  })
  .transform((val): { overrides: NormalizedOverrideUpdate[] } => {
    if (Array.isArray(val.overrides)) {
      const map = new Map<DashboardModuleKey, ModuleOverrideSetting>();
      for (const item of val.overrides) {
        map.set(item.moduleKey, item.effect);
      }
      return {
        overrides: Array.from(map.entries()).map(([moduleKey, effect]) => ({
          moduleKey,
          effect,
        })),
      };
    }

    return {
      overrides: Object.entries(val.overrides).map(([moduleKey, effect]) => ({
        moduleKey: moduleKey as DashboardModuleKey,
        effect,
      })),
    };
  });

export type UpdateUserGrantsInput = z.infer<typeof updateUserGrantsSchema>;
