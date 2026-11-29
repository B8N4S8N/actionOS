import { Type } from "@google/genai";
import type Database from "better-sqlite3";
import { Router, type Request, type Response } from "express";
import {
  resolveOperationalStore,
  type OperationalStore,
} from "../db/operational-store.js";
import { isDatabaseConnectionError } from "../db/postgres.js";
import { getAuthContext, type AuthGuards } from "../middleware/auth.js";
import type { RateLimiters } from "../middleware/rate-limit.js";
import { extractRequestAuditContext } from "../middleware/request-context.js";
import { validate } from "../middleware/validate.js";
import { getAiClient } from "../services/ai.js";
import { createAuditService, type AuditService } from "../services/audit.js";
import {
  createInventoryService,
  InventoryServiceError,
  type InventoryMovementType,
} from "../services/inventory.js";
import {
  proposeProductProfiles,
  type GenerativeAiClient,
} from "../services/product-profile-agent.js";
import {
  createInventoryItemSchema,
  inventoryAdjustBodySchema,
  inventoryIdParamSchema,
  inventoryListQuerySchema,
  inventoryProfileCommitBodySchema,
  inventoryProfileProposeBodySchema,
  inventoryReorderBodySchema,
  inventoryTransactionBodySchema,
  inventoryTransactionsQuerySchema,
  inventoryVisionBodySchema,
  updateInventoryItemSchema,
  type CreateInventoryItemInput,
  type InventoryAdjustBody,
  type InventoryListQuery,
  type InventoryProfileCommitBody,
  type InventoryProfileProposeBody,
  type InventoryReorderBody,
  type InventoryTransactionBody,
  type InventoryTransactionsQuery,
  type InventoryVisionBody,
  type UpdateInventoryItemInput,
} from "../validation/inventory.js";

function handleInventoryError(res: Response, error: unknown, fallbackMessage: string): Response {
  if (error instanceof InventoryServiceError) {
    return res.status(error.status).json({
      error: error.message,
      code: error.code,
      ...(error.details ? { details: error.details } : {}),
    });
  }
  if (isDatabaseConnectionError(error)) {
    return res.status(503).json({
      error: "Database is temporarily unavailable. Please try again shortly.",
      code: "DATABASE_UNREACHABLE",
    });
  }
  console.error("[Inventory] Unexpected error:", error);
  return res.status(500).json({
    error: fallbackMessage,
    code: "INVENTORY_ERROR",
  });
}

function getVisionModelName(): string {
  return (
    process.env.GEMINI_VISION_MODEL?.trim() ||
    process.env.GEMINI_MODEL?.trim() ||
    "gemini-2.5-flash"
  );
}

export function createInventoryRouter(
  storeOrDb: OperationalStore | Database.Database,
  guards: AuthGuards,
  rateLimiters: RateLimiters,
  explicitAuditService?: AuditService
): Router {
  const store = resolveOperationalStore(storeOrDb);
  const router = Router();
  const inventoryService = createInventoryService(store);
  const fallbackAuditService = store.sqliteDb
    ? createAuditService({ sqliteDb: store.sqliteDb })
    : null;

  const resolveAuditService = (req: Request): AuditService => {
    const svc =
      explicitAuditService ??
      (req.app?.locals?.auditService as AuditService | undefined) ??
      fallbackAuditService;
    if (!svc) {
      throw new Error("AuditService is required when running inventory router on PostgreSQL.");
    }
    return svc;
  };

  router.get(
    "/api/inventory",
    guards.requireAuth,
    guards.requireTenant,
    guards.requireCapability("inventory:read"),
    validate({ query: inventoryListQuerySchema }),
    async (_req, res) => {
      try {
        const authContext = getAuthContext(res);
        const query = (res.locals.validatedQuery ?? {}) as InventoryListQuery;
        const facilityId = query.location_id || query.facility_id || null;

        const items = await inventoryService.listItems(authContext, {
          category: query.category,
          facilityId,
          lowStockOnly: query.low_stock_only,
          search: query.search,
        });
        return res.json(items);
      } catch (error) {
        return handleInventoryError(res, error, "Failed to list inventory items.");
      }
    }
  );

  router.get(
    "/api/inventory/low-stock",
    guards.requireAuth,
    guards.requireTenant,
    guards.requireCapability("inventory:read"),
    validate({ query: inventoryListQuerySchema }),
    async (_req, res) => {
      try {
        const authContext = getAuthContext(res);
        const query = (res.locals.validatedQuery ?? {}) as InventoryListQuery;
        const facilityId = query.location_id || query.facility_id || null;

        const items = await inventoryService.listItems(authContext, {
          category: query.category,
          facilityId,
          lowStockOnly: true,
          search: query.search,
        });
        return res.json(items);
      } catch (error) {
        return handleInventoryError(res, error, "Failed to list low-stock items.");
      }
    }
  );

  router.get(
    "/api/inventory/transactions",
    guards.requireAuth,
    guards.requireTenant,
    guards.requireCapability("inventory:read"),
    validate({ query: inventoryTransactionsQuerySchema }),
    async (_req, res) => {
      try {
        const authContext = getAuthContext(res);
        const query = (res.locals.validatedQuery ?? {}) as InventoryTransactionsQuery;
        const facilityId = query.location_id || query.facility_id || null;

        const transactions = await inventoryService.listTransactions(authContext, {
          facilityId,
          itemId: query.item_id ?? null,
          type: query.type,
          limit: query.limit,
        });
        return res.json(transactions);
      } catch (error) {
        return handleInventoryError(res, error, "Failed to list inventory transactions.");
      }
    }
  );

  router.post(
    "/api/inventory",
    guards.requireAuth,
    guards.requireTenant,
    guards.requireCapability("inventory:write"),
    validate({ body: createInventoryItemSchema }),
    async (req, res) => {
      try {
        const authContext = getAuthContext(res);
        const body = req.body as CreateInventoryItemInput;
        const facilityId = (body.location_id ?? body.facility_id)!;
        const threshold = body.low_stock_limit ?? body.min_threshold ?? 10;

        const created = await inventoryService.createItem(
          authContext,
          {
            facilityId,
            category: body.category,
            itemName: body.item_name,
            quantity: body.quantity,
            unit: body.unit,
            broughtBy: body.brought_by ?? null,
            lowStockLimit: threshold,
            qrData: body.qr_data ?? null,
            brand: body.brand ?? null,
            skuUpc: body.sku_upc ?? null,
            unitSize: body.unit_size ?? null,
            storageNotes: body.storage_notes ?? null,
            description: body.description ?? null,
            tags: body.tags,
            profileSource: body.profile_source,
          },
          resolveAuditService(req),
          extractRequestAuditContext(req)
        );

        return res.json({ success: true, id: created.id, item: created });
      } catch (error) {
        return handleInventoryError(res, error, "Failed to create inventory item.");
      }
    }
  );

  router.post(
    "/api/inventory/transaction",
    guards.requireAuth,
    guards.requireTenant,
    guards.requireCapability("inventory:write"),
    validate({ body: inventoryTransactionBodySchema }),
    async (req, res) => {
      try {
        const authContext = getAuthContext(res);
        const body = req.body as InventoryTransactionBody;
        const facilityId = body.location_id || body.facility_id || null;

        const result = await inventoryService.recordTransaction(
          authContext,
          {
            type: body.type,
            items: body.items,
            clientId: body.client_id ?? null,
            useCase: body.use_case ?? null,
            facilityId,
            imageUrl: body.image_url ?? null,
          },
          resolveAuditService(req),
          extractRequestAuditContext(req)
        );

        return res.json({ success: true, id: result.id, transaction: result });
      } catch (error) {
        return handleInventoryError(res, error, "Failed to record inventory transaction.");
      }
    }
  );

  // Multi-stage AI Agentic Product Profile Maker: Propose-Only (DEC-08, DEC-16)
  router.post(
    "/api/inventory/profile/propose",
    rateLimiters.aiRateLimiter,
    guards.requireAuth,
    guards.requireTenant,
    guards.requireCapability("inventory:write"),
    validate({ body: inventoryProfileProposeBodySchema }),
    async (req, res) => {
      try {
        const authContext = getAuthContext(res);
        const body = req.body as InventoryProfileProposeBody;
        const requestedFacilityId =
          body.facilityId ?? body.facility_id ?? body.location_id ?? null;

        if (requestedFacilityId) {
          const facilityCheck = await store.verifyFacilityAccess(
            authContext,
            requestedFacilityId
          );
          if (!facilityCheck.ok) {
            return res.status(facilityCheck.status ?? 403).json({
              error: facilityCheck.error,
              code: facilityCheck.code,
            });
          }
        }

        const existingCatalog = await inventoryService.listItems(authContext, {
          facilityId: requestedFacilityId,
        });
        const resolvedFacilityId =
          requestedFacilityId ?? authContext.facilityId ?? authContext.facilityIds[0] ?? null;

        const injectedAiClient = req.app?.locals?.productProfileAiClient as
          | GenerativeAiClient
          | null
          | undefined;

        const outcome = await proposeProductProfiles({
          imageBase64: (body.imageBase64 ?? body.image_base64)!,
          mimeType: body.mimeType ?? body.mime_type,
          facilityId: resolvedFacilityId,
          barcode: body.barcode ?? null,
          staffNotes: body.staffNotes ?? body.staff_notes ?? null,
          source: body.source,
          existingCatalog,
          ...(injectedAiClient !== undefined ? { aiClient: injectedAiClient } : {}),
        });

        return res.status(outcome.status).json(outcome.payload);
      } catch (error) {
        return handleInventoryError(res, error, "Failed to propose product profiles.");
      }
    }
  );

  // Atomic commit of human-reviewed Product Profiles (DEC-08, DEC-16)
  router.post(
    "/api/inventory/profile/commit",
    guards.requireAuth,
    guards.requireTenant,
    guards.requireCapability("inventory:write"),
    validate({ body: inventoryProfileCommitBodySchema }),
    async (req, res) => {
      try {
        const authContext = getAuthContext(res);
        const body = req.body as InventoryProfileCommitBody;
        const facilityId = (body.facilityId ?? body.facility_id ?? body.location_id)!;

        const result = await inventoryService.commitProductProfiles(
          authContext,
          {
            facilityId,
            useCase: body.use_case ?? null,
            broughtBy: body.brought_by ?? null,
            source: body.source,
            profiles: body.profiles,
          },
          resolveAuditService(req),
          extractRequestAuditContext(req)
        );

        return res.json({ success: true, ...result });
      } catch (error) {
        return handleInventoryError(res, error, "Failed to commit product profiles.");
      }
    }
  );

  router.post(
    "/api/inventory/vision",
    rateLimiters.aiRateLimiter,
    guards.requireAuth,
    guards.requireTenant,
    guards.requireCapability("inventory:write"),
    validate({ body: inventoryVisionBodySchema }),
    async (req, res) => {
      try {
        const authContext = getAuthContext(res);
        const body = req.body as InventoryVisionBody;
        const facilityId = (body.location_id ?? body.facility_id)!;

        const facilityCheck = await store.verifyFacilityAccess(authContext, facilityId);
        if (!facilityCheck.ok) {
          return res.status(facilityCheck.status ?? 403).json({
            error: facilityCheck.error,
            code: facilityCheck.code,
          });
        }

        const ai = getAiClient();
        if (!ai) {
          return res.status(503).json({
            error: "AI vision service is not configured. Use manual stock entry instead.",
            code: "AI_UNAVAILABLE",
            fallback: "manual",
          });
        }

        const facilityItems = await inventoryService.listItems(authContext, { facilityId });
        const dynamicList = facilityItems.map((i) => i.item_name).join(", ");

        const prompt = `You are an inventory specialist. Compare this image to our Master List: [${dynamicList}]. Count the items in this pile. Return ONLY a JSON object: {"recognized": [{"name": "item_name", "qty": count}], "unknown": [{"description": "description"}]}. If an item is not in the list, mark as unknown.`;

        const response = await ai.models.generateContent({
          model: getVisionModelName(),
          contents: [
            {
              role: "user",
              parts: [
                {
                  inlineData: {
                    data: body.image_base64.split(",")[1] || body.image_base64,
                    mimeType: "image/jpeg",
                  },
                },
                { text: prompt },
              ],
            },
          ],
          config: {
            responseMimeType: "application/json",
            responseSchema: {
              type: Type.OBJECT,
              properties: {
                recognized: {
                  type: Type.ARRAY,
                  items: {
                    type: Type.OBJECT,
                    properties: {
                      name: { type: Type.STRING },
                      qty: { type: Type.NUMBER },
                    },
                  },
                },
                unknown: {
                  type: Type.ARRAY,
                  items: {
                    type: Type.OBJECT,
                    properties: {
                      description: { type: Type.STRING },
                    },
                  },
                },
              },
            },
          },
        });

        let parsed: {
          recognized?: Array<{ name?: string; qty?: number }>;
          unknown?: Array<{ description?: string }>;
        };
        try {
          parsed = JSON.parse(response.text || "{}") as typeof parsed;
        } catch {
          return res.status(502).json({
            error: "AI vision returned an unreadable response. Please enter items manually.",
            code: "AI_VISION_INVALID_RESPONSE",
            fallback: "manual",
          });
        }

        const recognized = (Array.isArray(parsed.recognized) ? parsed.recognized : [])
          .filter((entry) => typeof entry?.name === "string" && entry.name.trim().length > 0)
          .map((entry) => {
            const name = entry.name!.trim();
            const rawQty = Number(entry.qty ?? 1);
            const qty = Number.isFinite(rawQty) && rawQty > 0 ? Math.round(rawQty) : 1;
            const matchedItem = facilityItems.find(
              (inv) => inv.item_name.trim().toLowerCase() === name.toLowerCase()
            );
            return {
              name: matchedItem ? matchedItem.item_name : name,
              qty,
              item_id: matchedItem?.id ?? null,
              current_quantity: matchedItem?.quantity ?? null,
              unit: matchedItem?.unit ?? null,
              matched: Boolean(matchedItem),
            };
          });

        const unknown = (Array.isArray(parsed.unknown) ? parsed.unknown : [])
          .filter(
            (entry) => typeof entry?.description === "string" && entry.description.trim().length > 0
          )
          .map((entry) => ({ description: entry.description!.trim() }));

        // Propose-only (DEC-08): never writes stock until a human reviews and submits /api/inventory/transaction
        return res.json({
          status: "proposal",
          requires_confirmation: true,
          location_id: facilityId,
          facility_id: facilityId,
          recognized,
          unknown,
        });
      } catch (error: unknown) {
        if (error instanceof InventoryServiceError || isDatabaseConnectionError(error)) {
          return handleInventoryError(res, error, "Failed to analyze inventory image.");
        }
        console.error("Vision API Error:", error);
        return res.status(503).json({
          error:
            error instanceof Error
              ? error.message
              : "Failed to analyze image. Please enter items manually.",
          code: "AI_VISION_FAILED",
          fallback: "manual",
        });
      }
    }
  );

  router.post(
    "/api/inventory/reorder-intelligence",
    rateLimiters.aiRateLimiter,
    guards.requireAuth,
    guards.requireTenant,
    guards.requireCapability("inventory:write"),
    validate({ body: inventoryReorderBodySchema }),
    async (req, res) => {
      try {
        const authContext = getAuthContext(res);
        const body = (req.body ?? {}) as InventoryReorderBody;
        const facilityId = body.location_id || body.facility_id || null;

        const scopedInventory = await inventoryService.listItems(authContext, { facilityId });
        const lowStockItems = scopedInventory.filter((item) => item.is_low_stock);

        const ai = getAiClient();
        if (!ai) {
          return res.status(503).json({
            error:
              "AI service is not configured (GEMINI_API_KEY is unset). Showing threshold-based alerts.",
            code: "AI_UNAVAILABLE",
            fallback: "threshold_alerts",
            low_stock_items: lowStockItems,
          });
        }

        const txs = await inventoryService.listTransactions(authContext, {
          facilityId,
          limit: 200,
        });

        const prompt = `
        Analyze these recent transaction logs and current inventory levels.
        Identify any items that will run out soon based on their usage rate and current quantity.
        Return ONLY a JSON array of alerts: [{"item_name": "name", "days_left": number, "message": "Based on current usage, you will run out of [item] in X days."}]

        Inventory: ${JSON.stringify(scopedInventory)}
        Transactions: ${JSON.stringify(txs)}
      `;

        const response = await ai.models.generateContent({
          model: getVisionModelName(),
          contents: prompt,
          config: {
            responseMimeType: "application/json",
            responseSchema: {
              type: Type.ARRAY,
              items: {
                type: Type.OBJECT,
                properties: {
                  item_name: { type: Type.STRING },
                  days_left: { type: Type.NUMBER },
                  message: { type: Type.STRING },
                },
              },
            },
          },
        });

        let alerts: unknown = [];
        try {
          alerts = JSON.parse(response.text || "[]");
        } catch {
          alerts = [];
        }

        return res.json(Array.isArray(alerts) ? alerts : []);
      } catch (error: unknown) {
        if (error instanceof InventoryServiceError || isDatabaseConnectionError(error)) {
          return handleInventoryError(res, error, "Failed to analyze reorder intelligence.");
        }
        console.error("Reorder Intelligence API Error:", error);
        return res.status(503).json({
          error:
            error instanceof Error
              ? error.message
              : "Failed to analyze reorder intelligence",
          code: "AI_REORDER_FAILED",
          fallback: "threshold_alerts",
        });
      }
    }
  );

  router.get(
    "/api/inventory/:id",
    guards.requireAuth,
    guards.requireTenant,
    guards.requireCapability("inventory:read"),
    validate({ params: inventoryIdParamSchema }),
    async (req, res) => {
      try {
        const authContext = getAuthContext(res);
        const item = await inventoryService.getItemById(authContext, req.params.id);
        return res.json(item);
      } catch (error) {
        return handleInventoryError(res, error, "Failed to fetch inventory item.");
      }
    }
  );

  const handleUpdateMetadata = async (req: Request, res: Response) => {
    try {
      const authContext = getAuthContext(res);
      const body = req.body as UpdateInventoryItemInput;
      const updated = await inventoryService.updateItemMetadata(
        authContext,
        req.params.id,
        body,
        resolveAuditService(req),
        extractRequestAuditContext(req)
      );
      return res.json({ success: true, id: updated.id, item: updated });
    } catch (error) {
      return handleInventoryError(res, error, "Failed to update inventory item.");
    }
  };

  router.put(
    "/api/inventory/:id",
    guards.requireAuth,
    guards.requireTenant,
    guards.requireCapability("inventory:write"),
    validate({ params: inventoryIdParamSchema, body: updateInventoryItemSchema }),
    handleUpdateMetadata
  );

  router.patch(
    "/api/inventory/:id",
    guards.requireAuth,
    guards.requireTenant,
    guards.requireCapability("inventory:write"),
    validate({ params: inventoryIdParamSchema, body: updateInventoryItemSchema }),
    handleUpdateMetadata
  );

  router.post(
    "/api/inventory/:id/adjust",
    guards.requireAuth,
    guards.requireTenant,
    guards.requireCapability("inventory:write"),
    validate({ params: inventoryIdParamSchema, body: inventoryAdjustBodySchema }),
    async (req, res) => {
      try {
        const authContext = getAuthContext(res);
        const body = req.body as InventoryAdjustBody;
        const resolvedType: InventoryMovementType =
          body.type ?? (body.delta > 0 ? "IN" : "OUT");
        const quantityChange =
          resolvedType === "ADJUST" ? body.delta : Math.abs(body.delta);

        const result = await inventoryService.recordTransaction(
          authContext,
          {
            type: resolvedType,
            items: [{ id: req.params.id, quantity_change: quantityChange }],
            clientId: body.client_id ?? null,
            useCase: body.use_case ?? null,
          },
          resolveAuditService(req),
          extractRequestAuditContext(req)
        );

        return res.json({ success: true, id: result.id, transaction: result });
      } catch (error) {
        return handleInventoryError(res, error, "Failed to adjust inventory quantity.");
      }
    }
  );

  return router;
}
