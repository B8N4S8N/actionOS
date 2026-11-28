import crypto from "crypto";
import type Database from "better-sqlite3";
import { Router } from "express";
import {
  getAuthContext,
  verifyFacilityAccess,
  type AuthGuards,
} from "../middleware/auth.js";
import { validate } from "../middleware/validate.js";
import {
  createRoomSchema,
  idParamSchema,
  occupancyQuerySchema,
} from "../validation/schemas.js";

interface TotalRow {
  total: number;
}

interface OccupiedRow {
  occupied: number;
}

export function createFacilitiesRouter(
  db: Database.Database,
  guards: AuthGuards
): Router {
  const router = Router();

  router.get(
    "/api/locations/:id/rooms",
    guards.requireAuth,
    guards.requireTenant,
    guards.requireCapability("facility:read"),
    validate({ params: idParamSchema }),
    guards.requireFacilityAccess({ paramField: "id", required: true }),
    (req, res) => {
      const authContext = getAuthContext(res);
      const rooms = db
        .prepare(
          `
          SELECT r.*, COUNT(cr.id) as current_occupancy
          FROM Rooms r
          LEFT JOIN Client_Roster cr ON r.id = cr.room_id AND cr.check_out_date IS NULL AND cr.organization_id = ?
          WHERE r.location_id = ? AND r.organization_id = ?
          GROUP BY r.id
        `
        )
        .all(authContext.organizationId, req.params.id, authContext.organizationId);
      res.json(rooms);
    }
  );

  router.post(
    "/api/locations/:id/rooms",
    guards.requireAuth,
    guards.requireTenant,
    guards.requireCapability("facility:write"),
    validate({ params: idParamSchema, body: createRoomSchema }),
    guards.requireFacilityAccess({ paramField: "id", required: true }),
    (req, res) => {
      const authContext = getAuthContext(res);
      const { room_number, capacity } = req.body as {
        room_number: string;
        capacity: number;
      };
      const id = crypto.randomUUID();
      db.prepare(
        "INSERT INTO Rooms (id, organization_id, location_id, room_number, capacity) VALUES (?, ?, ?, ?, ?)"
      ).run(id, authContext.organizationId, req.params.id, room_number, capacity || 1);
      res.json({ success: true, id });
    }
  );

  router.get(
    "/api/maintenance",
    guards.requireAuth,
    guards.requireTenant,
    guards.requireCapability("facility:read"),
    (_req, res) => {
      const authContext = getAuthContext(res);
      if (authContext.isOrgWide) {
        const requests = db
          .prepare(
            `
            SELECT mr.*, l.name as location_name, u.firstName, u.lastName
            FROM Maintenance_Requests mr
            JOIN Locations l ON mr.location_id = l.id
            JOIN Users u ON mr.requester_id = u.id
            WHERE mr.organization_id = ?
          `
          )
          .all(authContext.organizationId);
        return res.json(requests);
      }

      if (authContext.facilityIds.length === 0) {
        return res.json([]);
      }

      const placeholders = authContext.facilityIds.map(() => "?").join(", ");
      const requests = db
        .prepare(
          `
          SELECT mr.*, l.name as location_name, u.firstName, u.lastName
          FROM Maintenance_Requests mr
          JOIN Locations l ON mr.location_id = l.id
          JOIN Users u ON mr.requester_id = u.id
          WHERE mr.organization_id = ? AND mr.location_id IN (${placeholders})
        `
        )
        .all(authContext.organizationId, ...authContext.facilityIds);
      res.json(requests);
    }
  );

  router.get(
    "/api/occupancy",
    guards.requireAuth,
    guards.requireTenant,
    guards.requireCapability("facility:read"),
    validate({ query: occupancyQuerySchema }),
    (_req, res) => {
      try {
        const authContext = getAuthContext(res);
        const query = (res.locals.validatedQuery ?? {}) as { site_id?: string };
        const siteId = query.site_id ?? authContext.facilityId;

        if (!siteId) {
          return res.json({
            total: 0,
            occupied: 0,
            available: 0,
            site_id: null,
          });
        }

        const facilityCheck = verifyFacilityAccess(db, authContext, siteId);
        if (!facilityCheck.ok) {
          return res.status(facilityCheck.status).json({
            error: facilityCheck.error,
            code: facilityCheck.code,
          });
        }

        const roomsResult = db
          .prepare(
            "SELECT COUNT(*) as total FROM Rooms WHERE location_id = ? AND organization_id = ?"
          )
          .get(siteId, authContext.organizationId) as TotalRow | undefined;
        const totalRooms = roomsResult?.total ?? 0;

        const occupiedResult = db
          .prepare(
            "SELECT COUNT(*) as occupied FROM Client_Roster WHERE location_id = ? AND organization_id = ? AND check_out_date IS NULL"
          )
          .get(siteId, authContext.organizationId) as OccupiedRow | undefined;
        const occupied = occupiedResult?.occupied ?? 0;

        const available = Math.max(0, totalRooms - occupied);

        res.json({
          total: totalRooms,
          occupied,
          available,
          site_id: siteId,
        });
      } catch (error) {
        console.error("GET /api/occupancy error:", error);
        res.status(500).json({ error: "Failed to fetch occupancy" });
      }
    }
  );

  return router;
}
