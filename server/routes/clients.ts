import crypto from "crypto";
import type Database from "better-sqlite3";
import { Router } from "express";
import {
  getAuthContext,
  verifyFacilityAccess,
  type AuthGuards,
} from "../middleware/auth.js";
import { validate } from "../middleware/validate.js";
import { getAiClient } from "../services/ai.js";
import {
  assignClientSchema,
  createCaseNoteSchema,
  createClientSchema,
  idParamSchema,
} from "../validation/schemas.js";

export function createClientsRouter(
  db: Database.Database,
  guards: AuthGuards
): Router {
  const router = Router();

  router.get(
    "/api/clients",
    guards.requireAuth,
    guards.requireTenant,
    guards.requireCapability("client:read"),
    (_req, res) => {
      const authContext = getAuthContext(res);
      const clients = db
        .prepare(
          `
          SELECT c.*, r.room_number, l.name as location_name
          FROM Clients c
          LEFT JOIN Client_Roster cr ON c.id = cr.client_id AND cr.check_out_date IS NULL AND cr.organization_id = ?
          LEFT JOIN Rooms r ON cr.room_id = r.id
          LEFT JOIN Locations l ON cr.location_id = l.id
          WHERE c.organization_id = ?
        `
        )
        .all(authContext.organizationId, authContext.organizationId);
      res.json(clients);
    }
  );

  router.post(
    "/api/clients",
    guards.requireAuth,
    guards.requireTenant,
    guards.requireCapability("client:write"),
    validate({ body: createClientSchema }),
    (req, res) => {
      const authContext = getAuthContext(res);
      const {
        firstName,
        lastName,
        animal_info,
        summary,
        dob,
        gender,
        identity,
        phone,
        email,
        medical_issues,
        addictions,
        medications,
        hmis_id,
        image_url,
        roi_status,
      } = req.body;
      const id = crypto.randomUUID();
      db.prepare(
        `
        INSERT INTO Clients (
          id, organization_id, firstName, lastName, animal_info, summary,
          dob, gender, identity, phone, email, medical_issues,
          addictions, medications, hmis_id, image_url, roi_status
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `
      ).run(
        id,
        authContext.organizationId,
        firstName,
        lastName,
        animal_info || null,
        summary || null,
        dob || null,
        gender || null,
        identity || null,
        phone || null,
        email || null,
        medical_issues || null,
        addictions || null,
        medications || null,
        hmis_id || null,
        image_url || null,
        roi_status || "None"
      );
      res.json({ success: true, id });
    }
  );

  router.post(
    "/api/clients/:id/assign",
    guards.requireAuth,
    guards.requireTenant,
    guards.requireCapability("client:write"),
    validate({ params: idParamSchema, body: assignClientSchema }),
    (req, res) => {
      const authContext = getAuthContext(res);
      const { location_id, room_id } = req.body as {
        location_id?: string | null;
        room_id?: string | null;
      };
      const client_id = req.params.id;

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

      if (location_id) {
        const facilityCheck = verifyFacilityAccess(db, authContext, location_id);
        if (!facilityCheck.ok) {
          return res.status(facilityCheck.status).json({
            error: facilityCheck.error,
            code: facilityCheck.code,
          });
        }
      }

      if (room_id) {
        const room = db
          .prepare("SELECT id, organization_id, location_id FROM Rooms WHERE id = ?")
          .get(room_id) as
          | { id: string; organization_id: string; location_id: string }
          | undefined;
        if (!room) {
          return res.status(404).json({ error: "Room not found", code: "NOT_FOUND" });
        }
        if (room.organization_id !== authContext.organizationId) {
          return res.status(403).json({
            error: "Access denied: room belongs to a different organization.",
            code: "FORBIDDEN_TENANT",
          });
        }
        if (location_id && room.location_id !== location_id) {
          return res.status(400).json({
            error: "Room does not belong to the specified facility.",
            code: "VALIDATION_ERROR",
          });
        }
      }

      const id = crypto.randomUUID();

      db.prepare(
        "UPDATE Client_Roster SET check_out_date = CURRENT_TIMESTAMP WHERE client_id = ? AND organization_id = ? AND check_out_date IS NULL"
      ).run(client_id, authContext.organizationId);

      if (location_id && room_id) {
        db.prepare(
          "INSERT INTO Client_Roster (id, organization_id, client_id, location_id, room_id) VALUES (?, ?, ?, ?, ?)"
        ).run(id, authContext.organizationId, client_id, location_id, room_id);
        db.prepare("UPDATE Rooms SET status = 'Occupied' WHERE id = ? AND organization_id = ?").run(
          room_id,
          authContext.organizationId
        );
      }

      res.json({ success: true });
    }
  );

  router.get(
    "/api/clients/:id/notes",
    guards.requireAuth,
    guards.requireTenant,
    guards.requireCapability("client:read"),
    validate({ params: idParamSchema }),
    (req, res) => {
      const authContext = getAuthContext(res);
      const client = db
        .prepare("SELECT id, organization_id FROM Clients WHERE id = ?")
        .get(req.params.id) as { id: string; organization_id: string } | undefined;

      if (!client) {
        return res.status(404).json({ error: "Client not found", code: "NOT_FOUND" });
      }
      if (client.organization_id !== authContext.organizationId) {
        return res.status(403).json({
          error: "Access denied: client belongs to a different organization.",
          code: "FORBIDDEN_TENANT",
        });
      }

      const notes = db
        .prepare(
          `
          SELECT cn.*, u.firstName, u.lastName
          FROM Case_Notes cn
          LEFT JOIN Users u ON cn.author_id = u.id
          WHERE cn.client_id = ? AND cn.organization_id = ?
          ORDER BY cn.created_at DESC
        `
        )
        .all(req.params.id, authContext.organizationId);
      res.json(notes);
    }
  );

  router.post(
    "/api/clients/:id/notes",
    guards.requireAuth,
    guards.requireTenant,
    guards.requireCapability("client:write"),
    validate({ params: idParamSchema, body: createCaseNoteSchema }),
    async (req, res) => {
      const authContext = getAuthContext(res);
      const { note } = req.body as { note: string };
      const client_id = req.params.id;

      const client = db
        .prepare("SELECT * FROM Clients WHERE id = ?")
        .get(client_id) as { id: string; organization_id: string; firstName: string; lastName: string } | undefined;

      if (!client) {
        return res.status(404).json({ error: "Client not found", code: "NOT_FOUND" });
      }
      if (client.organization_id !== authContext.organizationId) {
        return res.status(403).json({
          error: "Access denied: client belongs to a different organization.",
          code: "FORBIDDEN_TENANT",
        });
      }

      const id = crypto.randomUUID();
      db.prepare(
        "INSERT INTO Case_Notes (id, organization_id, client_id, author_id, note) VALUES (?, ?, ?, ?, ?)"
      ).run(id, authContext.organizationId, client_id, authContext.userId, note);

      const ai = getAiClient();
      if (ai) {
        try {
          const allNotes = db
            .prepare(
              "SELECT note FROM Case_Notes WHERE client_id = ? AND organization_id = ? ORDER BY created_at ASC"
            )
            .all(client_id, authContext.organizationId) as Array<{ note: string }>;
          const notesText = allNotes.map((n) => n.note).join("\n");

          const prompt = `Summarize the following case notes for client ${client.firstName} ${client.lastName}. Keep it concise, professional, and highlight key needs or progress:\n\n${notesText}`;

          const response = await ai.models.generateContent({
            model: "gemini-3-flash-preview",
            contents: prompt,
          });

          const newSummary = response.text;
          db.prepare(
            "UPDATE Clients SET summary = ? WHERE id = ? AND organization_id = ?"
          ).run(newSummary, client_id, authContext.organizationId);
        } catch (e) {
          console.error("Failed to generate summary:", e);
        }
      }

      res.json({ success: true, id });
    }
  );

  return router;
}
