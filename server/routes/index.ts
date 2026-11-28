import type Database from "better-sqlite3";
import express from "express";
import type { TenantStore } from "../db/tenant-store.js";
import type { AuthGuards } from "../middleware/auth.js";
import type { RateLimiters } from "../middleware/rate-limit.js";
import type { AuditService } from "../services/audit.js";
import { createEmailService, type EmailService } from "../services/email.js";
import { createAdminRouter } from "./admin.js";
import { createAuthRouter } from "./auth.js";
import { createClientsRouter } from "./clients.js";
import { createDashboardRouter } from "./dashboard.js";
import { createFacilitiesRouter } from "./facilities.js";
import { createHealthRouter } from "./health.js";
import { createHmisRouter } from "./hmis.js";
import { createIncidentsRouter } from "./incidents.js";
import { createInventoryRouter } from "./inventory.js";
import { createInvitationsRouter } from "./invitations.js";
import { createOnboardingRouter } from "./onboarding.js";
import { createOperationsRouter } from "./operations.js";
import { createOutreachRouter } from "./outreach.js";
import { createPortalRouter } from "./portal.js";

export interface RouteDependencies {
  tenantStore: TenantStore;
  db: Database.Database | null;
  auditService: AuditService;
  guards: AuthGuards;
  rateLimiters: RateLimiters;
  emailService?: EmailService;
}

const UNMIGRATED_OPERATIONAL_PREFIXES = [
  "/api/inventory",
  "/api/clients",
  "/api/outreach",
  "/api/facilities",
  "/api/hmis",
  "/api/incidents",
  "/api/operations",
  "/api/portal",
] as const;

function createPostgresPendingOperationalRouter(guards: AuthGuards): express.Router {
  const router = express.Router();
  for (const prefix of UNMIGRATED_OPERATIONAL_PREFIXES) {
    router.all(
      `${prefix}*`,
      guards.requireAuth,
      guards.requireTenant,
      (_req, res) => {
        res.status(503).json({
          error:
            "This operational module has not yet been migrated from local SQLite to shared PostgreSQL (scheduled for Phase 3).",
          code: "STORAGE_NOT_MIGRATED",
        });
      }
    );
  }
  return router;
}

export function registerRoutes(app: express.Express, deps: RouteDependencies): void {
  const emailService = deps.emailService ?? createEmailService();

  app.use(createHealthRouter());
  app.use(createAuthRouter(deps.tenantStore, deps.auditService, deps.guards, deps.rateLimiters));
  app.use(
    createOnboardingRouter(
      deps.tenantStore,
      deps.auditService,
      deps.guards,
      deps.rateLimiters,
      emailService
    )
  );
  app.use(
    createInvitationsRouter(
      deps.tenantStore,
      deps.auditService,
      deps.guards,
      deps.rateLimiters,
      emailService
    )
  );
  app.use(createAdminRouter(deps.tenantStore, deps.auditService, deps.guards));
  app.use(createDashboardRouter(deps.tenantStore, deps.auditService, deps.guards));

  if (deps.db) {
    app.use(createInventoryRouter(deps.db, deps.guards, deps.rateLimiters));
    app.use(createClientsRouter(deps.db, deps.guards));
    app.use(createOutreachRouter(deps.db, deps.guards, deps.rateLimiters));
    app.use(createFacilitiesRouter(deps.db, deps.guards));
    app.use(createHmisRouter(deps.db, deps.guards));
    app.use(createIncidentsRouter(deps.db, deps.guards));
    app.use(createOperationsRouter(deps.db, deps.guards, deps.rateLimiters));
    app.use(createPortalRouter(deps.db, deps.auditService, deps.guards));
  } else {
    app.use(createPostgresPendingOperationalRouter(deps.guards));
  }
}
