import crypto from "crypto";
import { Type } from "@google/genai";
import type Database from "better-sqlite3";
import { Router } from "express";
import { getAiClient } from "../services/ai.js";

export function createOperationsRouter(db: Database.Database): Router {
  const router = Router();

  router.post("/api/action", async (req, res) => {
    try {
      const ai = getAiClient();
      if (!ai) {
        return res
          .status(503)
          .json({ error: "AI service is not configured (GEMINI_API_KEY is unset)" });
      }
      const { text, imageBase64, user_id, site_id } = req.body;

      const parts: any[] = [];
      if (text) {
        parts.push({ text });
      }
      if (imageBase64) {
        parts.push({
          inlineData: {
            mimeType: "image/jpeg",
            data: imageBase64.split(",")[1] || imageBase64,
          },
        });
      }

      const flashResponse = await ai.models.generateContent({
        model: "gemini-3-flash-preview",
        contents: { parts },
        config: {
          systemInstruction:
            "You are an AI assistant for a nonprofit operations team. Extract a clear summary, identify any actionable tasks or maintenance issues, and suggest routing tags from the provided text or image.",
        },
      });

      const flashSummary = flashResponse.text || "";

      const logId = crypto.randomUUID();
      db.prepare(
        "INSERT INTO Logs (id, user_id, site_id, raw_content, ai_summary, tags, needs_sync) VALUES (?, ?, ?, ?, ?, ?, ?)"
      ).run(logId, user_id || "u1", site_id || "loc1", text || "[Image Data]", flashSummary, "[]", 0);

      const proResponse = await ai.models.generateContent({
        model: "gemini-3.1-pro-preview",
        contents: `Analyze this log summary and determine if a task/work order needs to be created.
        Summary: ${flashSummary}

        If a task is needed, output a JSON object with:
        - needsTask: boolean
        - assigned_to_role: string (e.g., "Facilities", "Director", "Site Lead", "HR")
        - priority: string ("Low", "Medium", "High", "Critical")
        - description: string

        If no task is needed, output { "needsTask": false }`,
        config: {
          responseMimeType: "application/json",
          responseSchema: {
            type: Type.OBJECT,
            properties: {
              needsTask: { type: Type.BOOLEAN },
              assigned_to_role: { type: Type.STRING },
              priority: { type: Type.STRING },
              description: { type: Type.STRING },
            },
            required: ["needsTask"],
          },
        },
      });

      let taskCreated = false;
      try {
        const proResult = JSON.parse(proResponse.text || "{}");
        if (proResult.needsTask) {
          const taskId = crypto.randomUUID();
          db.prepare(
            "INSERT INTO Tasks_WorkOrders (id, created_by, site_id, assigned_to_role, priority, status, description, linked_log_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?)"
          ).run(
            taskId,
            user_id || "system",
            site_id || "loc1",
            proResult.assigned_to_role || "Facilities",
            proResult.priority || "Medium",
            "Open",
            proResult.description || "Auto-generated task",
            logId
          );
          taskCreated = true;
        }
      } catch (e) {
        console.error("Failed to parse Pro response:", e);
      }

      res.json({ success: true, logId, summary: flashSummary, taskCreated });
    } catch (error) {
      console.error("Action API Error:", error);
      res.status(500).json({ error: "Failed to process action" });
    }
  });

  router.get("/api/logs", (req, res) => {
    try {
      const { site_id, limit = "50" } = req.query;
      const numericLimit = Number(limit);
      let query = "SELECT * FROM Logs ORDER BY created_at DESC LIMIT ?";
      let params: (string | number)[] = [numericLimit];

      if (typeof site_id === "string" && site_id.length > 0) {
        query = "SELECT * FROM Logs WHERE site_id = ? ORDER BY created_at DESC LIMIT ?";
        params = [site_id, numericLimit];
      }

      const logs = db.prepare(query).all(...params);
      res.json({ logs });
    } catch (error) {
      console.error("GET /api/logs error:", error);
      res.status(500).json({ error: "Failed to fetch logs" });
    }
  });

  router.get("/api/tasks", (req, res) => {
    try {
      const { site_id, status, assigned_to_role, limit = 50 } = req.query;
      const conditions: string[] = [];
      const params: unknown[] = [];

      if (site_id) {
        conditions.push("site_id = ?");
        params.push(site_id);
      }
      if (status) {
        conditions.push("status = ?");
        params.push(status);
      }
      if (assigned_to_role) {
        conditions.push("assigned_to_role = ?");
        params.push(assigned_to_role);
      }

      let query = "SELECT * FROM Tasks_WorkOrders";
      if (conditions.length > 0) {
        query += " WHERE " + conditions.join(" AND ");
      }
      query += " ORDER BY created_at DESC LIMIT ?";
      params.push(Number(limit));

      const tasks = db.prepare(query).all(...params);
      res.json({ tasks });
    } catch (error) {
      console.error("GET /api/tasks error:", error);
      res.status(500).json({ error: "Failed to fetch tasks" });
    }
  });

  return router;
}
