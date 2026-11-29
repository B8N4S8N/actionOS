import crypto from "crypto";
import type Database from "better-sqlite3";
import { Router, type Request, type Response } from "express";
import type {
  CreateMaintenanceResponse,
  CreateRoomResponse,
  MaintenancePriority,
  MaintenanceStatus,
  OccupancySummary,
  RoomCheckInResponse,
  RoomCheckOutResponse,
  UpdateMaintenanceResponse,
  UpdateRoomStatusResponse,
} from "../../shared/contracts.js";
import {
  OperationalStoreError,
  resolveOperationalStore,
  type OperationalStore,
} from "../db/operational-store.js";
import { isDatabaseConnectionError } from "../db/postgres.js";
import { getAuthContext, type AuthGuards } from "../middleware/auth.js";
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

function resolveAuditService(
  req: Request,
  store: OperationalStore,
  injected?: AuditService
): AuditService {
  if (injected) return injected;
  const fromApp = req.app?.locals?.auditService as AuditService | undefined;
  if (fromApp) return fromApp;
  if (store.sqliteDb) return createAuditService({ sqliteDb: store.sqliteDb });
  throw new Error("AuditService is required when running facilities router on PostgreSQL.");
}

function handleFacilityRouteError(
  res: Response,
  err: unknown,
  fallbackMessage: string,
  fallbackCode: string
): Response {
  if (err instanceof OperationalStoreError) {
    return res.status(err.status).json({
      error: err.message,
      code: err.code,
      ...(err.extra ?? {}),
    });
  }
  if (isDatabaseConnectionError(err)) {
    return res.status(503).json({
      error: "Database is temporarily unavailable. Please try again shortly.",
      code: "DATABASE_UNREACHABLE",
    });
  }
  console.error(`[Facilities] ${fallbackCode}:`, err);
  return res.status(500).json({
    error: fallbackMessage,
    code: fallbackCode,
  });
}

export function createFacilitiesRouter(
  storeOrDb: OperationalStore | Database.Database,
  guards: AuthGuards,
  injectedAuditService?: AuditService
): Router {
  const store = resolveOperationalStore(storeOrDb);
  const router = Router();

  router.get(
    "/api/locations/:id/rooms",
    guards.requireAuth,
    guards.requireTenant,
    guards.requireCapability("facility:read"),
    validate({ params: idParamSchema }),
    guards.requireFacilityAccess({ paramField: "id", required: true }),
    async (req, res) => {
      try {
        const authContext = getAuthContext(res);
        const rooms = await store.listFacilityRooms(authContext.organizationId, req.params.id);
        return res.json(rooms);
      } catch (err) {
        return handleFacilityRouteError(
          res,
          err,
          "Failed to fetch rooms",
          "ROOMS_FETCH_ERROR"
        );
      }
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
      try {
        const authContext = getAuthContext(res);
        const { room_number, capacity, status } = req.body as {
          room_number: string;
          capacity: number;
          status: "available" | "maintenance";
        };
        const id = crypto.randomUUID();
        const normalizedCapacity = Math.max(1, Number(capacity) || 1);
        const initialStatus = status === "maintenance" ? "maintenance" : "available";

        const room = await store.createRoom({
          id,
          organizationId: authContext.organizationId,
          locationId: req.params.id,
          roomNumber: room_number,
          capacity: normalizedCapacity,
          status: initialStatus,
        });

        const auditCtx = extractRequestAuditContext(req);
        const auditService = resolveAuditService(req, store, injectedAuditService);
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
        return res.json(payload);
      } catch (err) {
        return handleFacilityRouteError(
          res,
          err,
          "Failed to create room",
          "ROOM_CREATE_ERROR"
        );
      }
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
        const result = await store.checkInRoom({
          authContext,
          organizationId: authContext.organizationId,
          roomId,
          clientId: client_id ?? null,
          beds: beds ?? 1,
        });

        const auditCtx = extractRequestAuditContext(req);
        const auditService = resolveAuditService(req, store, injectedAuditService);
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
        return handleFacilityRouteError(
          res,
          err,
          "Failed to check into room",
          "ROOM_CHECK_IN_ERROR"
        );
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
        const result = await store.checkOutRoom({
          authContext,
          organizationId: authContext.organizationId,
          roomId,
          rosterId: roster_id ?? null,
          clientId: client_id ?? null,
          beds,
        });

        const auditCtx = extractRequestAuditContext(req);
        const auditService = resolveAuditService(req, store, injectedAuditService);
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
        return handleFacilityRouteError(
          res,
          err,
          "Failed to check out of room",
          "ROOM_CHECK_OUT_ERROR"
        );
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
        const updatedRoom = await store.updateRoomStatus({
          authContext,
          organizationId: authContext.organizationId,
          roomId,
          status,
        });

        const auditCtx = extractRequestAuditContext(req);
        const auditService = resolveAuditService(req, store, injectedAuditService);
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
        return handleFacilityRouteError(
          res,
          err,
          "Failed to update room status",
          "ROOM_STATUS_ERROR"
        );
      }
    }
  );

  router.get(
    "/api/maintenance",
    guards.requireAuth,
    guards.requireTenant,
    guards.requireCapability("facility:read"),
    validate({ query: maintenanceQuerySchema }),
    async (_req, res) => {
      try {
        const authContext = getAuthContext(res);
        const query = (res.locals.validatedQuery ?? {}) as {
          location_id?: string;
          site_id?: string;
          status?: MaintenanceStatus;
          priority?: MaintenancePriority;
        };

        const requestedLocation = query.location_id ?? query.site_id;
        if (requestedLocation) {
          const facilityCheck = await store.verifyFacilityAccess(authContext, requestedLocation);
          if (!facilityCheck.ok) {
            return res.status(facilityCheck.status ?? 403).json({
              error: facilityCheck.error,
              code: facilityCheck.code,
            });
          }
        }

        const rows = await store.listMaintenanceRequests(authContext.organizationId, {
          locationId: requestedLocation,
          status: query.status,
          priority: query.priority,
          isOrgWide: authContext.isOrgWide,
          facilityIds: authContext.facilityIds,
        });
        return res.json(rows);
      } catch (err) {
        return handleFacilityRouteError(
          res,
          err,
          "Failed to fetch maintenance requests",
          "MAINTENANCE_LIST_ERROR"
        );
      }
    }
  );

  router.post(
    "/api/maintenance",
    guards.requireAuth,
    guards.requireTenant,
    guards.requireCapability("facility:write"),
    validate({ body: createMaintenanceSchema }),
    async (req, res) => {
      try {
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

        const facilityCheck = await store.verifyFacilityAccess(authContext, targetLocationId);
        if (!facilityCheck.ok) {
          return res.status(facilityCheck.status ?? 403).json({
            error: facilityCheck.error,
            code: facilityCheck.code,
          });
        }

        const id = crypto.randomUUID();
        const created = await store.createMaintenanceRequest({
          id,
          organizationId: authContext.organizationId,
          locationId: targetLocationId,
          roomId: room_id ?? null,
          requesterId: authContext.userId,
          description,
          status,
          priority,
        });

        const auditCtx = extractRequestAuditContext(req);
        const auditService = resolveAuditService(req, store, injectedAuditService);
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
            room_id: created.room_id,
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
      } catch (err) {
        return handleFacilityRouteError(
          res,
          err,
          "Failed to create maintenance request",
          "MAINTENANCE_CREATE_ERROR"
        );
      }
    }
  );

  router.patch(
    "/api/maintenance/:id",
    guards.requireAuth,
    guards.requireTenant,
    guards.requireCapability("facility:write"),
    validate({ params: roomIdParamSchema, body: updateMaintenanceSchema }),
    async (req, res) => {
      try {
        const authContext = getAuthContext(res);
        const requestId = req.params.id;
        const { description, priority, status, room_id } = req.body as {
          description?: string;
          priority?: MaintenancePriority;
          status?: MaintenanceStatus;
          room_id?: string | null;
        };

        const result = await store.updateMaintenanceRequest({
          authContext,
          organizationId: authContext.organizationId,
          requestId,
          description,
          priority,
          status,
          roomId: room_id,
          hasRoomIdField: room_id !== undefined,
        });

        const auditCtx = extractRequestAuditContext(req);
        const auditService = resolveAuditService(req, store, injectedAuditService);
        await auditService.record({
          actorId: authContext.userId,
          organizationId: authContext.organizationId,
          facilityId: result.request.location_id,
          resourceType: "maintenance_request",
          resourceId: requestId,
          action: "MAINTENANCE_REQUEST_UPDATED",
          ipAddress: auditCtx.ipAddress,
          userAgent: auditCtx.userAgent,
          metadata: {
            status: result.request.status,
            priority: result.request.priority,
            room_id: result.request.room_id,
          },
        });

        const payload: UpdateMaintenanceResponse = { success: true, request: result.request };
        return res.json(payload);
      } catch (err) {
        return handleFacilityRouteError(
          res,
          err,
          "Failed to update maintenance request",
          "MAINTENANCE_UPDATE_ERROR"
        );
      }
    }
  );

  router.get(
    "/api/occupancy",
    guards.requireAuth,
    guards.requireTenant,
    guards.requireCapability("facility:read"),
    validate({ query: occupancyQuerySchema }),
    async (_req, res) => {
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

        const facilityCheck = await store.verifyFacilityAccess(authContext, siteId);
        if (!facilityCheck.ok) {
          return res.status(facilityCheck.status ?? 403).json({
            error: facilityCheck.error,
            code: facilityCheck.code,
          });
        }

        const summary = await store.getOccupancySummary(authContext.organizationId, siteId);
        return res.json(summary);
      } catch (err) {
        return handleFacilityRouteError(
          res,
          err,
          "Failed to fetch occupancy",
          "OCCUPANCY_ERROR"
        );
      }
    }
  );

  return router;
}
