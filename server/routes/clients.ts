import crypto from "crypto";
import type Database from "better-sqlite3";
import { Router } from "express";
import { getAiClient } from "../services/ai.js";

export function createClientsRouter(db: Database.Database): Router {
  const router = Router();

  router.get("/api/clients", (_req, res) => {
    const clients = db
      .prepare(
        `
      SELECT c.*, r.room_number, l.name as location_name
      FROM Clients c
      LEFT JOIN Client_Roster cr ON c.id = cr.client_id AND cr.check_out_date IS NULL
      LEFT JOIN Rooms r ON cr.room_id = r.id
      LEFT JOIN Locations l ON cr.location_id = l.id
    `
      )
      .all();
    res.json(clients);
  });

  router.post("/api/clients", (req, res) => {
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
        id, firstName, lastName, animal_info, summary,
        dob, gender, identity, phone, email, medical_issues,
        addictions, medications, hmis_id, image_url, roi_status
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `
    ).run(
      id,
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
  });

  router.post("/api/clients/:id/assign", (req, res) => {
    const { location_id, room_id } = req.body;
    const client_id = req.params.id;
    const id = crypto.randomUUID();

    db.prepare(
      "UPDATE Client_Roster SET check_out_date = CURRENT_TIMESTAMP WHERE client_id = ? AND check_out_date IS NULL"
    ).run(client_id);

    if (location_id && room_id) {
      db.prepare(
        "INSERT INTO Client_Roster (id, client_id, location_id, room_id) VALUES (?, ?, ?, ?)"
      ).run(id, client_id, location_id, room_id);
      db.prepare("UPDATE Rooms SET status = 'Occupied' WHERE id = ?").run(room_id);
    }

    res.json({ success: true });
  });

  router.get("/api/clients/:id/notes", (req, res) => {
    const notes = db
      .prepare(
        `
      SELECT cn.*, u.firstName, u.lastName
      FROM Case_Notes cn
      LEFT JOIN Users u ON cn.author_id = u.id
      WHERE cn.client_id = ?
      ORDER BY cn.created_at DESC
    `
      )
      .all(req.params.id);
    res.json(notes);
  });

  router.post("/api/clients/:id/notes", async (req, res) => {
    const { note, author_id } = req.body;
    const client_id = req.params.id;
    const id = crypto.randomUUID();

    db.prepare(
      "INSERT INTO Case_Notes (id, client_id, author_id, note) VALUES (?, ?, ?, ?)"
    ).run(id, client_id, author_id, note);

    const ai = getAiClient();
    if (ai) {
      try {
        const client = db.prepare("SELECT * FROM Clients WHERE id = ?").get(client_id) as any;
        const allNotes = db
          .prepare("SELECT note FROM Case_Notes WHERE client_id = ? ORDER BY created_at ASC")
          .all(client_id) as any[];
        const notesText = allNotes.map((n: any) => n.note).join("\n");

        const prompt = `Summarize the following case notes for client ${client.firstName} ${client.lastName}. Keep it concise, professional, and highlight key needs or progress:\n\n${notesText}`;

        const response = await ai.models.generateContent({
          model: "gemini-3-flash-preview",
          contents: prompt,
        });

        const newSummary = response.text;
        db.prepare("UPDATE Clients SET summary = ? WHERE id = ?").run(newSummary, client_id);
      } catch (e) {
        console.error("Failed to generate summary:", e);
      }
    }

    res.json({ success: true, id });
  });

  return router;
}
