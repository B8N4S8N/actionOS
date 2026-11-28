import crypto from "crypto";
import { Type } from "@google/genai";
import type Database from "better-sqlite3";
import { Router } from "express";
import {
  getAuthContext,
  verifyFacilityAccess,
  type AuthGuards,
} from "../middleware/auth.js";
import type { RateLimiters } from "../middleware/rate-limit.js";
import { validate } from "../middleware/validate.js";
import { getAiClient } from "../services/ai.js";
import {
  createInventorySchema,
  idParamSchema,
  inventoryQuerySchema,
  inventoryTransactionSchema,
  inventoryVisionSchema,
  updateInventorySchema,
} from "../validation/schemas.js";

export function createInventoryRouter(
  db: Database.Database,
  guards: AuthGuards,
  rateLimiters: RateLimiters
): Router {
  const router = Router();

  router.get(
    "/api/inventory",
    guards.requireAuth,
    guards.requireTenant,
    guards.requireCapability("inventory:read"),
    validate({ query: inventoryQuerySchema }),
    (_req, res) => {
      const authContext = getAuthContext(res);
      const { category, location_id } = (res.locals.validatedQuery ?? {}) as {
        category?: string;
        location_id?: string;
      };

      if (location_id) {
        const facilityCheck = verifyFacilityAccess(db, authContext, location_id);
        if (!facilityCheck.ok) {
          return res.status(facilityCheck.status).json({
            error: facilityCheck.error,
            code: facilityCheck.code,
          });
        }
      }

      const conditions: string[] = ["i.organization_id = ?"];
      const params: unknown[] = [authContext.organizationId];

      if (category) {
        conditions.push("i.category = ?");
        params.push(category);
      }
      if (location_id) {
        conditions.push("i.location_id = ?");
        params.push(location_id);
      } else if (!authContext.isOrgWide) {
        if (authContext.facilityIds.length === 0) {
          return res.json([]);
        }
        const placeholders = authContext.facilityIds.map(() => "?").join(", ");
        conditions.push(`i.location_id IN (${placeholders})`);
        params.push(...authContext.facilityIds);
      }

      const query = `
        SELECT i.*, l.name as location_name
        FROM Inventory i
        JOIN Locations l ON i.location_id = l.id
        WHERE ${conditions.join(" AND ")}
      `;
      const items = db.prepare(query).all(...params);
      res.json(items);
    }
  );

  router.post(
    "/api/inventory",
    guards.requireAuth,
    guards.requireTenant,
    guards.requireCapability("inventory:write"),
    validate({ body: createInventorySchema }),
    guards.requireFacilityAccess({ bodyField: "location_id", required: true }),
    (req, res) => {
      const authContext = getAuthContext(res);
      const {
        location_id,
        category,
        item_name,
        quantity,
        unit,
        brought_by,
        low_stock_limit,
        qr_data,
      } = req.body;

      const id = crypto.randomUUID();
      db.prepare(
        "INSERT INTO Inventory (id, organization_id, location_id, category, item_name, quantity, unit, updated_by, brought_by, low_stock_limit, qr_data) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
      ).run(
        id,
        authContext.organizationId,
        location_id,
        category,
        item_name,
        quantity,
        unit,
        authContext.userId,
        brought_by || null,
        low_stock_limit ?? 10,
        qr_data || null
      );
      res.json({ success: true, id });
    }
  );

  router.put(
    "/api/inventory/:id",
    guards.requireAuth,
    guards.requireTenant,
    guards.requireCapability("inventory:write"),
    validate({ params: idParamSchema, body: updateInventorySchema }),
    (req, res) => {
      const authContext = getAuthContext(res);
      const { id } = req.params;
      const { quantity } = req.body as { quantity: number };

      const existing = db
        .prepare("SELECT id, organization_id, location_id FROM Inventory WHERE id = ?")
        .get(id) as
        | { id: string; organization_id: string; location_id: string | null }
        | undefined;

      if (!existing) {
        return res.status(404).json({ error: "Inventory item not found", code: "NOT_FOUND" });
      }
      if (existing.organization_id !== authContext.organizationId) {
        return res.status(403).json({
          error: "Access denied: inventory item belongs to a different organization.",
          code: "FORBIDDEN_TENANT",
        });
      }
      if (existing.location_id) {
        const facilityCheck = verifyFacilityAccess(db, authContext, existing.location_id);
        if (!facilityCheck.ok) {
          return res.status(facilityCheck.status).json({
            error: facilityCheck.error,
            code: facilityCheck.code,
          });
        }
      }

      db.prepare(
        "UPDATE Inventory SET quantity = ?, updated_by = ?, last_updated = CURRENT_TIMESTAMP WHERE id = ? AND organization_id = ?"
      ).run(quantity, authContext.userId, id, authContext.organizationId);
      res.json({ success: true });
    }
  );

  router.post(
    "/api/inventory/transaction",
    guards.requireAuth,
    guards.requireTenant,
    guards.requireCapability("inventory:write"),
    validate({ body: inventoryTransactionSchema }),
    (req, res) => {
      const authContext = getAuthContext(res);
      const { client_id, use_case, type, items, image_url } = req.body as {
        client_id?: string | null;
        use_case?: string | null;
        type: "IN" | "OUT" | "USE";
        items: Array<{ id: string; quantity_change: number }>;
        image_url?: string | null;
      };

      if (client_id) {
        const client = db
          .prepare("SELECT id, organization_id FROM Clients WHERE id = ?")
          .get(client_id) as { id: string; organization_id: string } | undefined;
        if (!client) {
          return res.status(404).json({ error: "Client not found", code: "NOT_FOUND" });
        }
        if (client.organization_id !== authContext.organizationId) {
          return res.status(403).json({
            error: "Access denied: client belongs to a different organization.",
            code: "FORBIDDEN_TENANT",
          });
        }
      }

      let primaryLocationId: string | null = authContext.facilityId;

      for (const item of items) {
        const dbItem = db
          .prepare("SELECT id, organization_id, location_id FROM Inventory WHERE id = ?")
          .get(item.id) as
          | { id: string; organization_id: string; location_id: string | null }
          | undefined;

        if (!dbItem) {
          return res.status(404).json({
            error: `Inventory item ${item.id} not found`,
            code: "NOT_FOUND",
          });
        }
        if (dbItem.organization_id !== authContext.organizationId) {
          return res.status(403).json({
            error: "Access denied: inventory item belongs to a different organization.",
            code: "FORBIDDEN_TENANT",
          });
        }
        if (dbItem.location_id) {
          const facilityCheck = verifyFacilityAccess(db, authContext, dbItem.location_id);
          if (!facilityCheck.ok) {
            return res.status(facilityCheck.status).json({
              error: facilityCheck.error,
              code: facilityCheck.code,
            });
          }
          if (!primaryLocationId) {
            primaryLocationId = dbItem.location_id;
          }
        }
      }

      const id = crypto.randomUUID();
      const items_json = JSON.stringify(items);

      db.transaction(() => {
        db.prepare(
          `
          INSERT INTO Inventory_Transactions (id, organization_id, location_id, staff_id, client_id, use_case, type, items_json, image_url)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        `
        ).run(
          id,
          authContext.organizationId,
          primaryLocationId,
          authContext.userId,
          client_id || null,
          use_case || null,
          type,
          items_json,
          image_url || null
        );

        for (const item of items) {
          if (type === "OUT" || type === "USE") {
            db.prepare(
              "UPDATE Inventory SET quantity = quantity - ?, updated_by = ?, last_updated = CURRENT_TIMESTAMP WHERE id = ? AND organization_id = ?"
            ).run(item.quantity_change, authContext.userId, item.id, authContext.organizationId);
          } else if (type === "IN") {
            db.prepare(
              "UPDATE Inventory SET quantity = quantity + ?, updated_by = ?, last_updated = CURRENT_TIMESTAMP WHERE id = ? AND organization_id = ?"
            ).run(item.quantity_change, authContext.userId, item.id, authContext.organizationId);
          }
        }
      })();

      res.json({ success: true, id });
    }
  );

  router.get(
    "/api/inventory/transactions",
    guards.requireAuth,
    guards.requireTenant,
    guards.requireCapability("inventory:read"),
    (_req, res) => {
      const authContext = getAuthContext(res);
      if (authContext.isOrgWide) {
        const txs = db
          .prepare(
            "SELECT * FROM Inventory_Transactions WHERE organization_id = ? ORDER BY created_at DESC LIMIT 100"
          )
          .all(authContext.organizationId);
        return res.json(txs);
      }

      if (authContext.facilityIds.length === 0) {
        return res.json([]);
      }

      const placeholders = authContext.facilityIds.map(() => "?").join(", ");
      const txs = db
        .prepare(
          `SELECT * FROM Inventory_Transactions WHERE organization_id = ? AND (location_id IS NULL OR location_id IN (${placeholders})) ORDER BY created_at DESC LIMIT 100`
        )
        .all(authContext.organizationId, ...authContext.facilityIds);
      res.json(txs);
    }
  );

  router.post(
    "/api/inventory/vision",
    rateLimiters.aiRateLimiter,
    guards.requireAuth,
    guards.requireTenant,
    guards.requireCapability("inventory:write"),
    validate({ body: inventoryVisionSchema }),
    guards.requireFacilityAccess({ bodyField: "location_id", required: true }),
    async (req, res) => {
      try {
        const authContext = getAuthContext(res);
        const ai = getAiClient();
        if (!ai) {
          return res
            .status(503)
            .json({ error: "AI service is not configured (GEMINI_API_KEY is unset)" });
        }
        const { image_base64, location_id } = req.body as {
          image_base64: string;
          location_id: string;
        };

        const items = db
          .prepare(
            "SELECT item_name FROM Inventory WHERE location_id = ? AND organization_id = ?"
          )
          .all(location_id, authContext.organizationId) as Array<{ item_name: string }>;
        const dynamicList = items.map((i) => i.item_name).join(", ");

        const prompt = `You are an inventory specialist. Compare this image to our Master List: [${dynamicList}]. Count the items in this pile. Return ONLY a JSON object: {"recognized": [{"name": "item_name", "qty": count}], "unknown": [{"description": "description"}]}. If an item is not in the list, mark as unknown.`;

        const response = await ai.models.generateContent({
          model: "gemini-3.1-flash-preview",
          contents: [
            {
              role: "user",
              parts: [
                {
                  inlineData: {
                    data: image_base64.split(",")[1] || image_base64,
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

        res.json(JSON.parse(response.text || "{}"));
      } catch (error: unknown) {
        console.error("Vision API Error:", error);
        res.status(500).json({
          error: error instanceof Error ? error.message : "Failed to analyze image",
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
    async (_req, res) => {
      try {
        const authContext = getAuthContext(res);
        const ai = getAiClient();
        if (!ai) {
          return res
            .status(503)
            .json({ error: "AI service is not configured (GEMINI_API_KEY is unset)" });
        }
        const txs = db
          .prepare(
            "SELECT * FROM Inventory_Transactions WHERE organization_id = ? AND created_at >= date('now', '-30 days')"
          )
          .all(authContext.organizationId);
        const inventory = db
          .prepare("SELECT * FROM Inventory WHERE organization_id = ?")
          .all(authContext.organizationId);

        const prompt = `
        Analyze these transaction logs over the last 30 days and current inventory levels.
        Identify any items that will run out soon based on their usage rate and current_stock.
        Return ONLY a JSON array of alerts: [{"item_name": "name", "days_left": number, "message": "Based on current usage, you will run out of [item] in X days. Would you like to generate an order sheet?"}]

        Inventory: ${JSON.stringify(inventory)}
        Transactions: ${JSON.stringify(txs)}
      `;

        const response = await ai.models.generateContent({
          model: "gemini-3.1-flash-preview",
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

        res.json(JSON.parse(response.text || "[]"));
      } catch (error: unknown) {
        console.error("Reorder Intelligence API Error:", error);
        res.status(500).json({
          error: error instanceof Error ? error.message : "Failed to analyze reorder intelligence",
        });
      }
    }
  );

  return router;
}
