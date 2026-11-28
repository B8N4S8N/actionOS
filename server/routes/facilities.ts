import crypto from "crypto";
import type Database from "better-sqlite3";
import { Router, type Request } from "express";
import {
  computeRoomStatus,
  type CreateMaintenanceResponse,
  type CreateRoomResponse,
  type FacilityRoom,
  type MaintenancePriority,
  type MaintenanceRequestItem,
  type MaintenanceStatus,
  type OccupancySummary,
  type RoomCheckInResponse,
  type RoomCheckOutResponse,
  type RoomOccupant,
  type UpdateMaintenanceResponse,
  type UpdateRoomStatusResponse,
} from "../../shared/contracts.js";
import {
  getAuthContext,
  verifyFacilityAccess,
  type AuthGuards,
} from "../middleware/auth.js";
import { extractRequestAuditContext } from "../middleware/request-context.js";
import { validate } from "../middleware/validate.js";
import { createAuditService, type AuditService } from "../services/audit.js";
import {
  createMaintenanceSchema,
  createRoomOpsSchema,
  maintenanceQuerySchema,
  roomCheckInSchema,
  roomCheckOutSchema,
  roomIdParamSchema,
  updateMaintenanceSchema,
  updateRoomStatusSchema,
} from "../validation/operations.js";
import { idParamSchema, occupancyQuerySchema } from "../validation/schemas.js";

class RouteDomainError extends Error {
  readonly status: number;
  readonly code: string;
  readonly extra?: Record<string, unknown>;

  constructor(
    status: number,
    code: string,
    message: string,
    extra?: Record<string, unknown>
  ) {
    super(message);
    this.status = status;
    this.code = code;
    this.extra = extra;
  }
}

interface RoomDbRow {
  id: string;
  organization_id: string;
  location_id: string;
  room_number: string;
  capacity: number;
  status: string | null;
}

interface RosterOccupantRow {
  roster_id: string;
  client_id: string | null;
  firstName: string | null;
  lastName: string | null;
  check_in_date: string;
}

interface MaintenanceDbRow {
  id: string;
  organization_id: string;
  location_id: string;
  location_name: string | null;
  room_id: string | null;
  room_number: string | null;
  requester_id: string;
  firstName: string | null;
  lastName: string | null;
  description: string;
  status: string;
  priority: string;
  created_at: string;
}

function resolveAuditService(
  req: Request,
  db: Database.Database,
  injected?: AuditService
): AuditService {
  if (injected) return injected;
  const fromApp = req.app?.locals?.auditService as AuditService | undefined;
  if (fromApp) return fromApp;
  return createAuditService({ sqliteDb: db });
}

function getRoomOccupants(
  db: Database.Database,
  roomId: string,
  organizationId: string
): RoomOccupant[] {
  const rows = db
    .prepare(
      `
      SELECT
        cr.id as roster_id,
        cr.client_id,
        c.firstName,
        c.lastName,
        cr.check_in_date
      FROM Client_Roster cr
      LEFT JOIN Clients c ON cr.client_id = c.id AND c.organization_id = ?
      WHERE cr.room_id = ? AND cr.organization_id = ? AND cr.check_out_date IS NULL
      ORDER BY cr.check_in_date ASC, cr.rowid ASC
    `
    )
    .all(organizationId, roomId, organizationId) as RosterOccupantRow[];

  return rows.map((row) => {
    const fullName = [row.firstName, row.lastName]
      .filter((v): v is string => Boolean(v && v.trim()))
      .join(" ")
      .trim();
    return {
      roster_id: row.roster_id,
      client_id: row.client_id ?? null,
      client_name: fullName || null,
      check_in_date: row.check_in_date,
    };
  });
}

function hydrateRoom(db: Database.Database, row: RoomDbRow): FacilityRoom {
  const capacity = Math.max(1, Number(row.capacity) || 1);
  const occupants = getRoomOccupants(db, row.id, row.organization_id);
  const occupiedBeds = occupants.length;
  const status = computeRoomStatus(row.status, occupiedBeds, capacity);
  const availableBeds =
    status === "maintenance" ? 0 : Math.max(0, capacity - occupiedBeds);

  return {
    id: row.id,
    organization_id: row.organization_id,
    location_id: row.location_id,
    room_number: row.room_number,
    capacity,
    occupied_beds: occupiedBeds,
    current_occupancy: occupiedBeds,
    available_beds: availableBeds,
    status,
    occupants,
  };
}

function syncRoomStatusInDb(
  db: Database.Database,
  roomId: string,
  organizationId: string
): void {
  const room = db
    .prepare(
      "SELECT id, organization_id, location_id, room_number, capacity, status FROM Rooms WHERE id = ? AND organization_id = ?"
    )
    .get(roomId, organizationId) as RoomDbRow | undefined;

  if (!room) return;

  const countRow = db
    .prepare(
      "SELECT COUNT(*) as occupied FROM Client_Roster WHERE room_id = ? AND organization_id = ? AND check_out_date IS NULL"
    )
    .get(roomId, organizationId) as { occupied: number };

  const nextStatus = computeRoomStatus(
    room.status,
    countRow.occupied,
    Math.max(1, Number(room.capacity) || 1)
  );
  db.prepare("UPDATE Rooms SET status = ? WHERE id = ? AND organization_id = ?").run(
    nextStatus,
    roomId,
    organizationId
  );
}

function hydrateMaintenanceItem(row: MaintenanceDbRow): MaintenanceRequestItem {
  return {
    id: row.id,
    organization_id: row.organization_id,
    location_id: row.location_id,
    location_name: row.location_name ?? null,
    room_id: row.room_id ?? null,
    room_number: row.room_number ?? null,
    requester_id: row.requester_id,
    firstName: row.firstName ?? null,
    lastName: row.lastName ?? null,
    description: row.description,
    issue_description: row.description,
    status: (row.status || "Open") as MaintenanceStatus,
    priority: (row.priority || "Medium") as MaintenancePriority,
    created_at: row.created_at,
  };
}

function fetchMaintenanceById(
  db: Database.Database,
  id: string,
  organizationId: string
): MaintenanceRequestItem | null {
  const row = db
    .prepare(
      `
      SELECT
        mr.id,
        mr.organization_id,
        mr.location_id,
        l.name as location_name,
        mr.room_id,
        r.room_number,
        mr.requester_id,
        u.firstName,
        u.lastName,
        mr.description,
        mr.status,
        mr.priority,
        mr.created_at
      FROM Maintenance_Requests mr
      LEFT JOIN Locations l ON mr.location_id = l.id
      LEFT JOIN Rooms r ON mr.room_id = r.id
      LEFT JOIN Users u ON mr.requester_id = u.id
      WHERE mr.id = ? AND mr.organization_id = ?
    `
    )
    .get(id, organizationId) as MaintenanceDbRow | undefined;

  return row ? hydrateMaintenanceItem(row) : null;
}

export function createFacilitiesRouter(
  db: Database.Database,
  guards: AuthGuards,
  injectedAuditService?: AuditService
): Router {
  const router = Router();

  // Idempotently ensure room_id exists on Maintenance_Requests for SQLite databases
  // without modifying shared schema files owned by other workstreams.
  try {
    db.exec("ALTER TABLE Maintenance_Requests ADD COLUMN room_id TEXT");
  } catch {
    // Column already exists
  }

  router.get(
    "/api/locations/:id/rooms",
    guards.requireAuth,
    guards.requireTenant,
    guards.requireCapability("facility:read"),
    validate({ params: idParamSchema }),
    guards.requireFacilityAccess({ paramField: "id", required: true }),
    (req, res) => {
      const authContext = getAuthContext(res);
      const roomRows = db
        .prepare(
          `
          SELECT id, organization_id, location_id, room_number, capacity, status
          FROM Rooms
          WHERE location_id = ? AND organization_id = ?
          ORDER BY room_number ASC
        `
        )
        .all(req.params.id, authContext.organizationId) as RoomDbRow[];

      const hydrated: FacilityRoom[] = roomRows.map((row) => hydrateRoom(db, row));
      res.json(hydrated);
    }
  );

  router.post(
    "/api/locations/:id/rooms",
    guards.requireAuth,
    guards.requireTenant,
    guards.requireCapability("facility:write"),
    validate({ params: idParamSchema, body: createRoomOpsSchema }),
    guards.requireFacilityAccess({ paramField: "id", required: true }),
    async (req, res) => {
      const authContext = getAuthContext(res);
      const { room_number, capacity, status } = req.body as {
        room_number: string;
        capacity: number;
        status: "available" | "maintenance";
      };
      const id = crypto.randomUUID();
      const normalizedCapacity = Math.max(1, Number(capacity) || 1);
      const initialStatus = status === "maintenance" ? "maintenance" : "available";

      db.prepare(
        "INSERT INTO Rooms (id, organization_id, location_id, room_number, capacity, status) VALUES (?, ?, ?, ?, ?, ?)"
      ).run(
        id,
        authContext.organizationId,
        req.params.id,
        room_number,
        normalizedCapacity,
        initialStatus
      );

      const createdRow = db
        .prepare(
          "SELECT id, organization_id, location_id, room_number, capacity, status FROM Rooms WHERE id = ?"
        )
        .get(id) as RoomDbRow;
      const room = hydrateRoom(db, createdRow);

      const auditCtx = extractRequestAuditContext(req);
      const auditService = resolveAuditService(req, db, injectedAuditService);
      await auditService.record({
        actorId: authContext.userId,
        organizationId: authContext.organizationId,
        facilityId: req.params.id,
        resourceType: "room",
        resourceId: id,
        action: "ROOM_CREATED",
        ipAddress: auditCtx.ipAddress,
        userAgent: auditCtx.userAgent,
        metadata: {
          room_number,
          capacity: normalizedCapacity,
          status: room.status,
        },
      });

      const payload: CreateRoomResponse = { success: true, id, room };
      res.json(payload);
    }
  );

  router.post(
    "/api/rooms/:id/check-in",
    guards.requireAuth,
    guards.requireTenant,
    guards.requireCapability("facility:write"),
    validate({ params: roomIdParamSchema, body: roomCheckInSchema }),
    async (req, res) => {
      const authContext = getAuthContext(res);
      const roomId = req.params.id;
      const { client_id, beds, notes } = req.body as {
        client_id?: string | null;
        beds?: number;
        notes?: string | null;
      };

      try {
        const result = db.transaction(() => {
          const roomRow = db
            .prepare(
              "SELECT id, organization_id, location_id, room_number, capacity, status FROM Rooms WHERE id = ?"
            )
            .get(roomId) as RoomDbRow | undefined;

          if (!roomRow) {
            throw new RouteDomainError(404, "NOT_FOUND", "Room not found");
          }
          if (roomRow.organization_id !== authContext.organizationId) {
            throw new RouteDomainError(
              403,
              "FORBIDDEN_TENANT",
              "Access denied: room belongs to a different organization."
            );
          }

          const facilityCheck = verifyFacilityAccess(db, authContext, roomRow.location_id);
          if (!facilityCheck.ok) {
            throw new RouteDomainError(
              facilityCheck.status ?? 403,
              facilityCheck.code ?? "FORBIDDEN_FACILITY",
              facilityCheck.error ?? "Access denied for the requested facility."
            );
          }

          if (
            typeof roomRow.status === "string" &&
            roomRow.status.trim().toLowerCase() === "maintenance"
          ) {
            throw new RouteDomainError(
              409,
              "ROOM_IN_MAINTENANCE",
              "Room is currently under maintenance and cannot accept check-ins."
            );
          }

          const normalizedClientId =
            typeof client_id === "string" && client_id.trim().length > 0
              ? client_id.trim()
              : null;

          let previousRoomId: string | null = null;
          if (normalizedClientId) {
            const clientRow = db
              .prepare("SELECT id, organization_id FROM Clients WHERE id = ?")
              .get(normalizedClientId) as
              | { id: string; organization_id: string }
              | undefined;
            if (!clientRow) {
              throw new RouteDomainError(404, "CLIENT_NOT_FOUND", "Client not found");
            }
            if (clientRow.organization_id !== authContext.organizationId) {
              throw new RouteDomainError(
                403,
                "FORBIDDEN_TENANT",
                "Access denied: client belongs to a different organization."
              );
            }

            const existingActive = db
              .prepare(
                "SELECT id, room_id FROM Client_Roster WHERE client_id = ? AND organization_id = ? AND check_out_date IS NULL"
              )
              .get(normalizedClientId, authContext.organizationId) as
              | { id: string; room_id: string | null }
              | undefined;

            if (existingActive) {
              if (existingActive.room_id === roomRow.id) {
                throw new RouteDomainError(
                  409,
                  "CLIENT_ALREADY_CHECKED_IN",
                  "Client is already checked into this room."
                );
              }
              previousRoomId = existingActive.room_id;
            }
          }

          const requestedBeds = normalizedClientId ? 1 : (beds ?? 1);
          const capacity = Math.max(1, Number(roomRow.capacity) || 1);
          const occupiedRow = db
            .prepare(
              "SELECT COUNT(*) as occupied FROM Client_Roster WHERE room_id = ? AND organization_id = ? AND check_out_date IS NULL"
            )
            .get(roomRow.id, authContext.organizationId) as { occupied: number };
          const currentOccupied = occupiedRow.occupied;

          if (currentOccupied + requestedBeds > capacity) {
            throw new RouteDomainError(
              409,
              "ROOM_AT_CAPACITY",
              `Room ${roomRow.room_number} cannot accept ${requestedBeds} additional bed(s): ${currentOccupied}/${capacity} beds occupied.`,
              {
                capacity,
                occupied_beds: currentOccupied,
                available_beds: Math.max(0, capacity - currentOccupied),
              }
            );
          }

          if (normalizedClientId && previousRoomId) {
            db.prepare(
              "UPDATE Client_Roster SET check_out_date = CURRENT_TIMESTAMP WHERE client_id = ? AND organization_id = ? AND check_out_date IS NULL"
            ).run(normalizedClientId, authContext.organizationId);
            syncRoomStatusInDb(db, previousRoomId, authContext.organizationId);
          }

          const rosterIds: string[] = [];
          const insertStmt = db.prepare(
            "INSERT INTO Client_Roster (id, organization_id, client_id, location_id, room_id) VALUES (?, ?, ?, ?, ?)"
          );
          for (let i = 0; i < requestedBeds; i++) {
            const rosterId = crypto.randomUUID();
            insertStmt.run(
              rosterId,
              authContext.organizationId,
              normalizedClientId,
              roomRow.location_id,
              roomRow.id
            );
            rosterIds.push(rosterId);
          }

          const newOccupied = currentOccupied + requestedBeds;
          const nextStatus = computeRoomStatus(roomRow.status, newOccupied, capacity);
          db.prepare("UPDATE Rooms SET status = ? WHERE id = ? AND organization_id = ?").run(
            nextStatus,
            roomRow.id,
            authContext.organizationId
          );

          const updatedRow = db
            .prepare(
              "SELECT id, organization_id, location_id, room_number, capacity, status FROM Rooms WHERE id = ?"
            )
            .get(roomRow.id) as RoomDbRow;

          return {
            rosterIds,
            room: hydrateRoom(db, updatedRow),
            previousRoomId,
            requestedBeds,
            normalizedClientId,
          };
        })();

        const auditCtx = extractRequestAuditContext(req);
        const auditService = resolveAuditService(req, db, injectedAuditService);
        await auditService.record({
          actorId: authContext.userId,
          organizationId: authContext.organizationId,
          facilityId: result.room.location_id,
          resourceType: "room",
          resourceId: result.room.id,
          action: "ROOM_CHECK_IN",
          ipAddress: auditCtx.ipAddress,
          userAgent: auditCtx.userAgent,
          metadata: {
            room_number: result.room.room_number,
            client_id: result.normalizedClientId,
            previous_room_id: result.previousRoomId,
            beds_checked_in: result.requestedBeds,
            roster_ids: result.rosterIds,
            occupied_beds: result.room.occupied_beds,
            capacity: result.room.capacity,
            status: result.room.status,
            notes: notes ?? null,
          },
        });

        const payload: RoomCheckInResponse = {
          success: true,
          roster_ids: result.rosterIds,
          room: result.room,
        };
        return res.json(payload);
      } catch (err) {
        if (err instanceof RouteDomainError) {
          return res.status(err.status).json({
            error: err.message,
            code: err.code,
            ...(err.extra ?? {}),
          });
        }
        console.error("POST /api/rooms/:id/check-in error:", err);
        return res.status(500).json({
          error: "Failed to check into room",
          code: "ROOM_CHECK_IN_ERROR",
        });
      }
    }
  );

  router.post(
    "/api/rooms/:id/check-out",
    guards.requireAuth,
    guards.requireTenant,
    guards.requireCapability("facility:write"),
    validate({ params: roomIdParamSchema, body: roomCheckOutSchema }),
    async (req, res) => {
      const authContext = getAuthContext(res);
      const roomId = req.params.id;
      const { roster_id, client_id, beds, notes } = req.body as {
        roster_id?: string | null;
        client_id?: string | null;
        beds?: number;
        notes?: string | null;
      };

      try {
        const result = db.transaction(() => {
          const roomRow = db
            .prepare(
              "SELECT id, organization_id, location_id, room_number, capacity, status FROM Rooms WHERE id = ?"
            )
            .get(roomId) as RoomDbRow | undefined;

          if (!roomRow) {
            throw new RouteDomainError(404, "NOT_FOUND", "Room not found");
          }
          if (roomRow.organization_id !== authContext.organizationId) {
            throw new RouteDomainError(
              403,
              "FORBIDDEN_TENANT",
              "Access denied: room belongs to a different organization."
            );
          }

          const facilityCheck = verifyFacilityAccess(db, authContext, roomRow.location_id);
          if (!facilityCheck.ok) {
            throw new RouteDomainError(
              facilityCheck.status ?? 403,
              facilityCheck.code ?? "FORBIDDEN_FACILITY",
              facilityCheck.error ?? "Access denied for the requested facility."
            );
          }

          const activeRows = db
            .prepare(
              `
              SELECT id, client_id
              FROM Client_Roster
              WHERE room_id = ? AND organization_id = ? AND check_out_date IS NULL
              ORDER BY check_in_date ASC, rowid ASC
            `
            )
            .all(roomRow.id, authContext.organizationId) as Array<{
            id: string;
            client_id: string | null;
          }>;

          if (activeRows.length === 0) {
            throw new RouteDomainError(
              409,
              "ROOM_EMPTY",
              `Room ${roomRow.room_number} has no occupied beds to check out.`,
              { occupied_beds: 0 }
            );
          }

          const normalizedRosterId =
            typeof roster_id === "string" && roster_id.trim().length > 0
              ? roster_id.trim()
              : null;
          const normalizedClientId =
            typeof client_id === "string" && client_id.trim().length > 0
              ? client_id.trim()
              : null;

          let targetIds: string[];
          if (normalizedRosterId) {
            const match = activeRows.find((r) => r.id === normalizedRosterId);
            if (!match) {
              throw new RouteDomainError(
                404,
                "ROSTER_ENTRY_NOT_FOUND",
                "Active occupancy record not found in this room."
              );
            }
            targetIds = [match.id];
          } else if (normalizedClientId) {
            const matches = activeRows.filter((r) => r.client_id === normalizedClientId);
            if (matches.length === 0) {
              throw new RouteDomainError(
                404,
                "CLIENT_NOT_IN_ROOM",
                "Specified client is not currently checked into this room."
              );
            }
            targetIds = matches.map((m) => m.id);
          } else {
            const requestedBeds = beds ?? 1;
            if (requestedBeds > activeRows.length) {
              throw new RouteDomainError(
                409,
                "INSUFFICIENT_OCCUPANCY",
                `Cannot check out ${requestedBeds} bed(s); only ${activeRows.length} bed(s) currently occupied.`,
                { occupied_beds: activeRows.length }
              );
            }
            targetIds = activeRows.slice(0, requestedBeds).map((r) => r.id);
          }

          const checkoutStmt = db.prepare(
            "UPDATE Client_Roster SET check_out_date = CURRENT_TIMESTAMP WHERE id = ? AND organization_id = ? AND check_out_date IS NULL"
          );
          let checkedOutCount = 0;
          for (const targetId of targetIds) {
            const info = checkoutStmt.run(targetId, authContext.organizationId);
            checkedOutCount += info.changes;
          }

          const remainingRow = db
            .prepare(
              "SELECT COUNT(*) as occupied FROM Client_Roster WHERE room_id = ? AND organization_id = ? AND check_out_date IS NULL"
            )
            .get(roomRow.id, authContext.organizationId) as { occupied: number };

          const newOccupied = Math.max(0, remainingRow.occupied);
          const capacity = Math.max(1, Number(roomRow.capacity) || 1);
          const nextStatus = computeRoomStatus(roomRow.status, newOccupied, capacity);

          db.prepare("UPDATE Rooms SET status = ? WHERE id = ? AND organization_id = ?").run(
            nextStatus,
            roomRow.id,
            authContext.organizationId
          );

          const updatedRow = db
            .prepare(
              "SELECT id, organization_id, location_id, room_number, capacity, status FROM Rooms WHERE id = ?"
            )
            .get(roomRow.id) as RoomDbRow;

          return {
            checkedOutCount,
            checkedOutRosterIds: targetIds,
            room: hydrateRoom(db, updatedRow),
          };
        })();

        const auditCtx = extractRequestAuditContext(req);
        const auditService = resolveAuditService(req, db, injectedAuditService);
        await auditService.record({
          actorId: authContext.userId,
          organizationId: authContext.organizationId,
          facilityId: result.room.location_id,
          resourceType: "room",
          resourceId: result.room.id,
          action: "ROOM_CHECK_OUT",
          ipAddress: auditCtx.ipAddress,
          userAgent: auditCtx.userAgent,
          metadata: {
            room_number: result.room.room_number,
            checked_out_count: result.checkedOutCount,
            checked_out_roster_ids: result.checkedOutRosterIds,
            occupied_beds: result.room.occupied_beds,
            capacity: result.room.capacity,
            status: result.room.status,
            notes: notes ?? null,
          },
        });

        const payload: RoomCheckOutResponse = {
          success: true,
          checked_out_count: result.checkedOutCount,
          checked_out_roster_ids: result.checkedOutRosterIds,
          room: result.room,
        };
        return res.json(payload);
      } catch (err) {
        if (err instanceof RouteDomainError) {
          return res.status(err.status).json({
            error: err.message,
            code: err.code,
            ...(err.extra ?? {}),
          });
        }
        console.error("POST /api/rooms/:id/check-out error:", err);
        return res.status(500).json({
          error: "Failed to check out of room",
          code: "ROOM_CHECK_OUT_ERROR",
        });
      }
    }
  );

  router.patch(
    "/api/rooms/:id/status",
    guards.requireAuth,
    guards.requireTenant,
    guards.requireCapability("facility:write"),
    validate({ params: roomIdParamSchema, body: updateRoomStatusSchema }),
    async (req, res) => {
      const authContext = getAuthContext(res);
      const roomId = req.params.id;
      const { status } = req.body as { status: "available" | "maintenance" };

      try {
        const updatedRoom = db.transaction(() => {
          const roomRow = db
            .prepare(
              "SELECT id, organization_id, location_id, room_number, capacity, status FROM Rooms WHERE id = ?"
            )
            .get(roomId) as RoomDbRow | undefined;

          if (!roomRow) {
            throw new RouteDomainError(404, "NOT_FOUND", "Room not found");
          }
          if (roomRow.organization_id !== authContext.organizationId) {
            throw new RouteDomainError(
              403,
              "FORBIDDEN_TENANT",
              "Access denied: room belongs to a different organization."
            );
          }

          const facilityCheck = verifyFacilityAccess(db, authContext, roomRow.location_id);
          if (!facilityCheck.ok) {
            throw new RouteDomainError(
              facilityCheck.status ?? 403,
              facilityCheck.code ?? "FORBIDDEN_FACILITY",
              facilityCheck.error ?? "Access denied for the requested facility."
            );
          }

          const occupiedRow = db
            .prepare(
              "SELECT COUNT(*) as occupied FROM Client_Roster WHERE room_id = ? AND organization_id = ? AND check_out_date IS NULL"
            )
            .get(roomRow.id, authContext.organizationId) as { occupied: number };

          if (status === "maintenance" && occupiedRow.occupied > 0) {
            throw new RouteDomainError(
              409,
              "ROOM_OCCUPIED",
              "Cannot place an occupied room into maintenance; check out occupants first."
            );
          }

          const nextStatus = computeRoomStatus(
            status,
            occupiedRow.occupied,
            Math.max(1, Number(roomRow.capacity) || 1)
          );
          db.prepare("UPDATE Rooms SET status = ? WHERE id = ? AND organization_id = ?").run(
            nextStatus,
            roomRow.id,
            authContext.organizationId
          );

          const refreshed = db
            .prepare(
              "SELECT id, organization_id, location_id, room_number, capacity, status FROM Rooms WHERE id = ?"
            )
            .get(roomRow.id) as RoomDbRow;
          return hydrateRoom(db, refreshed);
        })();

        const auditCtx = extractRequestAuditContext(req);
        const auditService = resolveAuditService(req, db, injectedAuditService);
        await auditService.record({
          actorId: authContext.userId,
          organizationId: authContext.organizationId,
          facilityId: updatedRoom.location_id,
          resourceType: "room",
          resourceId: updatedRoom.id,
          action: "ROOM_STATUS_UPDATED",
          ipAddress: auditCtx.ipAddress,
          userAgent: auditCtx.userAgent,
          metadata: {
            room_number: updatedRoom.room_number,
            status: updatedRoom.status,
            occupied_beds: updatedRoom.occupied_beds,
          },
        });

        const payload: UpdateRoomStatusResponse = { success: true, room: updatedRoom };
        return res.json(payload);
      } catch (err) {
        if (err instanceof RouteDomainError) {
          return res.status(err.status).json({
            error: err.message,
            code: err.code,
          });
        }
        console.error("PATCH /api/rooms/:id/status error:", err);
        return res.status(500).json({
          error: "Failed to update room status",
          code: "ROOM_STATUS_ERROR",
        });
      }
    }
  );

  router.get(
    "/api/maintenance",
    guards.requireAuth,
    guards.requireTenant,
    guards.requireCapability("facility:read"),
    validate({ query: maintenanceQuerySchema }),
    (_req, res) => {
      const authContext = getAuthContext(res);
      const query = (res.locals.validatedQuery ?? {}) as {
        location_id?: string;
        site_id?: string;
        status?: MaintenanceStatus;
        priority?: MaintenancePriority;
      };

      const requestedLocation = query.location_id ?? query.site_id;
      if (requestedLocation) {
        const facilityCheck = verifyFacilityAccess(db, authContext, requestedLocation);
        if (!facilityCheck.ok) {
          return res.status(facilityCheck.status ?? 403).json({
            error: facilityCheck.error,
            code: facilityCheck.code,
          });
        }
      }

      const conditions: string[] = ["mr.organization_id = ?"];
      const params: unknown[] = [authContext.organizationId];

      if (requestedLocation) {
        conditions.push("mr.location_id = ?");
        params.push(requestedLocation);
      } else if (!authContext.isOrgWide) {
        if (authContext.facilityIds.length === 0) {
          return res.json([]);
        }
        const placeholders = authContext.facilityIds.map(() => "?").join(", ");
        conditions.push(`mr.location_id IN (${placeholders})`);
        params.push(...authContext.facilityIds);
      }

      if (query.status) {
        conditions.push("mr.status = ?");
        params.push(query.status);
      }
      if (query.priority) {
        conditions.push("mr.priority = ?");
        params.push(query.priority);
      }

      const rows = db
        .prepare(
          `
          SELECT
            mr.id,
            mr.organization_id,
            mr.location_id,
            l.name as location_name,
            mr.room_id,
            r.room_number,
            mr.requester_id,
            u.firstName,
            u.lastName,
            mr.description,
            mr.status,
            mr.priority,
            mr.created_at
          FROM Maintenance_Requests mr
          LEFT JOIN Locations l ON mr.location_id = l.id
          LEFT JOIN Rooms r ON mr.room_id = r.id
          LEFT JOIN Users u ON mr.requester_id = u.id
          WHERE ${conditions.join(" AND ")}
          ORDER BY mr.created_at DESC, mr.rowid DESC
        `
        )
        .all(...params) as MaintenanceDbRow[];

      res.json(rows.map(hydrateMaintenanceItem));
    }
  );

  router.post(
    "/api/maintenance",
    guards.requireAuth,
    guards.requireTenant,
    guards.requireCapability("facility:write"),
    validate({ body: createMaintenanceSchema }),
    async (req, res) => {
      const authContext = getAuthContext(res);
      const { location_id, room_id, description, priority, status } = req.body as {
        location_id?: string;
        room_id?: string | null;
        description: string;
        priority: MaintenancePriority;
        status: MaintenanceStatus;
      };

      const targetLocationId = location_id ?? authContext.facilityId;
      if (!targetLocationId) {
        return res.status(400).json({
          error: "A valid location_id is required to create a maintenance request.",
          code: "VALIDATION_ERROR",
        });
      }

      const facilityCheck = verifyFacilityAccess(db, authContext, targetLocationId);
      if (!facilityCheck.ok) {
        return res.status(facilityCheck.status ?? 403).json({
          error: facilityCheck.error,
          code: facilityCheck.code,
        });
      }

      const normalizedRoomId =
        typeof room_id === "string" && room_id.trim().length > 0 ? room_id.trim() : null;

      if (normalizedRoomId) {
        const roomRow = db
          .prepare("SELECT id, organization_id, location_id FROM Rooms WHERE id = ?")
          .get(normalizedRoomId) as
          | { id: string; organization_id: string; location_id: string }
          | undefined;

        if (!roomRow) {
          return res.status(404).json({
            error: "Referenced room was not found.",
            code: "ROOM_NOT_FOUND",
          });
        }
        if (roomRow.organization_id !== authContext.organizationId) {
          return res.status(403).json({
            error: "Access denied: room belongs to a different organization.",
            code: "FORBIDDEN_TENANT",
          });
        }
        if (roomRow.location_id !== targetLocationId) {
          return res.status(400).json({
            error: "Referenced room does not belong to the specified facility.",
            code: "VALIDATION_ERROR",
          });
        }
      }

      const id = crypto.randomUUID();
      db.prepare(
        `
        INSERT INTO Maintenance_Requests (
          id, organization_id, location_id, room_id, requester_id, description, status, priority
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `
      ).run(
        id,
        authContext.organizationId,
        targetLocationId,
        normalizedRoomId,
        authContext.userId,
        description,
        status,
        priority
      );

      const created = fetchMaintenanceById(db, id, authContext.organizationId);
      if (!created) {
        return res.status(500).json({
          error: "Failed to load created maintenance request",
          code: "MAINTENANCE_CREATE_ERROR",
        });
      }

      const auditCtx = extractRequestAuditContext(req);
      const auditService = resolveAuditService(req, db, injectedAuditService);
      await auditService.record({
        actorId: authContext.userId,
        organizationId: authContext.organizationId,
        facilityId: targetLocationId,
        resourceType: "maintenance_request",
        resourceId: id,
        action: "MAINTENANCE_REQUEST_CREATED",
        ipAddress: auditCtx.ipAddress,
        userAgent: auditCtx.userAgent,
        metadata: {
          room_id: normalizedRoomId,
          priority,
          status,
          description,
        },
      });

      const payload: CreateMaintenanceResponse = {
        success: true,
        id,
        request: created,
      };
      return res.status(201).json(payload);
    }
  );

  router.patch(
    "/api/maintenance/:id",
    guards.requireAuth,
    guards.requireTenant,
    guards.requireCapability("facility:write"),
    validate({ params: roomIdParamSchema, body: updateMaintenanceSchema }),
    async (req, res) => {
      const authContext = getAuthContext(res);
      const requestId = req.params.id;
      const { description, priority, status, room_id } = req.body as {
        description?: string;
        priority?: MaintenancePriority;
        status?: MaintenanceStatus;
        room_id?: string | null;
      };

      const existing = db
        .prepare(
          "SELECT id, organization_id, location_id, room_id, description, priority, status FROM Maintenance_Requests WHERE id = ?"
        )
        .get(requestId) as
        | {
            id: string;
            organization_id: string;
            location_id: string;
            room_id: string | null;
            description: string;
            priority: string;
            status: string;
          }
        | undefined;

      if (!existing) {
        return res.status(404).json({
          error: "Maintenance request not found.",
          code: "NOT_FOUND",
        });
      }
      if (existing.organization_id !== authContext.organizationId) {
        return res.status(403).json({
          error: "Access denied: maintenance request belongs to a different organization.",
          code: "FORBIDDEN_TENANT",
        });
      }

      const facilityCheck = verifyFacilityAccess(db, authContext, existing.location_id);
      if (!facilityCheck.ok) {
        return res.status(facilityCheck.status ?? 403).json({
          error: facilityCheck.error,
          code: facilityCheck.code,
        });
      }

      let nextRoomId = existing.room_id;
      if (room_id !== undefined) {
        const normalizedRoomId =
          typeof room_id === "string" && room_id.trim().length > 0 ? room_id.trim() : null;
        if (normalizedRoomId) {
          const roomRow = db
            .prepare("SELECT id, organization_id, location_id FROM Rooms WHERE id = ?")
            .get(normalizedRoomId) as
            | { id: string; organization_id: string; location_id: string }
            | undefined;
          if (!roomRow) {
            return res.status(404).json({
              error: "Referenced room was not found.",
              code: "ROOM_NOT_FOUND",
            });
          }
          if (roomRow.organization_id !== authContext.organizationId) {
            return res.status(403).json({
              error: "Access denied: room belongs to a different organization.",
              code: "FORBIDDEN_TENANT",
            });
          }
          if (roomRow.location_id !== existing.location_id) {
            return res.status(400).json({
              error: "Referenced room does not belong to this facility.",
              code: "VALIDATION_ERROR",
            });
          }
        }
        nextRoomId = normalizedRoomId;
      }

      const nextDescription = description ?? existing.description;
      const nextPriority = priority ?? existing.priority;
      const nextStatus = status ?? existing.status;

      db.prepare(
        `
        UPDATE Maintenance_Requests
        SET description = ?, priority = ?, status = ?, room_id = ?
        WHERE id = ? AND organization_id = ?
      `
      ).run(
        nextDescription,
        nextPriority,
        nextStatus,
        nextRoomId,
        requestId,
        authContext.organizationId
      );

      const updated = fetchMaintenanceById(db, requestId, authContext.organizationId);
      if (!updated) {
        return res.status(500).json({
          error: "Failed to reload updated maintenance request",
          code: "MAINTENANCE_UPDATE_ERROR",
        });
      }

      const auditCtx = extractRequestAuditContext(req);
      const auditService = resolveAuditService(req, db, injectedAuditService);
      await auditService.record({
        actorId: authContext.userId,
        organizationId: authContext.organizationId,
        facilityId: existing.location_id,
        resourceType: "maintenance_request",
        resourceId: requestId,
        action: "MAINTENANCE_REQUEST_UPDATED",
        ipAddress: auditCtx.ipAddress,
        userAgent: auditCtx.userAgent,
        metadata: {
          status: nextStatus,
          priority: nextPriority,
          room_id: nextRoomId,
        },
      });

      const payload: UpdateMaintenanceResponse = { success: true, request: updated };
      return res.json(payload);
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
          const empty: OccupancySummary = {
            site_id: null,
            total: 0,
            occupied: 0,
            available: 0,
            total_beds: 0,
            occupied_beds: 0,
            available_beds: 0,
            total_rooms: 0,
            available_rooms: 0,
            partially_occupied_rooms: 0,
            full_rooms: 0,
            maintenance_rooms: 0,
          };
          return res.json(empty);
        }

        const facilityCheck = verifyFacilityAccess(db, authContext, siteId);
        if (!facilityCheck.ok) {
          return res.status(facilityCheck.status ?? 403).json({
            error: facilityCheck.error,
            code: facilityCheck.code,
          });
        }

        const roomRows = db
          .prepare(
            `
            SELECT
              r.id,
              r.organization_id,
              r.location_id,
              r.room_number,
              r.capacity,
              r.status,
              COUNT(cr.id) as occupied_beds
            FROM Rooms r
            LEFT JOIN Client_Roster cr
              ON r.id = cr.room_id
              AND cr.check_out_date IS NULL
              AND cr.organization_id = ?
            WHERE r.location_id = ? AND r.organization_id = ?
            GROUP BY r.id
          `
          )
          .all(authContext.organizationId, siteId, authContext.organizationId) as Array<
          RoomDbRow & { occupied_beds: number }
        >;

        let totalBeds = 0;
        let occupiedBeds = 0;
        let availableBeds = 0;
        let availableRooms = 0;
        let partiallyOccupiedRooms = 0;
        let fullRooms = 0;
        let maintenanceRooms = 0;

        for (const row of roomRows) {
          const capacity = Math.max(1, Number(row.capacity) || 1);
          const occupied = Math.max(0, Number(row.occupied_beds) || 0);
          const status = computeRoomStatus(row.status, occupied, capacity);

          if (status === "maintenance") {
            maintenanceRooms += 1;
            continue;
          }

          totalBeds += capacity;
          occupiedBeds += occupied;
          availableBeds += Math.max(0, capacity - occupied);

          if (status === "available") {
            availableRooms += 1;
          } else if (status === "partially_occupied") {
            partiallyOccupiedRooms += 1;
          } else if (status === "full") {
            fullRooms += 1;
          }
        }

        const summary: OccupancySummary = {
          site_id: siteId,
          total: totalBeds,
          occupied: occupiedBeds,
          available: availableBeds,
          total_beds: totalBeds,
          occupied_beds: occupiedBeds,
          available_beds: availableBeds,
          total_rooms: roomRows.length,
          available_rooms: availableRooms,
          partially_occupied_rooms: partiallyOccupiedRooms,
          full_rooms: fullRooms,
          maintenance_rooms: maintenanceRooms,
        };

        res.json(summary);
      } catch (error) {
        console.error("GET /api/occupancy error:", error);
        res.status(500).json({ error: "Failed to fetch occupancy", code: "OCCUPANCY_ERROR" });
      }
    }
  );

  return router;
}
