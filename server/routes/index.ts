import type Database from "better-sqlite3";
import type express from "express";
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
  db: Database.Database;
  auditService: AuditService;
  guards: AuthGuards;
  rateLimiters: RateLimiters;
  emailService?: EmailService;
}

export function registerRoutes(app: express.Express, deps: RouteDependencies): void {
  const emailService = deps.emailService ?? createEmailService();

  app.use(createHealthRouter());
  app.use(createAuthRouter(deps.db, deps.auditService, deps.guards, deps.rateLimiters));
  app.use(
    createOnboardingRouter(
      deps.db,
      deps.auditService,
      deps.guards,
      deps.rateLimiters,
      emailService
    )
  );
  app.use(
    createInvitationsRouter(
      deps.db,
      deps.auditService,
      deps.guards,
      deps.rateLimiters,
      emailService
    )
  );
  app.use(createAdminRouter(deps.db, deps.auditService, deps.guards));
  app.use(createDashboardRouter(deps.db, deps.auditService, deps.guards));
  app.use(createInventoryRouter(deps.db, deps.guards, deps.rateLimiters));
  app.use(createClientsRouter(deps.db, deps.guards));
  app.use(createOutreachRouter(deps.db, deps.guards, deps.rateLimiters));
  app.use(createFacilitiesRouter(deps.db, deps.guards));
  app.use(createHmisRouter(deps.db, deps.guards));
  app.use(createIncidentsRouter(deps.db, deps.guards));
  app.use(createOperationsRouter(deps.db, deps.guards, deps.rateLimiters));
  app.use(createPortalRouter(deps.db, deps.auditService, deps.guards));
}
