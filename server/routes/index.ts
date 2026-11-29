import type Database from "better-sqlite3";
import express from "express";
import type { OperationalStore } from "../db/operational-store.js";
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
  operationalStore: OperationalStore;
  db: Database.Database | null;
  auditService: AuditService;
  guards: AuthGuards;
  rateLimiters: RateLimiters;
  emailService?: EmailService;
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

  // Operational routes backed by OperationalStore (shared Postgres in production, SQLite in local dev/tests)
  app.use(
    createInventoryRouter(
      deps.operationalStore,
      deps.guards,
      deps.rateLimiters,
      deps.auditService
    )
  );
  app.use(createClientsRouter(deps.operationalStore, deps.guards, deps.auditService));
  app.use(
    createOutreachRouter(
      deps.operationalStore,
      deps.guards,
      deps.rateLimiters,
      deps.auditService
    )
  );
  app.use(createFacilitiesRouter(deps.operationalStore, deps.guards, deps.auditService));
  app.use(createHmisRouter(deps.operationalStore, deps.guards, deps.auditService));
  app.use(
    createIncidentsRouter(deps.operationalStore, deps.guards, {
      auditService: deps.auditService,
    })
  );
  app.use(
    createOperationsRouter(
      deps.operationalStore,
      deps.guards,
      deps.rateLimiters,
      deps.auditService
    )
  );
  app.use(createPortalRouter(deps.operationalStore, deps.auditService, deps.guards));
}
