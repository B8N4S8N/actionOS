import dotenv from "dotenv";
import fs from "fs";
import os from "os";
import path from "path";
import { fileURLToPath } from "url";

dotenv.config();

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

/**
 * Resolves the repository root regardless of whether code runs directly from
 * `server/config/env.ts` (tsx/vitest) or compiled under `dist-server/server/config/env.js`.
 */
export function resolveProjectRoot(): string {
  const serverDir = path.resolve(__dirname, "..");
  const parentDir = path.resolve(serverDir, "..");
  if (path.basename(parentDir) === "dist-server") {
    return path.resolve(parentDir, "..");
  }
  return parentDir;
}

export function isServerlessEnvironment(): boolean {
  return Boolean(
    process.env.VERCEL ||
      process.env.VERCEL_ENV ||
      process.env.AWS_LAMBDA_FUNCTION_NAME
  );
}

export const isVercelRuntime = isServerlessEnvironment;

/**
 * Resolves the SQLite fallback path. Under serverless runtimes (or when the
 * working directory is read-only), defaults to `<tmpdir>/actionos.db`.
 */
export function resolveDatabasePath(explicitPath?: string): string {
  if (explicitPath && explicitPath.trim().length > 0) {
    return explicitPath.trim();
  }
  const envPath = process.env.ACTIONOS_DB_PATH?.trim();
  if (envPath) {
    return envPath;
  }
  if (isServerlessEnvironment()) {
    return path.join(os.tmpdir(), "actionos.db");
  }
  try {
    fs.accessSync(process.cwd(), fs.constants.W_OK);
    return "actionos.db";
  } catch {
    console.warn("[DB] Working directory is not writable; using temporary directory for SQLite.");
    return path.join(os.tmpdir(), "actionos.db");
  }
}

export const resolveSqliteDbPath = resolveDatabasePath;

export interface ServerConfig {
  nodeEnv: string;
  isProduction: boolean;
  isTest: boolean;
  isVercel: boolean;
  port: number;
  databaseUrl: string | null;
  sqliteDbPath: string;
  geminiApiKey: string | null;
  clerkSecretKey: string | null;
  clerkPublishableKey: string | null;
  isClerkConfigured: boolean;
  bootstrapAdminEmails: string[];
  projectRoot: string;
}

export function getServerConfig(): ServerConfig {
  const nodeEnv = process.env.NODE_ENV || "development";
  const databaseUrl = process.env.DATABASE_URL?.trim() || null;
  const geminiApiKey = process.env.GEMINI_API_KEY?.trim() || null;
  const clerkSecretKey = process.env.CLERK_SECRET_KEY?.trim() || null;
  const clerkPublishableKey =
    process.env.CLERK_PUBLISHABLE_KEY?.trim() ||
    process.env.VITE_CLERK_PUBLISHABLE_KEY?.trim() ||
    null;
  const rawBootstrapEmails = process.env.BOOTSTRAP_ADMIN_EMAILS?.trim() || "";
  const bootstrapAdminEmails = rawBootstrapEmails
    ? rawBootstrapEmails
        .split(",")
        .map((email) => email.trim().toLowerCase())
        .filter(Boolean)
    : [];

  const sqliteDbPath = databaseUrl
    ? process.env.ACTIONOS_DB_PATH?.trim() || path.join(os.tmpdir(), "actionos.db")
    : resolveDatabasePath();

  return {
    nodeEnv,
    isProduction: nodeEnv === "production",
    isTest: nodeEnv === "test",
    isVercel: isServerlessEnvironment(),
    port: Number(process.env.PORT) || 3000,
    databaseUrl,
    sqliteDbPath,
    geminiApiKey,
    clerkSecretKey,
    clerkPublishableKey,
    isClerkConfigured: Boolean(clerkSecretKey && clerkPublishableKey),
    bootstrapAdminEmails,
    projectRoot: resolveProjectRoot(),
  };
}
