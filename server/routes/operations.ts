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
  createActionSchema,
  logsQuerySchema,
  tasksQuerySchema,
} from "../validation/schemas.js";

export function createOperationsRouter(
  db: Database.Database,
  guards: AuthGuards,
  rateLimiters: RateLimiters
): Router {
  const router = Router();

  router.post(
    "/api/action",
    rateLimiters.aiRateLimiter,
    guards.requireAuth,
    guards.requireTenant,
    guards.requireCapability("operations:write"),
    validate({ body: createActionSchema }),
    async (req, res) => {
      try {
        const authContext = getAuthContext(res);
        const { text, imageBase64, site_id } = req.body as {
          text?: string | null;
          imageBase64?: string | null;
          site_id?: string | null;
        };

        const targetSiteId = site_id || authContext.facilityId;
        if (targetSiteId) {
          const facilityCheck = verifyFacilityAccess(db, authContext, targetSiteId);
          if (!facilityCheck.ok) {
            return res.status(facilityCheck.status).json({
              error: facilityCheck.error,
              code: facilityCheck.code,
            });
          }
        }

        const ai = getAiClient();
        if (!ai) {
          return res
            .status(503)
            .json({ error: "AI service is not configured (GEMINI_API_KEY is unset)" });
        }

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
          "INSERT INTO Logs (id, organization_id, user_id, site_id, raw_content, ai_summary, tags, needs_sync) VALUES (?, ?, ?, ?, ?, ?, ?, ?)"
        ).run(
          logId,
          authContext.organizationId,
          authContext.userId,
          targetSiteId || null,
          text || "[Image Data]",
          flashSummary,
          "[]",
          0
        );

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
              "INSERT INTO Tasks_WorkOrders (id, organization_id, created_by, site_id, assigned_to_role, priority, status, description, linked_log_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)"
            ).run(
              taskId,
              authContext.organizationId,
              authContext.userId,
              targetSiteId || null,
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
    }
  );

  router.get(
    "/api/logs",
    guards.requireAuth,
    guards.requireTenant,
    guards.requireCapability("operations:read"),
    validate({ query: logsQuerySchema }),
    (_req, res) => {
      try {
        const authContext = getAuthContext(res);
        const { site_id, limit } = (res.locals.validatedQuery ?? {}) as {
          site_id?: string;
          limit?: number;
        };

        if (site_id) {
          const facilityCheck = verifyFacilityAccess(db, authContext, site_id);
          if (!facilityCheck.ok) {
            return res.status(facilityCheck.status).json({
              error: facilityCheck.error,
              code: facilityCheck.code,
            });
          }
        }

        const conditions: string[] = ["organization_id = ?"];
        const params: unknown[] = [authContext.organizationId];

        if (site_id) {
          conditions.push("site_id = ?");
          params.push(site_id);
        } else if (!authContext.isOrgWide) {
          if (authContext.facilityIds.length === 0) {
            return res.json({ logs: [] });
          }
          const placeholders = authContext.facilityIds.map(() => "?").join(", ");
          conditions.push(`site_id IN (${placeholders})`);
          params.push(...authContext.facilityIds);
        }

        const query = `SELECT * FROM Logs WHERE ${conditions.join(" AND ")} ORDER BY created_at DESC LIMIT ?`;
        params.push(limit ?? 50);

        const logs = db.prepare(query).all(...params);
        res.json({ logs });
      } catch (error) {
        console.error("GET /api/logs error:", error);
        res.status(500).json({ error: "Failed to fetch logs" });
      }
    }
  );

  router.get(
    "/api/tasks",
    guards.requireAuth,
    guards.requireTenant,
    guards.requireCapability("operations:read"),
    validate({ query: tasksQuerySchema }),
    (_req, res) => {
      try {
        const authContext = getAuthContext(res);
        const { site_id, status, assigned_to_role, limit } =
          (res.locals.validatedQuery ?? {}) as {
            site_id?: string;
            status?: string;
            assigned_to_role?: string;
            limit?: number;
          };

        if (site_id) {
          const facilityCheck = verifyFacilityAccess(db, authContext, site_id);
          if (!facilityCheck.ok) {
            return res.status(facilityCheck.status).json({
              error: facilityCheck.error,
              code: facilityCheck.code,
            });
          }
        }

        const conditions: string[] = ["organization_id = ?"];
        const params: unknown[] = [authContext.organizationId];

        if (site_id) {
          conditions.push("site_id = ?");
          params.push(site_id);
        } else if (!authContext.isOrgWide) {
          if (authContext.facilityIds.length === 0) {
            return res.json({ tasks: [] });
          }
          const placeholders = authContext.facilityIds.map(() => "?").join(", ");
          conditions.push(`site_id IN (${placeholders})`);
          params.push(...authContext.facilityIds);
        }
        if (status) {
          conditions.push("status = ?");
          params.push(status);
        }
        if (assigned_to_role) {
          conditions.push("assigned_to_role = ?");
          params.push(assigned_to_role);
        }

        const query = `SELECT * FROM Tasks_WorkOrders WHERE ${conditions.join(" AND ")} ORDER BY created_at DESC LIMIT ?`;
        params.push(limit ?? 50);

        const tasks = db.prepare(query).all(...params);
        res.json({ tasks });
      } catch (error) {
        console.error("GET /api/tasks error:", error);
        res.status(500).json({ error: "Failed to fetch tasks" });
      }
    }
  );

  return router;
}
