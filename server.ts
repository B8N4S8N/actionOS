import type Database from "better-sqlite3";
import type express from "express";
import type { IncomingMessage, ServerResponse } from "http";
import path from "path";
import { fileURLToPath } from "url";
import { createApp, startServer, type CreateAppOptions } from "./server/app.js";
import {
  isServerlessEnvironment,
  resolveDatabasePath,
} from "./server/config/env.js";
import {
  DatabaseUnavailableError,
  getPostgresDb,
  isDatabaseConnectionError,
  withTenantContext,
} from "./server/db/postgres.js";
import { initDatabase } from "./server/db/sqlite.js";
import { getAiClient } from "./server/services/ai.js";
import { createAuditService, logAuditEvent } from "./server/services/audit.js";

const __filename = fileURLToPath(import.meta.url);

export {
  createApp,
  startServer,
  getAiClient,
  initDatabase,
  getPostgresDb,
  withTenantContext,
  createAuditService,
  logAuditEvent,
  isServerlessEnvironment,
  resolveDatabasePath,
};
export type { CreateAppOptions };

let serverlessAppPromise: Promise<express.Express> | null = null;
let serverlessDb: Database.Database | null = null;

export function getServerlessApp(options: CreateAppOptions = {}): Promise<express.Express> {
  if (!serverlessAppPromise) {
    serverlessAppPromise = createApp({
      enableVite: false,
      serveStatic: false,
      ...options,
    })
      .then((app) => {
        serverlessDb = (app.locals.db as Database.Database | undefined) ?? null;
        return app;
      })
      .catch((error) => {
        serverlessAppPromise = null;
        serverlessDb = null;
        throw error;
      });
  }
  return serverlessAppPromise;
}

export function resetServerlessApp(): void {
  if (serverlessDb) {
    try {
      serverlessDb.close();
    } catch {
      // Ignore close errors during reset
    }
  }
  serverlessDb = null;
  serverlessAppPromise = null;
}

/**
 * Lazy serverless handler exported as default for `@vercel/node` compatibility
 * (`vercel.json` routes `/api/(.*)` to `server.ts`).
 */
export default async function handler(
  req: IncomingMessage,
  res: ServerResponse
): Promise<void> {
  let app: express.Express;
  try {
    app = await getServerlessApp();
  } catch (error) {
    console.error("[Serverless] Failed to initialize Express app:", error);
    if (!res.headersSent) {
      const isDbUnavailable =
        error instanceof DatabaseUnavailableError || isDatabaseConnectionError(error);
      res.statusCode = isDbUnavailable ? 503 : 500;
      res.setHeader("Content-Type", "application/json");
      res.end(
        JSON.stringify(
          isDbUnavailable
            ? {
                error:
                  error instanceof DatabaseUnavailableError
                    ? error.message
                    : "Database is unreachable. Please verify DATABASE_URL and database connectivity.",
                code: "DATABASE_UNREACHABLE",
              }
            : {
                error: "Server initialization failed. Please try again later.",
                code: "SERVER_INIT_ERROR",
              }
        )
      );
    }
    return;
  }

  await new Promise<void>((resolve, reject) => {
    const cleanup = () => {
      res.off("finish", onDone);
      res.off("close", onDone);
      res.off("error", onError);
    };
    const onDone = () => {
      cleanup();
      resolve();
    };
    const onError = (err: Error) => {
      cleanup();
      reject(err);
    };

    res.once("finish", onDone);
    res.once("close", onDone);
    res.once("error", onError);

    app(req as express.Request, res as express.Response);

    if (res.writableEnded) {
      onDone();
    }
  });
}

const isDirectRun = (() => {
  if (isServerlessEnvironment()) return false;
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return path.resolve(entry) === path.resolve(__filename);
  } catch {
    return false;
  }
})();

if (isDirectRun && process.env.NODE_ENV !== "test") {
  void startServer();
}
