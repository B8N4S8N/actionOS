import crypto from "crypto";
import type Database from "better-sqlite3";
import { Router } from "express";

export function createHmisRouter(db: Database.Database): Router {
  const router = Router();

  router.get("/api/hmis", (_req, res) => {
    const records = db.prepare("SELECT * FROM HMIS_Records ORDER BY created_at DESC").all();
    res.json(records);
  });

  router.post("/api/hmis", (req, res) => {
    const { client_name, data_json, created_by } = req.body;
    const id = crypto.randomUUID();
    const client_name_hash = Buffer.from(String(client_name ?? "")).toString("base64");
    db.prepare(
      "INSERT INTO HMIS_Records (id, client_name_hash, data_json, created_by) VALUES (?, ?, ?, ?)"
    ).run(id, client_name_hash, JSON.stringify(data_json), created_by);
    res.json({ success: true, id });
  });

  return router;
}
