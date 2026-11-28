import type Database from "better-sqlite3";
import type express from "express";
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
}

export function registerRoutes(app: express.Express, deps: RouteDependencies): void {
  app.use(createHealthRouter());
  app.use(createAuthRouter(deps.db));
  app.use(createAdminRouter(deps.db, deps.auditService));
  app.use(createInventoryRouter(deps.db));
  app.use(createClientsRouter(deps.db));
  app.use(createOutreachRouter(deps.db));
  app.use(createFacilitiesRouter(deps.db));
  app.use(createHmisRouter(deps.db));
  app.use(createIncidentsRouter(deps.db));
  app.use(createOperationsRouter(deps.db));
}
