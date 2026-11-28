import crypto from "crypto";
import type Database from "better-sqlite3";
import { Router } from "express";
import {
  getAuthContext,
  verifyFacilityAccess,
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

export function createAdminRouter(
  db: Database.Database,
  auditService: AuditService,
  guards: AuthGuards
): Router {
  const router = Router();

  router.get(
    "/api/admin/users",
    guards.requireAuth,
    guards.requireTenant,
    guards.requireCapability("users:read"),
    (_req, res) => {
      const authContext = getAuthContext(res);
      const users = db
        .prepare(
          `
          SELECT u.*, ua.role_id, ua.location_id, r.name as role_name, l.name as location_name
          FROM Users u
          LEFT JOIN User_Access ua ON u.id = ua.user_id AND ua.organization_id = ?
          LEFT JOIN Roles r ON ua.role_id = r.id
          LEFT JOIN Locations l ON ua.location_id = l.id AND l.organization_id = ?
          WHERE u.organization_id = ?
        `
        )
        .all(authContext.organizationId, authContext.organizationId, authContext.organizationId);
      res.json(users);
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

      const targetUser = db
        .prepare("SELECT id, organization_id FROM Users WHERE id = ?")
        .get(id) as { id: string; organization_id: string } | undefined;

      if (!targetUser) {
        return res.status(404).json({ error: "User not found", code: "NOT_FOUND" });
      }
      if (targetUser.organization_id !== authContext.organizationId) {
        return res.status(403).json({
          error: "Access denied: user belongs to a different organization.",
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

      try {
        db.transaction(() => {
          if (status) {
            db.prepare("UPDATE Users SET status = ? WHERE id = ? AND organization_id = ?").run(
              status,
              id,
              authContext.organizationId
            );
          }
          if (role_id && location_id) {
            const hasAccess = db
              .prepare(
                "SELECT COUNT(*) as count FROM User_Access WHERE user_id = ? AND organization_id = ?"
              )
              .get(id, authContext.organizationId) as { count: number };
            if (hasAccess.count > 0) {
              db.prepare(
                "UPDATE User_Access SET role_id = ?, location_id = ? WHERE user_id = ? AND organization_id = ?"
              ).run(role_id, location_id, id, authContext.organizationId);
            } else {
              db.prepare(
                "INSERT INTO User_Access (user_id, role_id, location_id, organization_id) VALUES (?, ?, ?, ?)"
              ).run(id, role_id, location_id, authContext.organizationId);
            }
          }
        })();

        await auditService.record({
          actorId: authContext.userId,
          organizationId: authContext.organizationId,
          facilityId: location_id ?? authContext.facilityId,
          resourceType: "user",
          resourceId: id,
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

      if (location_id) {
        const facilityCheck = verifyFacilityAccess(db, authContext, location_id);
        if (!facilityCheck.ok) {
          return res.status(facilityCheck.status).json({
            error: facilityCheck.error,
            code: facilityCheck.code,
          });
        }
      }

      const id = crypto.randomUUID();
      const normalizedEmail = email.trim().toLowerCase();
      const auditCtx = extractRequestAuditContext(req);

      try {
        db.transaction(() => {
          db.prepare(
            "INSERT INTO Users (id, organization_id, email, firstName, lastName, status) VALUES (?, ?, ?, ?, ?, ?)"
          ).run(
            id,
            authContext.organizationId,
            normalizedEmail,
            firstName ?? null,
            lastName ?? null,
            "Active"
          );

          if (role_id && location_id) {
            db.prepare(
              "INSERT INTO User_Access (user_id, role_id, location_id, organization_id) VALUES (?, ?, ?, ?)"
            ).run(id, role_id, location_id, authContext.organizationId);
          }
        })();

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
    (_req, res) => {
      const authContext = getAuthContext(res);
      if (authContext.isOrgWide) {
        const locations = db
          .prepare("SELECT * FROM Locations WHERE organization_id = ?")
          .all(authContext.organizationId);
        return res.json(locations);
      }

      if (authContext.facilityIds.length === 0) {
        return res.json([]);
      }

      const placeholders = authContext.facilityIds.map(() => "?").join(", ");
      const locations = db
        .prepare(
          `SELECT * FROM Locations WHERE organization_id = ? AND id IN (${placeholders})`
        )
        .all(authContext.organizationId, ...authContext.facilityIds);
      res.json(locations);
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

      const id = crypto.randomUUID();
      const auditCtx = extractRequestAuditContext(req);

      try {
        db.prepare(
          "INSERT INTO Locations (id, organization_id, name, address, type) VALUES (?, ?, ?, ?, ?)"
        ).run(id, authContext.organizationId, name, address ?? null, type ?? null);

        await auditService.record({
          actorId: authContext.userId,
          organizationId: authContext.organizationId,
          facilityId: id,
          resourceType: "facility",
          resourceId: id,
          action: "LOCATION_CREATED",
          ipAddress: auditCtx.ipAddress,
          userAgent: auditCtx.userAgent,
          metadata: { name, address: address ?? null, type: type ?? null },
        });

        res.json({ success: true, id });
      } catch (error) {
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
        console.error("GET /api/admin/audit-logs error:", error);
        res.status(500).json({ error: "Failed to fetch audit logs", code: "AUDIT_LOG_ERROR" });
      }
    }
  );

  return router;
}
