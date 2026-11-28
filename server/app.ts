import express from "express";
import path from "path";
import { getServerConfig } from "./config/env.js";
import { getPostgresDb, type PostgresDb } from "./db/postgres.js";
import { initDatabase } from "./db/sqlite.js";
import { registerRoutes } from "./routes/index.js";
import { createAuditService, type AuditService } from "./services/audit.js";

export interface CreateAppOptions {
  dbPath?: string;
  databaseUrl?: string | null;
  enableVite?: boolean;
  serveStatic?: boolean;
  seedDefaults?: boolean;
}

export async function createApp(options: CreateAppOptions = {}): Promise<express.Express> {
  const config = getServerConfig();
  const sqliteDb = initDatabase({
    dbPath: options.dbPath,
    seedDefaults: options.seedDefaults ?? true,
  });

  const pgConnectionString =
    options.databaseUrl !== undefined ? options.databaseUrl : config.databaseUrl;
  const postgresDb: PostgresDb | null = pgConnectionString
    ? getPostgresDb(pgConnectionString)
    : null;

  const auditService: AuditService = createAuditService({
    sqliteDb,
    postgresDb,
  });

  const app = express();
  app.locals.db = sqliteDb;
  app.locals.postgresDb = postgresDb;
  app.locals.auditService = auditService;

  app.use(express.json({ limit: "10mb" }));

  registerRoutes(app, { db: sqliteDb, auditService });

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
