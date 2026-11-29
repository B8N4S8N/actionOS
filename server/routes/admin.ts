import crypto from "crypto";
import type Database from "better-sqlite3";
import { Router } from "express";
import { isDatabaseConnectionError } from "../db/postgres.js";
import {
  createTenantStore,
  TenantStoreDomainError,
  type TenantStore,
} from "../db/tenant-store.js";
import {
  getAuthContext,
  verifyFacilityAccessWithStore,
  type AuthGuards,
} from "../middleware/auth.js";
import { extractRequestAuditContext } from "../middleware/request-context.js";
import { validate } from "../middleware/validate.js";
import type { AuditService } from "../services/audit.js";
import {
  auditLogsQuerySchema,
  createAdminUserSchema,
  createLocationSchema,
  idParamSchema,
  updateAdminUserSchema,
} from "../validation/schemas.js";

function resolveTenantStore(storeOrDb: TenantStore | Database.Database): TenantStore {
  if (
    typeof storeOrDb === "object" &&
    storeOrDb !== null &&
    "backend" in storeOrDb &&
    typeof (storeOrDb as TenantStore).listAdminUsers === "function"
  ) {
    return storeOrDb as TenantStore;
  }
  return createTenantStore({ sqliteDb: storeOrDb as Database.Database });
}

export function createAdminRouter(
  storeOrDb: TenantStore | Database.Database,
  auditService: AuditService,
  guards: AuthGuards
): Router {
  const tenantStore = resolveTenantStore(storeOrDb);
  const router = Router();

  router.get(
    "/api/admin/users",
    guards.requireAuth,
    guards.requireTenant,
    guards.requireCapability("users:read"),
    async (_req, res) => {
      try {
        const authContext = getAuthContext(res);
        const users = await tenantStore.listAdminUsers(authContext.organizationId);
        res.json(users);
      } catch (error) {
        if (isDatabaseConnectionError(error)) {
          return res.status(503).json({
            error: "Database is temporarily unavailable. Please try again shortly.",
            code: "DATABASE_UNREACHABLE",
          });
        }
        console.error("GET /api/admin/users error:", error);
        res.status(500).json({ error: "Failed to fetch users", code: "USER_LIST_ERROR" });
      }
    }
  );

  router.put(
    "/api/admin/users/:id",
    guards.requireAuth,
    guards.requireTenant,
    guards.requireCapability("users:write"),
    validate({ params: idParamSchema, body: updateAdminUserSchema }),
    async (req, res) => {
      const authContext = getAuthContext(res);
      const { role_id, location_id, status } = req.body as {
        role_id?: string;
        location_id?: string;
        status?: string;
      };
      const { id } = req.params;
      const auditCtx = extractRequestAuditContext(req);

      try {
        if (location_id) {
          const facilityCheck = await verifyFacilityAccessWithStore(
            tenantStore,
            authContext,
            location_id
          );
          if (!facilityCheck.ok) {
            return res.status(facilityCheck.status ?? 403).json({
              error: facilityCheck.error,
              code: facilityCheck.code,
            });
          }
        }

        const updateResult = await tenantStore.updateAdminUser({
          organizationId: authContext.organizationId,
          targetUserIdOrClerkId: id,
          roleId: role_id,
          locationId: location_id,
          status,
        });

        if (updateResult.ok === false) {
          return res.status(updateResult.status).json({
            error: updateResult.error,
            code: updateResult.code,
          });
        }

        await auditService.record({
          actorId: authContext.userId,
          organizationId: authContext.organizationId,
          facilityId: location_id ?? authContext.facilityId,
          resourceType: "user",
          resourceId: updateResult.resolvedUserId,
          action: "USER_UPDATED_BY_ADMIN",
          ipAddress: auditCtx.ipAddress,
          userAgent: auditCtx.userAgent,
          metadata: {
            role_id: role_id ?? null,
            location_id: location_id ?? null,
            status: status ?? null,
          },
        });

        res.json({ success: true });
      } catch (e) {
        if (e instanceof TenantStoreDomainError) {
          return res.status(e.statusCode).json({ error: e.message, code: e.code });
        }
        if (isDatabaseConnectionError(e)) {
          return res.status(503).json({
            error: "Database is temporarily unavailable. Please try again shortly.",
            code: "DATABASE_UNREACHABLE",
          });
        }
        console.error(e);
        res.status(500).json({ error: "Failed to update user", code: "USER_UPDATE_ERROR" });
      }
    }
  );

  router.post(
    "/api/admin/users",
    guards.requireAuth,
    guards.requireTenant,
    guards.requireCapability("users:write"),
    validate({ body: createAdminUserSchema }),
    async (req, res) => {
      const authContext = getAuthContext(res);
      const { email, firstName, lastName, role_id, location_id } = req.body as {
        email: string;
        firstName?: string | null;
        lastName?: string | null;
        role_id?: string;
        location_id?: string;
      };

      const normalizedEmail = email.trim().toLowerCase();
      const auditCtx = extractRequestAuditContext(req);

      try {
        if (location_id) {
          const facilityCheck = await verifyFacilityAccessWithStore(
            tenantStore,
            authContext,
            location_id
          );
          if (!facilityCheck.ok) {
            return res.status(facilityCheck.status ?? 403).json({
              error: facilityCheck.error,
              code: facilityCheck.code,
            });
          }
        }

        const { id } = await tenantStore.createAdminUser({
          id: crypto.randomUUID(),
          organizationId: authContext.organizationId,
          email: normalizedEmail,
          firstName: firstName ?? null,
          lastName: lastName ?? null,
          roleId: role_id,
          locationId: location_id,
        });

        await auditService.record({
          actorId: authContext.userId,
          organizationId: authContext.organizationId,
          facilityId: location_id ?? authContext.facilityId,
          resourceType: "user",
          resourceId: id,
          action: "USER_CREATED_BY_ADMIN",
          ipAddress: auditCtx.ipAddress,
          userAgent: auditCtx.userAgent,
          metadata: {
            email: normalizedEmail,
            role_id: role_id ?? null,
            location_id: location_id ?? null,
          },
        });

        res.json({ success: true, id });
      } catch (error) {
        if (error instanceof TenantStoreDomainError) {
          return res.status(error.statusCode).json({ error: error.message, code: error.code });
        }
        if (isDatabaseConnectionError(error)) {
          return res.status(503).json({
            error: "Database is temporarily unavailable. Please try again shortly.",
            code: "DATABASE_UNREACHABLE",
          });
        }
        console.error("POST /api/admin/users error:", error);
        res.status(500).json({ error: "Failed to create user", code: "USER_CREATE_ERROR" });
      }
    }
  );

  router.get(
    "/api/admin/locations",
    guards.requireAuth,
    guards.requireTenant,
    guards.requireCapability("facility:read"),
    async (_req, res) => {
      try {
        const authContext = getAuthContext(res);
        if (authContext.isOrgWide) {
          const locations = await tenantStore.listOrgFacilities(authContext.organizationId);
          return res.json(locations);
        }

        if (authContext.facilityIds.length === 0) {
          return res.json([]);
        }

        const locations = await tenantStore.listOrgFacilities(
          authContext.organizationId,
          authContext.facilityIds
        );
        res.json(locations);
      } catch (error) {
        if (isDatabaseConnectionError(error)) {
          return res.status(503).json({
            error: "Database is temporarily unavailable. Please try again shortly.",
            code: "DATABASE_UNREACHABLE",
          });
        }
        console.error("GET /api/admin/locations error:", error);
        res.status(500).json({ error: "Failed to fetch locations", code: "LOCATION_LIST_ERROR" });
      }
    }
  );

  router.post(
    "/api/admin/locations",
    guards.requireAuth,
    guards.requireTenant,
    guards.requireCapability("facility:write"),
    validate({ body: createLocationSchema }),
    async (req, res) => {
      const authContext = getAuthContext(res);
      const { name, address, type } = req.body as {
        name: string;
        address?: string | null;
        type?: string | null;
      };

      const auditCtx = extractRequestAuditContext(req);

      try {
        const created = await tenantStore.createFacility({
          id: crypto.randomUUID(),
          organizationId: authContext.organizationId,
          name,
          address: address ?? null,
          type: type ?? null,
        });

        await auditService.record({
          actorId: authContext.userId,
          organizationId: authContext.organizationId,
          facilityId: created.id,
          resourceType: "facility",
          resourceId: created.id,
          action: "LOCATION_CREATED",
          ipAddress: auditCtx.ipAddress,
          userAgent: auditCtx.userAgent,
          metadata: { name, address: address ?? null, type: type ?? null },
        });

        res.json({ success: true, id: created.id });
      } catch (error) {
        if (isDatabaseConnectionError(error)) {
          return res.status(503).json({
            error: "Database is temporarily unavailable. Please try again shortly.",
            code: "DATABASE_UNREACHABLE",
          });
        }
        console.error("POST /api/admin/locations error:", error);
        res.status(500).json({ error: "Failed to create location", code: "LOCATION_CREATE_ERROR" });
      }
    }
  );

  router.get(
    "/api/admin/audit-logs",
    guards.requireAuth,
    guards.requireTenant,
    guards.requireCapability("audit:read"),
    validate({ query: auditLogsQuerySchema }),
    async (_req, res) => {
      try {
        const authContext = getAuthContext(res);
        const query = (res.locals.validatedQuery ?? {}) as {
          resource_type?: string;
          action?: string;
          limit?: number;
        };

        const logs = await auditService.list({
          organizationId: authContext.organizationId,
          resourceType: query.resource_type,
          action: query.action,
          limit: query.limit ?? 100,
        });
        res.json({ logs });
      } catch (error) {
        if (isDatabaseConnectionError(error)) {
          return res.status(503).json({
            error: "Database is temporarily unavailable. Please try again shortly.",
            code: "DATABASE_UNREACHABLE",
          });
        }
        console.error("GET /api/admin/audit-logs error:", error);
        res.status(500).json({ error: "Failed to fetch audit logs", code: "AUDIT_LOG_ERROR" });
      }
    }
  );

  return router;
}
