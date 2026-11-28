import type Database from "better-sqlite3";
import type express from "express";
import type { AuthGuards } from "../middleware/auth.js";
import type { RateLimiters } from "../middleware/rate-limit.js";
import type { AuditService } from "../services/audit.js";
import { createAdminRouter } from "./admin.js";
import { createAuthRouter } from "./auth.js";
import { createClientsRouter } from "./clients.js";
import { createFacilitiesRouter } from "./facilities.js";
import { createHealthRouter } from "./health.js";
import { createHmisRouter } from "./hmis.js";
import { createIncidentsRouter } from "./incidents.js";
import { createInventoryRouter } from "./inventory.js";
import { createOperationsRouter } from "./operations.js";
import { createOutreachRouter } from "./outreach.js";

export interface RouteDependencies {
  db: Database.Database;
  auditService: AuditService;
  guards: AuthGuards;
  rateLimiters: RateLimiters;
}

export function registerRoutes(app: express.Express, deps: RouteDependencies): void {
  app.use(createHealthRouter());
  app.use(createAuthRouter(deps.db, deps.auditService, deps.guards, deps.rateLimiters));
  app.use(createAdminRouter(deps.db, deps.auditService, deps.guards));
  app.use(createInventoryRouter(deps.db, deps.guards, deps.rateLimiters));
  app.use(createClientsRouter(deps.db, deps.guards));
  app.use(createOutreachRouter(deps.db, deps.guards, deps.rateLimiters));
  app.use(createFacilitiesRouter(deps.db, deps.guards));
  app.use(createHmisRouter(deps.db, deps.guards));
  app.use(createIncidentsRouter(deps.db, deps.guards));
  app.use(createOperationsRouter(deps.db, deps.guards, deps.rateLimiters));
}
