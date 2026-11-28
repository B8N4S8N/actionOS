import crypto from "crypto";
import type Database from "better-sqlite3";
import { Router } from "express";
import { getAuthContext, type AuthGuards } from "../middleware/auth.js";
import { validate } from "../middleware/validate.js";
import { createHmisSchema } from "../validation/schemas.js";

export function createHmisRouter(
  db: Database.Database,
  guards: AuthGuards
): Router {
  const router = Router();

  router.get(
    "/api/hmis",
    guards.requireAuth,
    guards.requireTenant,
    guards.requireCapability("hmis:read"),
    (_req, res) => {
      const authContext = getAuthContext(res);
      const records = db
        .prepare(
          "SELECT * FROM HMIS_Records WHERE organization_id = ? ORDER BY created_at DESC"
        )
        .all(authContext.organizationId);
      res.json(records);
    }
  );

  router.post(
    "/api/hmis",
    guards.requireAuth,
    guards.requireTenant,
    guards.requireCapability("hmis:write"),
    validate({ body: createHmisSchema }),
    (req, res) => {
      const authContext = getAuthContext(res);
      const { client_name, data_json } = req.body as {
        client_name: string;
        data_json: Record<string, unknown> | string;
      };
      const id = crypto.randomUUID();
      const client_name_hash = Buffer.from(client_name).toString("base64");
      const serialized = typeof data_json === "string" ? data_json : JSON.stringify(data_json);
      db.prepare(
        "INSERT INTO HMIS_Records (id, organization_id, client_name_hash, data_json, created_by) VALUES (?, ?, ?, ?, ?)"
      ).run(id, authContext.organizationId, client_name_hash, serialized, authContext.userId);
      res.json({ success: true, id });
    }
  );

  return router;
}
