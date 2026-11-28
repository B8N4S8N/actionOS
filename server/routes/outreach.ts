import crypto from "crypto";
import { Type } from "@google/genai";
import type Database from "better-sqlite3";
import { Router } from "express";
import { getAuthContext, type AuthGuards } from "../middleware/auth.js";
import type { RateLimiters } from "../middleware/rate-limit.js";
import { validate } from "../middleware/validate.js";
import { getAiClient } from "../services/ai.js";
import { outreachAiLogSchema } from "../validation/schemas.js";

export function createOutreachRouter(
  db: Database.Database,
  guards: AuthGuards,
  rateLimiters: RateLimiters
): Router {
  const router = Router();

  router.get(
    "/api/outreach",
    guards.requireAuth,
    guards.requireTenant,
    guards.requireCapability("outreach:read"),
    (_req, res) => {
      const authContext = getAuthContext(res);
      const interactions = db
        .prepare(
          `
          SELECT o.*, c.firstName, c.lastName, u.firstName as user_firstName, u.lastName as user_lastName
          FROM Outreach_Interactions o
          LEFT JOIN Clients c ON o.client_id = c.id AND c.organization_id = ?
          LEFT JOIN Users u ON o.user_id = u.id
          WHERE o.organization_id = ?
          ORDER BY o.created_at DESC
        `
        )
        .all(authContext.organizationId, authContext.organizationId);
      res.json(interactions);
    }
  );

  router.post(
    "/api/outreach/ai-log",
    rateLimiters.aiRateLimiter,
    guards.requireAuth,
    guards.requireTenant,
    guards.requireCapability("outreach:write"),
    validate({ body: outreachAiLogSchema }),
    async (req, res) => {
      const authContext = getAuthContext(res);
      const { note, location_desc } = req.body as {
        note: string;
        location_desc?: string | null;
      };

      try {
        const ai = getAiClient();
        if (!ai) {
          return res
            .status(503)
            .json({ error: "AI service is not configured (GEMINI_API_KEY is unset)" });
        }
        const prompt = `
        You are an AI assistant for a homeless outreach team.
        Extract the following information from the outreach interaction note.
        If a piece of information is not mentioned, leave it null or empty.

        Note: "${note}"
      `;

        const response = await ai.models.generateContent({
          model: "gemini-3-flash-preview",
          contents: prompt,
          config: {
            responseMimeType: "application/json",
            responseSchema: {
              type: Type.OBJECT,
              properties: {
                firstName: { type: Type.STRING, description: "First name of the client" },
                lastName: { type: Type.STRING, description: "Last name of the client" },
                age: { type: Type.STRING, description: "Age or DOB of the client" },
                gender: { type: Type.STRING, description: "Gender of the client" },
                identity: { type: Type.STRING, description: "Identity or pronouns" },
                phone: { type: Type.STRING, description: "Phone number" },
                medical_issues: {
                  type: Type.STRING,
                  description: "Any medical issues or diseases mentioned",
                },
                addictions: { type: Type.STRING, description: "Any addictions mentioned" },
                medications: { type: Type.STRING, description: "Any medications mentioned" },
                services_provided: {
                  type: Type.ARRAY,
                  items: { type: Type.STRING },
                  description: "List of services provided (e.g., food, shower, kit)",
                },
                tags: {
                  type: Type.ARRAY,
                  items: { type: Type.STRING },
                  description: "Any relevant tags for the client",
                },
              },
            },
          },
        });

        const extracted = JSON.parse(response.text || "{}");

        let client_id: string | null = null;
        if (extracted.firstName) {
          const existing = db
            .prepare(
              "SELECT id FROM Clients WHERE organization_id = ? AND LOWER(firstName) = ? AND LOWER(lastName) = ?"
            )
            .get(
              authContext.organizationId,
              extracted.firstName.toLowerCase(),
              (extracted.lastName || "").toLowerCase()
            ) as { id: string } | undefined;

          if (existing) {
            client_id = existing.id;
            const updates: string[] = [];
            const params: unknown[] = [];

            if (extracted.gender) {
              updates.push("gender = COALESCE(gender, ?)");
              params.push(extracted.gender);
            }
            if (extracted.identity) {
              updates.push("identity = COALESCE(identity, ?)");
              params.push(extracted.identity);
            }
            if (extracted.phone) {
              updates.push("phone = COALESCE(phone, ?)");
              params.push(extracted.phone);
            }

            if (updates.length > 0) {
              params.push(client_id, authContext.organizationId);
              db.prepare(
                `UPDATE Clients SET ${updates.join(", ")} WHERE id = ? AND organization_id = ?`
              ).run(...params);
            }

            if (extracted.medical_issues) {
              db.prepare(
                "UPDATE Clients SET medical_issues = COALESCE(medical_issues, '') || ? WHERE id = ? AND organization_id = ?"
              ).run(", " + extracted.medical_issues, client_id, authContext.organizationId);
            }
            if (extracted.addictions) {
              db.prepare(
                "UPDATE Clients SET addictions = COALESCE(addictions, '') || ? WHERE id = ? AND organization_id = ?"
              ).run(", " + extracted.addictions, client_id, authContext.organizationId);
            }
            if (extracted.medications) {
              db.prepare(
                "UPDATE Clients SET medications = COALESCE(medications, '') || ? WHERE id = ? AND organization_id = ?"
              ).run(", " + extracted.medications, client_id, authContext.organizationId);
            }
            if (extracted.tags && extracted.tags.length > 0) {
              const tagStr = extracted.tags.join(", ");
              db.prepare(
                "UPDATE Clients SET tags = COALESCE(tags, '') || ? WHERE id = ? AND organization_id = ?"
              ).run(", " + tagStr, client_id, authContext.organizationId);
            }
          } else {
            client_id = crypto.randomUUID();
            db.prepare(
              `
              INSERT INTO Clients (id, organization_id, firstName, lastName, gender, identity, phone, medical_issues, addictions, medications, tags)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            `
            ).run(
              client_id,
              authContext.organizationId,
              extracted.firstName,
              extracted.lastName || "Unknown",
              extracted.gender || null,
              extracted.identity || null,
              extracted.phone || null,
              extracted.medical_issues || null,
              extracted.addictions || null,
              extracted.medications || null,
              extracted.tags ? extracted.tags.join(", ") : null
            );
          }
        }

        const interaction_id = crypto.randomUUID();
        db.prepare(
          `
          INSERT INTO Outreach_Interactions (id, organization_id, client_id, user_id, location_desc, services_provided, notes)
          VALUES (?, ?, ?, ?, ?, ?, ?)
        `
        ).run(
          interaction_id,
          authContext.organizationId,
          client_id,
          authContext.userId,
          location_desc || "Unknown Location",
          extracted.services_provided ? extracted.services_provided.join(", ") : null,
          note
        );

        res.json({ success: true, client_id, interaction_id, extracted });
      } catch (e: unknown) {
        console.error("AI Outreach Log Error:", e);
        res.status(500).json({ error: "Failed to process outreach note" });
      }
    }
  );

  return router;
}
