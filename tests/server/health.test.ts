import fs from "fs";
import os from "os";
import path from "path";
import type Database from "better-sqlite3";
import request from "supertest";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createApp, getAiClient } from "../../server";

describe("Express server boot and health check", () => {
  const originalGeminiKey = process.env.GEMINI_API_KEY;
  const openDatabases: Database.Database[] = [];

  beforeEach(() => {
    delete process.env.GEMINI_API_KEY;
  });

  afterEach(() => {
    while (openDatabases.length > 0) {
      openDatabases.pop()?.close();
    }
    if (originalGeminiKey === undefined) {
      delete process.env.GEMINI_API_KEY;
    } else {
      process.env.GEMINI_API_KEY = originalGeminiKey;
    }
  });

  it("boots without GEMINI_API_KEY and serves GET /api/health with 200 { status: 'ok' }", async () => {
    expect(getAiClient()).toBeNull();

    const app = await createApp({ dbPath: ":memory:", enableVite: false, serveStatic: false });
    openDatabases.push(app.locals.db as Database.Database);

    const res = await request(app).get("/api/health");

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ status: "ok" });
  });

  it("returns 503 cleanly on AI routes when GEMINI_API_KEY is unset", async () => {
    const app = await createApp({ dbPath: ":memory:", enableVite: false, serveStatic: false });
    openDatabases.push(app.locals.db as Database.Database);

    const res = await request(app)
      .post("/api/action")
      .send({ text: "Check hallway light", user_id: "u1", site_id: "loc1" });

    expect(res.status).toBe(503);
    expect(res.body.error).toMatch(/GEMINI_API_KEY/i);
  });

  it("initializes a clean SQLite database automatically on a fresh path", async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "actionos-db-"));
    const tempDbPath = path.join(tempDir, "actionos.db");

    try {
      expect(fs.existsSync(tempDbPath)).toBe(false);

      const app = await createApp({ dbPath: tempDbPath, enableVite: false, serveStatic: false });
      const db = app.locals.db as Database.Database;
      openDatabases.push(db);

      expect(fs.existsSync(tempDbPath)).toBe(true);

      const locationsRes = await request(app).get("/api/admin/locations");
      expect(locationsRes.status).toBe(200);
      expect(Array.isArray(locationsRes.body)).toBe(true);
      expect(locationsRes.body.length).toBeGreaterThan(0);
    } finally {
      while (openDatabases.length > 0) {
        openDatabases.pop()?.close();
      }
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });
});
