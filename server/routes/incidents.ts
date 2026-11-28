import crypto from "crypto";
import type Database from "better-sqlite3";
import { Router } from "express";
import {
  getAuthContext,
  verifyFacilityAccess,
  type AuthGuards,
} from "../middleware/auth.js";
import { validate } from "../middleware/validate.js";
import { createSosSchema, incidentsQuerySchema } from "../validation/schemas.js";

export function createIncidentsRouter(
  db: Database.Database,
  guards: AuthGuards
): Router {
  const router = Router();

  router.post(
    "/api/sos",
    guards.requireAuth,
    guards.requireTenant,
    guards.requireCapability("incidents:write"),
    validate({ body: createSosSchema }),
    (req, res) => {
      try {
        const authContext = getAuthContext(res);
        const { site_id, severity, severity_level, location_description } = req.body as {
          site_id?: string | null;
          severity?: string;
          severity_level?: string;
          location_description?: string | null;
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

        const id = crypto.randomUUID();
        db.prepare(
          "INSERT INTO Incidents_SOS (id, organization_id, site_id, triggered_by, status, severity, location_description) VALUES (?, ?, ?, ?, ?, ?, ?)"
        ).run(
          id,
          authContext.organizationId,
          targetSiteId || null,
          authContext.userId,
          "ACTIVE",
          severity || severity_level || "HIGH",
          location_description || "Unknown location"
        );
        res.json({ success: true, id, message: "SOS alert triggered successfully" });
      } catch (error) {
        console.error("SOS endpoint error:", error);
        res.status(500).json({ error: "Failed to trigger SOS alert" });
      }
    }
  );

  router.get(
    "/api/incidents",
    guards.requireAuth,
    guards.requireTenant,
    guards.requireCapability("incidents:read"),
    validate({ query: incidentsQuerySchema }),
    (_req, res) => {
      try {
        const authContext = getAuthContext(res);
        const { site_id, status, limit } = (res.locals.validatedQuery ?? {}) as {
          site_id?: string;
          status?: string;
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
            return res.json({ incidents: [] });
          }
          const placeholders = authContext.facilityIds.map(() => "?").join(", ");
          conditions.push(`site_id IN (${placeholders})`);
          params.push(...authContext.facilityIds);
        }
        if (status) {
          conditions.push("status = ?");
          params.push(status);
        }

        const query = `SELECT * FROM Incidents_SOS WHERE ${conditions.join(" AND ")} ORDER BY triggered_at DESC LIMIT ?`;
        params.push(limit ?? 50);

        const incidents = db.prepare(query).all(...params);
        res.json({ incidents });
      } catch (error) {
        console.error("GET /api/incidents error:", error);
        res.status(500).json({ error: "Failed to fetch incidents" });
      }
    }
  );

  return router;
}
