import type Database from "better-sqlite3";
import { Router, type NextFunction, type Request, type Response } from "express";
import { getAuthContext, type AuthGuards } from "../middleware/auth.js";
import { extractRequestAuditContext } from "../middleware/request-context.js";
import { validate } from "../middleware/validate.js";
import type { AuditService } from "../services/audit.js";
import {
  canManageDashboardAdmin,
  createTemplate,
  DashboardServiceError,
  ensureDashboardTables,
  getDashboardConfig,
  isStaffContext,
  listMemberGrants,
  listOrgTemplates,
  resetUserLayout,
  saveUserLayout,
  updateMemberGrants,
  updateOrgEntitlements,
  updateTemplate,
} from "../services/dashboard.js";
import {
  createTemplateSchema,
  grantUserIdParamSchema,
  saveLayoutSchema,
  templateIdParamSchema,
  updateEntitlementsSchema,
  updateTemplateSchema,
  updateUserGrantsSchema,
  type CreateTemplateInput,
  type SaveLayoutInput,
  type UpdateEntitlementsInput,
  type UpdateTemplateInput,
  type UpdateUserGrantsInput,
} from "../validation/dashboard.js";

function requireStaffDashboardAccess(
  _req: Request,
  res: Response,
  next: NextFunction
) {
  const authContext = getAuthContext(res);
  if (!isStaffContext(authContext)) {
    return res.status(403).json({
      error: "Resident accounts cannot access the staff dashboard.",
      code: "FORBIDDEN_STAFF_ONLY",
    });
  }
  return next();
}

function requireDashboardAdminAccess(
  _req: Request,
  res: Response,
  next: NextFunction
) {
  const authContext = getAuthContext(res);
  if (!canManageDashboardAdmin(authContext)) {
    return res.status(403).json({
      error: "Administrator permissions are required for dashboard governance.",
      code: "FORBIDDEN_CAPABILITY",
      required: ["org:manage"],
    });
  }
  return next();
}

function handleDashboardError(res: Response, error: unknown, fallbackMessage: string) {
  if (error instanceof DashboardServiceError) {
    return res.status(error.statusCode).json({
      error: error.message,
      code: error.code,
      ...(error.extra ?? {}),
    });
  }
  console.error("[Dashboard] Unexpected error:", error);
  return res.status(500).json({
    error: fallbackMessage,
    code: "DASHBOARD_ERROR",
  });
}

export function createDashboardRouter(
  db: Database.Database,
  auditService: AuditService,
  guards: AuthGuards
): Router {
  ensureDashboardTables(db);
  const router = Router();

  // --------------------------------------------------------------------------
  // Staff Dashboard Configuration (Server-Authoritative Modules + Layout)
  // --------------------------------------------------------------------------
  router.get(
    "/api/dashboard/config",
    guards.requireAuth,
    guards.requireTenant,
    requireStaffDashboardAccess,
    (_req, res) => {
      try {
        const authContext = getAuthContext(res);
        const config = getDashboardConfig(db, authContext);
        res.json(config);
      } catch (error) {
        handleDashboardError(res, error, "Failed to load dashboard configuration.");
      }
    }
  );

  // --------------------------------------------------------------------------
  // Phase 3 — Customize: Per-User Layout Persistence & Reset
  // --------------------------------------------------------------------------
  router.put(
    "/api/dashboard/layout",
    guards.requireAuth,
    guards.requireTenant,
    requireStaffDashboardAccess,
    validate({ body: saveLayoutSchema }),
    async (req, res) => {
      try {
        const authContext = getAuthContext(res);
        const { layout: submittedLayout } = req.body as SaveLayoutInput;
        const result = saveUserLayout(db, authContext, submittedLayout);
        const auditCtx = extractRequestAuditContext(req);

        await auditService.record({
          actorId: authContext.userId,
          organizationId: authContext.organizationId,
          facilityId: authContext.facilityId,
          resourceType: "dashboard_layout",
          resourceId: authContext.userId,
          action: "DASHBOARD_LAYOUT_UPDATED",
          ipAddress: auditCtx.ipAddress,
          userAgent: auditCtx.userAgent,
          metadata: {
            moduleCount: result.layout.length,
            visibleModules: result.layout
              .filter((item) => item.visible)
              .map((item) => item.moduleKey),
          },
        });

        res.json(result);
      } catch (error) {
        handleDashboardError(res, error, "Failed to save dashboard layout.");
      }
    }
  );

  router.delete(
    "/api/dashboard/layout",
    guards.requireAuth,
    guards.requireTenant,
    requireStaffDashboardAccess,
    async (req, res) => {
      try {
        const authContext = getAuthContext(res);
        const result = resetUserLayout(db, authContext);
        const auditCtx = extractRequestAuditContext(req);

        await auditService.record({
          actorId: authContext.userId,
          organizationId: authContext.organizationId,
          facilityId: authContext.facilityId,
          resourceType: "dashboard_layout",
          resourceId: authContext.userId,
          action: "DASHBOARD_LAYOUT_RESET",
          ipAddress: auditCtx.ipAddress,
          userAgent: auditCtx.userAgent,
          metadata: {
            activeTemplateId: result.activeTemplate.id,
          },
        });

        res.json(result);
      } catch (error) {
        handleDashboardError(res, error, "Failed to reset dashboard layout.");
      }
    }
  );

  // --------------------------------------------------------------------------
  // Phase 1 — Compose: Templates & Org Module Entitlements (Admin-Only)
  // --------------------------------------------------------------------------
  router.get(
    "/api/dashboard/templates",
    guards.requireAuth,
    guards.requireTenant,
    requireStaffDashboardAccess,
    requireDashboardAdminAccess,
    (_req, res) => {
      try {
        const authContext = getAuthContext(res);
        const result = listOrgTemplates(db, authContext.organizationId);
        res.json(result);
      } catch (error) {
        handleDashboardError(res, error, "Failed to list dashboard templates.");
      }
    }
  );

  router.post(
    "/api/dashboard/templates",
    guards.requireAuth,
    guards.requireTenant,
    requireStaffDashboardAccess,
    requireDashboardAdminAccess,
    validate({ body: createTemplateSchema }),
    async (req, res) => {
      try {
        const authContext = getAuthContext(res);
        const input = req.body as CreateTemplateInput;
        const template = createTemplate(db, authContext, input);
        const auditCtx = extractRequestAuditContext(req);

        await auditService.record({
          actorId: authContext.userId,
          organizationId: authContext.organizationId,
          facilityId: template.facilityId ?? authContext.facilityId,
          resourceType: "dashboard_template",
          resourceId: template.id,
          action: "DASHBOARD_TEMPLATE_CREATED",
          ipAddress: auditCtx.ipAddress,
          userAgent: auditCtx.userAgent,
          metadata: {
            name: template.name,
            roleId: template.roleId,
            isDefault: template.isDefault,
            presetId: input.presetId ?? null,
          },
        });

        res.status(201).json({ template });
      } catch (error) {
        handleDashboardError(res, error, "Failed to create dashboard template.");
      }
    }
  );

  router.put(
    "/api/dashboard/templates/:id",
    guards.requireAuth,
    guards.requireTenant,
    requireStaffDashboardAccess,
    requireDashboardAdminAccess,
    validate({ params: templateIdParamSchema, body: updateTemplateSchema }),
    async (req, res) => {
      try {
        const authContext = getAuthContext(res);
        const { id } = req.params;
        const input = req.body as UpdateTemplateInput;
        const template = updateTemplate(db, authContext, id, input);
        const auditCtx = extractRequestAuditContext(req);

        await auditService.record({
          actorId: authContext.userId,
          organizationId: authContext.organizationId,
          facilityId: template.facilityId ?? authContext.facilityId,
          resourceType: "dashboard_template",
          resourceId: template.id,
          action: "DASHBOARD_TEMPLATE_UPDATED",
          ipAddress: auditCtx.ipAddress,
          userAgent: auditCtx.userAgent,
          metadata: {
            name: template.name,
            roleId: template.roleId,
            isDefault: template.isDefault,
          },
        });

        res.json({ template });
      } catch (error) {
        handleDashboardError(res, error, "Failed to update dashboard template.");
      }
    }
  );

  router.put(
    "/api/dashboard/entitlements",
    guards.requireAuth,
    guards.requireTenant,
    requireStaffDashboardAccess,
    requireDashboardAdminAccess,
    validate({ body: updateEntitlementsSchema }),
    async (req, res) => {
      try {
        const authContext = getAuthContext(res);
        const { updates } = req.body as UpdateEntitlementsInput;
        const entitlements = updateOrgEntitlements(db, authContext, updates);
        const auditCtx = extractRequestAuditContext(req);

        await auditService.record({
          actorId: authContext.userId,
          organizationId: authContext.organizationId,
          facilityId: authContext.facilityId,
          resourceType: "module_entitlements",
          resourceId: authContext.organizationId,
          action: "DASHBOARD_ENTITLEMENTS_UPDATED",
          ipAddress: auditCtx.ipAddress,
          userAgent: auditCtx.userAgent,
          metadata: {
            updates,
          },
        });

        res.json({ entitlements });
      } catch (error) {
        handleDashboardError(res, error, "Failed to update organization entitlements.");
      }
    }
  );

  // --------------------------------------------------------------------------
  // Phase 2 — Grants: Per-User Permission Overrides (Admin-Only)
  // --------------------------------------------------------------------------
  router.get(
    "/api/dashboard/grants",
    guards.requireAuth,
    guards.requireTenant,
    requireStaffDashboardAccess,
    requireDashboardAdminAccess,
    (_req, res) => {
      try {
        const authContext = getAuthContext(res);
        const members = listMemberGrants(db, authContext);
        res.json({
          organizationId: authContext.organizationId,
          members,
        });
      } catch (error) {
        handleDashboardError(res, error, "Failed to load user module grants.");
      }
    }
  );

  router.put(
    "/api/dashboard/grants/:userId",
    guards.requireAuth,
    guards.requireTenant,
    requireStaffDashboardAccess,
    requireDashboardAdminAccess,
    validate({ params: grantUserIdParamSchema, body: updateUserGrantsSchema }),
    async (req, res) => {
      try {
        const authContext = getAuthContext(res);
        const { userId } = req.params;
        const { overrides } = req.body as UpdateUserGrantsInput;
        const member = updateMemberGrants(db, authContext, userId, overrides);
        const auditCtx = extractRequestAuditContext(req);

        await auditService.record({
          actorId: authContext.userId,
          organizationId: authContext.organizationId,
          facilityId: authContext.facilityId,
          resourceType: "dashboard_grants",
          resourceId: userId,
          action: "DASHBOARD_GRANTS_UPDATED",
          ipAddress: auditCtx.ipAddress,
          userAgent: auditCtx.userAgent,
          metadata: {
            targetUserId: userId,
            overrides,
            effectiveModules: member.effectiveModules,
          },
        });

        res.json({ member });
      } catch (error) {
        handleDashboardError(res, error, "Failed to update user module grants.");
      }
    }
  );

  return router;
}
