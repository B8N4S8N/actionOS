import type Database from "better-sqlite3";
import express, { type NextFunction, type Request, type Response } from "express";
import helmet from "helmet";
import path from "path";
import { getServerConfig } from "./config/env.js";
import { createOperationalStore, type OperationalStore } from "./db/operational-store.js";
import {
  DatabaseUnavailableError,
  getPostgresDb,
  isDatabaseConnectionError,
  verifyPostgresConnection,
  type PostgresDb,
} from "./db/postgres.js";
import { initDatabase } from "./db/sqlite.js";
import { createTenantStore, type TenantStore } from "./db/tenant-store.js";
import {
  createAuthGuards,
  createClerkSessionMiddleware,
  type AuthVerifier,
  type ClerkProfileResolver,
} from "./middleware/auth.js";
import { createRateLimiters, type RateLimitOptions } from "./middleware/rate-limit.js";
import { registerRoutes } from "./routes/index.js";
import { createAuditService, type AuditService } from "./services/audit.js";
import {
  repairOrphanedOrgAdmins,
  repairOrphanedOrgAdminsWithStore,
} from "./services/org-admin-repair.js";

export interface CreateAppOptions {
  dbPath?: string;
  databaseUrl?: string | null;
  /**
   * Optional Drizzle Postgres instance (used by tests to inject a Postgres test
   * double or shared pool without modifying global environment variables).
   */
  postgresDb?: PostgresDb | null;
  enableVite?: boolean;
  serveStatic?: boolean;
  seedDefaults?: boolean;
  /**
   * Runs the safe, idempotent startup repair for any organization missing an admin
   * membership (`org_admin`, `admin`, `super_admin`). Defaults to true.
   */
  repairOrphanedOrgAdmins?: boolean;
  /**
   * Optional verifier injected in unit/integration tests to verify requests
   * without calling live Clerk APIs. Never weakens production defaults when omitted.
   */
  authVerifier?: AuthVerifier;
  /**
   * Optional profile resolver override injected in unit/integration tests to
   * simulate lazy Clerk profile verification on cold serverless instances.
   */
  profileResolver?: ClerkProfileResolver;
  /**
   * Optional rate limiter overrides (used by tests to verify 429 behavior).
   */
  rateLimit?: RateLimitOptions;
}

export async function createApp(options: CreateAppOptions = {}): Promise<express.Express> {
  const config = getServerConfig();
  const pgConnectionString =
    options.databaseUrl !== undefined ? options.databaseUrl : config.databaseUrl;
  const shouldUsePostgres = Boolean(options.postgresDb) || Boolean(pgConnectionString);

  let sqliteDb: Database.Database | null = null;
  let postgresDb: PostgresDb | null = null;
  let tenantStore: TenantStore;

  if (shouldUsePostgres) {
    postgresDb = options.postgresDb ?? getPostgresDb(pgConnectionString ?? undefined);
    if (!postgresDb) {
      throw new DatabaseUnavailableError(
        "DATABASE_URL is configured, but the PostgreSQL client could not be initialized."
      );
    }

    // Fail fast with an honest 503-mapped error if Postgres is unreachable;
    // never silently fall back to ephemeral /tmp SQLite on serverless.
    await verifyPostgresConnection(postgresDb);
    tenantStore = createTenantStore({ postgresDb });

    if (options.repairOrphanedOrgAdmins ?? true) {
      try {
        const repairResult = await repairOrphanedOrgAdminsWithStore(tenantStore);
        if (repairResult.repairedOrgs.length > 0) {
          console.info(
            `[Auth] Repaired missing org_admin membership for ${repairResult.repairedOrgs.length} organization(s) in Postgres.`
          );
        }
      } catch (repairErr) {
        if (isDatabaseConnectionError(repairErr)) {
          throw new DatabaseUnavailableError(
            "PostgreSQL became unreachable during startup repair check.",
            repairErr
          );
        }
        console.warn("[Auth] Non-fatal error during orphaned org admin repair check:", repairErr);
      }
    }
  } else {
    sqliteDb = initDatabase({
      dbPath: options.dbPath,
      seedDefaults: options.seedDefaults ?? true,
    });
    tenantStore = createTenantStore({ sqliteDb });

    if (options.repairOrphanedOrgAdmins ?? true) {
      try {
        const repairResult = repairOrphanedOrgAdmins(sqliteDb);
        if (repairResult.repairedOrgs.length > 0) {
          console.info(
            `[Auth] Repaired missing org_admin membership for ${repairResult.repairedOrgs.length} organization(s).`
          );
        }
      } catch (repairErr) {
        console.warn("[Auth] Non-fatal error during orphaned org admin repair check:", repairErr);
      }
    }
  }

  const auditService: AuditService = createAuditService({
    sqliteDb,
    postgresDb,
  });
  const operationalStore: OperationalStore = createOperationalStore({
    sqliteDb,
    postgresDb,
  });

  const app = express();
  app.set("trust proxy", 1);

  app.locals.db = sqliteDb;
  app.locals.postgresDb = postgresDb;
  app.locals.tenantStore = tenantStore;
  app.locals.operationalStore = operationalStore;
  app.locals.storageBackend = tenantStore.backend;
  app.locals.auditService = auditService;

  app.use(
    helmet({
      crossOriginEmbedderPolicy: false,
      contentSecurityPolicy: config.isProduction
        ? {
            directives: {
              defaultSrc: ["'self'"],
              scriptSrc: [
                "'self'",
                "https://*.clerk.accounts.dev",
                "https://*.clerk.com",
                "https://challenges.cloudflare.com",
              ],
              styleSrc: ["'self'", "'unsafe-inline'", "https://fonts.googleapis.com"],
              fontSrc: ["'self'", "https://fonts.gstatic.com", "data:"],
              imgSrc: [
                "'self'",
                "data:",
                "blob:",
                "https://img.clerk.com",
                "https://images.clerk.dev",
                "https://*.clerk.com",
              ],
              connectSrc: [
                "'self'",
                "https://*.clerk.accounts.dev",
                "https://*.clerk.com",
                "https://clerk-telemetry.com",
              ],
              frameSrc: [
                "'self'",
                "https://*.clerk.accounts.dev",
                "https://*.clerk.com",
                "https://challenges.cloudflare.com",
              ],
              workerSrc: ["'self'", "blob:"],
            },
          }
        : false,
    })
  );

  app.use(express.json({ limit: "10mb" }));

  const rateLimiters = createRateLimiters(options.rateLimit);
  app.use("/api", rateLimiters.apiRateLimiter);
  app.use(createClerkSessionMiddleware(options.authVerifier));

  const guards = createAuthGuards({
    tenantStore,
    db: sqliteDb,
    authVerifier: options.authVerifier,
    profileResolver: options.profileResolver,
  });

  registerRoutes(app, {
    tenantStore,
    operationalStore,
    db: sqliteDb,
    auditService,
    guards,
    rateLimiters,
  });

  // Return structured 404 JSON for unmatched /api/* endpoints
  app.use("/api", (_req, res) => {
    res.status(404).json({
      error: "API endpoint not found.",
      code: "NOT_FOUND",
    });
  });

  // Handle malformed JSON bodies, DB unavailability, and unexpected API errors cleanly
  app.use((err: unknown, req: Request, res: Response, next: NextFunction) => {
    if (
      err instanceof SyntaxError &&
      "status" in err &&
      (err as { status?: number }).status === 400
    ) {
      return res.status(400).json({
        error: "Malformed JSON request body.",
        code: "VALIDATION_ERROR",
      });
    }
    if (req.path.startsWith("/api")) {
      if (err instanceof DatabaseUnavailableError || isDatabaseConnectionError(err)) {
        console.error("[API] Database unreachable:", err);
        return res.status(503).json({
          error: "Database is temporarily unavailable. Please try again shortly.",
          code: "DATABASE_UNREACHABLE",
        });
      }
      console.error("[API] Unhandled error:", err);
      return res.status(500).json({
        error: "Internal server error.",
        code: "INTERNAL_ERROR",
      });
    }
    return next(err);
  });

  const shouldEnableVite =
    options.enableVite ?? (!config.isProduction && !config.isTest && !config.isVercel);
  const shouldServeStatic =
    options.serveStatic ?? (config.isProduction && !config.isVercel);

  if (shouldEnableVite) {
    try {
      const { createServer: createViteServer } = await import("vite");
      const vite = await createViteServer({
        server: { middlewareMode: true },
        appType: "spa",
        root: config.projectRoot,
        configFile: false,
        plugins: [
          (await import("@vitejs/plugin-react")).default(),
          (await import("@tailwindcss/vite")).default(),
        ],
        resolve: {
          alias: {
            "@": path.resolve(config.projectRoot, "."),
          },
        },
        define: {
          "process.env.VITE_CLERK_PUBLISHABLE_KEY": JSON.stringify(
            process.env.VITE_CLERK_PUBLISHABLE_KEY || ""
          ),
        },
      });
      app.use(vite.middlewares);
      console.log("Vite development server middleware loaded");
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error("Failed to load Vite middleware:", message);
      app.use(express.static(path.join(config.projectRoot, "dist")));
    }
  } else if (shouldServeStatic) {
    app.use(express.static(path.join(config.projectRoot, "dist")));
    app.get("*", (_req, res) => {
      res.sendFile(path.join(config.projectRoot, "dist", "index.html"));
    });
  }

  return app;
}

export async function startServer(port = getServerConfig().port) {
  const app = await createApp();
  return app.listen(port, "0.0.0.0", () => {
    console.log(`Server running on http://localhost:${port}`);
  });
}
