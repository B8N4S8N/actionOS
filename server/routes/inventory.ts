import crypto from "crypto";
import { Type } from "@google/genai";
import type Database from "better-sqlite3";
import { Router } from "express";
import { getAiClient } from "../services/ai.js";

export function createInventoryRouter(db: Database.Database): Router {
  const router = Router();

  router.get("/api/inventory", (req, res) => {
    const { category, location_id } = req.query;
    let query =
      "SELECT i.*, l.name as location_name FROM Inventory i JOIN Locations l ON i.location_id = l.id";
    const params: unknown[] = [];
    if (category || location_id) {
      query += " WHERE";
      if (category) {
        query += " i.category = ?";
        params.push(category);
      }
      if (location_id) {
        if (category) query += " AND";
        query += " i.location_id = ?";
        params.push(location_id);
      }
    }
    const items = db.prepare(query).all(...params);
    res.json(items);
  });

  router.post("/api/inventory", (req, res) => {
    const {
      location_id,
      category,
      item_name,
      quantity,
      unit,
      updated_by,
      brought_by,
      low_stock_limit,
      qr_data,
    } = req.body;
    const id = crypto.randomUUID();
    db.prepare(
      "INSERT INTO Inventory (id, location_id, category, item_name, quantity, unit, updated_by, brought_by, low_stock_limit, qr_data) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
    ).run(
      id,
      location_id,
      category,
      item_name,
      quantity,
      unit,
      updated_by,
      brought_by || null,
      low_stock_limit || 10,
      qr_data || null
    );
    res.json({ success: true, id });
  });

  router.put("/api/inventory/:id", (req, res) => {
    const { id } = req.params;
    const { quantity, updated_by } = req.body;
    db.prepare(
      "UPDATE Inventory SET quantity = ?, updated_by = ?, last_updated = CURRENT_TIMESTAMP WHERE id = ?"
    ).run(quantity, updated_by, id);
    res.json({ success: true });
  });

  router.post("/api/inventory/transaction", (req, res) => {
    const { staff_id, client_id, use_case, type, items, image_url } = req.body;
    const id = crypto.randomUUID();
    const items_json = JSON.stringify(items);

    db.transaction(() => {
      db.prepare(
        `
        INSERT INTO Inventory_Transactions (id, staff_id, client_id, use_case, type, items_json, image_url)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `
      ).run(id, staff_id, client_id || null, use_case || null, type, items_json, image_url || null);

      for (const item of items) {
        if (type === "OUT" || type === "USE") {
          db.prepare("UPDATE Inventory SET quantity = quantity - ? WHERE id = ?").run(
            item.quantity_change,
            item.id
          );
        } else if (type === "IN") {
          db.prepare("UPDATE Inventory SET quantity = quantity + ? WHERE id = ?").run(
            item.quantity_change,
            item.id
          );
        }
      }
    })();

    res.json({ success: true, id });
  });

  router.get("/api/inventory/transactions", (_req, res) => {
    const txs = db
      .prepare("SELECT * FROM Inventory_Transactions ORDER BY created_at DESC LIMIT 100")
      .all();
    res.json(txs);
  });

  router.post("/api/inventory/vision", async (req, res) => {
    try {
      const ai = getAiClient();
      if (!ai) {
        return res
          .status(503)
          .json({ error: "AI service is not configured (GEMINI_API_KEY is unset)" });
      }
      const { image_base64, location_id } = req.body;

      const items = db
        .prepare("SELECT item_name FROM Inventory WHERE location_id = ?")
        .all(location_id) as any[];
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
    } catch (error: any) {
      console.error("Vision API Error:", error);
      res.status(500).json({ error: error.message });
    }
  });

  router.post("/api/inventory/reorder-intelligence", async (_req, res) => {
    try {
      const ai = getAiClient();
      if (!ai) {
        return res
          .status(503)
          .json({ error: "AI service is not configured (GEMINI_API_KEY is unset)" });
      }
      const txs = db
        .prepare(
          "SELECT * FROM Inventory_Transactions WHERE created_at >= date('now', '-30 days')"
        )
        .all();
      const inventory = db.prepare("SELECT * FROM Inventory").all();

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
    } catch (error: any) {
      console.error("Reorder Intelligence API Error:", error);
      res.status(500).json({ error: error.message });
    }
  });

  return router;
}
