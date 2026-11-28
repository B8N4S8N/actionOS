import crypto from "crypto";
import type Database from "better-sqlite3";
import { Router } from "express";

export function createIncidentsRouter(db: Database.Database): Router {
  const router = Router();

  router.post("/api/sos", (req, res) => {
    try {
      const { site_id, user_id, severity, location_description } = req.body;
      const id = crypto.randomUUID();
      db.prepare(
        "INSERT INTO Incidents_SOS (id, site_id, triggered_by, status, severity, location_description) VALUES (?, ?, ?, ?, ?, ?)"
      ).run(
        id,
        site_id || "loc1",
        user_id || "system",
        "ACTIVE",
        severity || "HIGH",
        location_description || "Unknown location"
      );
      res.json({ success: true, id, message: "SOS alert triggered successfully" });
    } catch (error) {
      console.error("SOS endpoint error:", error);
      res.status(500).json({ error: "Failed to trigger SOS alert" });
    }
  });

  router.get("/api/incidents", (req, res) => {
    try {
      const { site_id, status, limit = 50 } = req.query;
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

      let query = "SELECT * FROM Incidents_SOS";
      if (conditions.length > 0) {
        query += " WHERE " + conditions.join(" AND ");
      }
      query += " ORDER BY triggered_at DESC LIMIT ?";
      params.push(Number(limit));

      const incidents = db.prepare(query).all(...params);
      res.json({ incidents });
    } catch (error) {
      console.error("GET /api/incidents error:", error);
      res.status(500).json({ error: "Failed to fetch incidents" });
    }
  });

  return router;
}
