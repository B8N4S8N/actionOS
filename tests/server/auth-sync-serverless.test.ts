import fs from "fs";
import http from "http";
import os from "os";
import path from "path";
import type Database from "better-sqlite3";
import request from "supertest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import handler, {
  createApp,
  getServerlessApp,
  initDatabase,
  resetServerlessApp,
  resolveDatabasePath,
} from "../../server";
import { createTokenAuthVerifier } from "../helpers/test-auth";

describe("Serverless initialization and verified /api/auth/sync", () => {
  const originalVercel = process.env.VERCEL;
  const originalVercelEnv = process.env.VERCEL_ENV;
  const originalDbPath = process.env.ACTIONOS_DB_PATH;
  const originalBootstrapAdmins = process.env.BOOTSTRAP_ADMIN_EMAILS;
  const openDatabases: Database.Database[] = [];
  const tempDirs: string[] = [];

  beforeEach(() => {
    delete process.env.VERCEL;
    delete process.env.VERCEL_ENV;
    delete process.env.ACTIONOS_DB_PATH;
    delete process.env.BOOTSTRAP_ADMIN_EMAILS;
    resetServerlessApp();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    resetServerlessApp();
    while (openDatabases.length > 0) {
      openDatabases.pop()?.close();
    }
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }
    if (originalVercel === undefined) delete process.env.VERCEL;
    else process.env.VERCEL = originalVercel;

    if (originalVercelEnv === undefined) delete process.env.VERCEL_ENV;
    else process.env.VERCEL_ENV = originalVercelEnv;

    if (originalDbPath === undefined) delete process.env.ACTIONOS_DB_PATH;
    else process.env.ACTIONOS_DB_PATH = originalDbPath;

    if (originalBootstrapAdmins === undefined) delete process.env.BOOTSTRAP_ADMIN_EMAILS;
    else process.env.BOOTSTRAP_ADMIN_EMAILS = originalBootstrapAdmins;
  });

  it("defaults SQLite path to os.tmpdir() when running on Vercel", () => {
    process.env.VERCEL = "1";
    expect(resolveDatabasePath()).toBe(path.join(os.tmpdir(), "actionos.db"));
  });

  it("falls back to os.tmpdir() when the working directory is read-only", () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "actionos-ro-fallback-"));
    tempDirs.push(tempDir);
    vi.spyOn(os, "tmpdir").mockReturnValue(tempDir);

    const realAccessSync = fs.accessSync.bind(fs);
    vi.spyOn(fs, "accessSync").mockImplementation((target, mode) => {
      if (path.resolve(String(target)) === path.resolve(process.cwd())) {
        throw Object.assign(new Error("EROFS: read-only file system"), {
          code: "EROFS",
        });
      }
      return realAccessSync(target, mode);
    });

    const expectedDbPath = path.join(tempDir, "actionos.db");
    const resolved = resolveDatabasePath();
    expect(resolved).toBe(expectedDbPath);

    const db = initDatabase();
    openDatabases.push(db);
    expect(fs.existsSync(expectedDbPath)).toBe(true);
    const row = db.prepare("SELECT COUNT(*) as count FROM Locations").get() as {
      count: number;
    };
    expect(row.count).toBeGreaterThan(0);
  });

  it("serves /api/health publicly and enforces verified auth on /api/auth/sync through serverless handler", async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "actionos-serverless-"));
    tempDirs.push(tempDir);
    process.env.VERCEL = "1";
    process.env.ACTIONOS_DB_PATH = path.join(tempDir, "actionos.db");
    process.env.BOOTSTRAP_ADMIN_EMAILS = "rykwonfeezy@gmail.com";

    // Prime serverless app with a clean test verifier (simulating verified Clerk JWTs)
    await getServerlessApp({
      authVerifier: createTokenAuthVerifier({
        "ryan-tok": {
          clerkUserId: "user_clerk_ryan",
          email: "rykwonfeezy@gmail.com",
          emailVerified: true,
          firstName: "Ryan",
          lastName: "Fortin",
        },
        "ryan-upper-tok": {
          clerkUserId: "user_clerk_ryan",
          email: "Rykwonfeezy@Gmail.com",
          emailVerified: true,
          firstName: "Ryan",
          lastName: "Fortin",
        },
      }),
    });

    const server = http.createServer((req, res) => {
      void handler(req, res);
    });

    const healthRes = await request(server).get("/api/health");
    expect(healthRes.status).toBe(200);
    expect(healthRes.body).toEqual({ status: "ok" });

    // Unauthenticated sync must fail with 401
    const unauthSyncRes = await request(server)
      .post("/api/auth/sync")
      .send({ id: "user_clerk_ryan", email: "rykwonfeezy@gmail.com" });
    expect(unauthSyncRes.status).toBe(401);
    expect(unauthSyncRes.body.code).toBe("UNAUTHENTICATED");

    // Verified sync bootstraps admin cleanly without trusting body fields
    const syncRes = await request(server)
      .post("/api/auth/sync")
      .set("Authorization", "Bearer ryan-tok")
      .send({});

    expect(syncRes.status).toBe(200);
    expect(syncRes.body.email).toBe("rykwonfeezy@gmail.com");
    expect(syncRes.body.needsOnboarding).toBe(false);
    expect(syncRes.body.organization_id).toBeTruthy();
    expect(syncRes.body.roles).toContain("admin");
    expect(syncRes.body.capabilities).toContain("users:write");
    expect(syncRes.body.access).toEqual(
      expect.arrayContaining([expect.objectContaining({ role_id: "admin" })])
    );

    // Re-syncing with different email casing succeeds idempotently without a 500
    const resyncRes = await request(server)
      .post("/api/auth/sync")
      .set("Authorization", "Bearer ryan-upper-tok")
      .send({});

    expect(resyncRes.status).toBe(200);
    expect(resyncRes.body.access).toEqual(
      expect.arrayContaining([expect.objectContaining({ role_id: "admin" })])
    );
  });

  it("returns structured 403 ACCESS_NOT_PROVISIONED with needsOnboarding: true for unprovisioned verified emails", async () => {
    const app = await createApp({
      dbPath: ":memory:",
      enableVite: false,
      serveStatic: false,
      authVerifier: createTokenAuthVerifier({
        "visitor-tok": {
          clerkUserId: "user_unknown_1",
          email: "new.visitor@example.org",
          emailVerified: true,
          firstName: "New",
          lastName: "Visitor",
        },
      }),
    });
    openDatabases.push(app.locals.db as Database.Database);

    const res = await request(app)
      .post("/api/auth/sync")
      .set("Authorization", "Bearer visitor-tok")
      .send({});

    expect(res.status).toBe(403);
    expect(res.body.code).toBe("ACCESS_NOT_PROVISIONED");
    expect(res.body.needsOnboarding).toBe(true);
    expect(res.body.error).toMatch(/not authorized|administrator/i);
  });

  it("returns 400 MISSING_USER_DATA when verified identity has no email", async () => {
    const app = await createApp({
      dbPath: ":memory:",
      enableVite: false,
      serveStatic: false,
      authVerifier: createTokenAuthVerifier({
        "no-email-tok": {
          clerkUserId: "user_no_email",
          email: null,
          emailVerified: false,
          firstName: null,
          lastName: null,
        },
      }),
    });
    openDatabases.push(app.locals.db as Database.Database);

    const res = await request(app)
      .post("/api/auth/sync")
      .set("Authorization", "Bearer no-email-tok")
      .send({});
    expect(res.status).toBe(400);
    expect(res.body.code).toBe("MISSING_USER_DATA");
  });

  it("replaces placeholder user ID cleanly on first verified sync while preserving access", async () => {
    const app = await createApp({
      dbPath: ":memory:",
      enableVite: false,
      serveStatic: false,
      authVerifier: createTokenAuthVerifier({
        "placeholder-tok": {
          clerkUserId: "user_clerk_placeholder_replaced",
          email: "admin.placeholder@example.org",
          emailVerified: true,
          firstName: "Admin",
          lastName: "User",
        },
      }),
    });
    const db = app.locals.db as Database.Database;
    openDatabases.push(db);

    db.prepare(
      "INSERT INTO Users (id, email, firstName, lastName, status) VALUES (?, ?, ?, ?, ?)"
    ).run("super_admin_placeholder", "admin.placeholder@example.org", "Admin", "User", "Active");
    db.prepare(
      "INSERT INTO User_Access (user_id, role_id, location_id) VALUES (?, ?, ?)"
    ).run("super_admin_placeholder", "admin", "loc1");

    const res = await request(app)
      .post("/api/auth/sync")
      .set("Authorization", "Bearer placeholder-tok")
      .send({});

    expect(res.status).toBe(200);
    expect(res.body.id).toBe("user_clerk_placeholder_replaced");
    expect(res.body.access).toEqual(
      expect.arrayContaining([expect.objectContaining({ role_id: "admin" })])
    );
  });

  it("denies disabled accounts with structured 403 ACCOUNT_DISABLED", async () => {
    const app = await createApp({
      dbPath: ":memory:",
      enableVite: false,
      serveStatic: false,
      authVerifier: createTokenAuthVerifier({
        "disabled-tok": {
          clerkUserId: "user_disabled_1",
          email: "disabled@example.org",
          emailVerified: true,
          firstName: "Disabled",
          lastName: "Staff",
        },
      }),
    });
    const db = app.locals.db as Database.Database;
    openDatabases.push(db);

    db.prepare(
      "INSERT INTO Users (id, email, firstName, lastName, status) VALUES (?, ?, ?, ?, ?)"
    ).run("user_disabled_1", "disabled@example.org", "Disabled", "Staff", "Disabled");

    const res = await request(app)
      .post("/api/auth/sync")
      .set("Authorization", "Bearer disabled-tok")
      .send({});

    expect(res.status).toBe(403);
    expect(res.body.code).toBe("ACCOUNT_DISABLED");
  });
});
