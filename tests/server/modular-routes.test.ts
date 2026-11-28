import os from "os";
import path from "path";
import type Database from "better-sqlite3";
import request from "supertest";
import { afterEach, describe, expect, it } from "vitest";
import handler, { createApp, resetServerlessApp } from "../../server";
import { resolveSqliteDbPath } from "../../server/config/env";
import { isValidUuid } from "../../server/db/postgres";

describe("Modular Express app and repaired admin/audit routes", () => {
  const openDbs: Database.Database[] = [];

  afterEach(() => {
    resetServerlessApp();
    while (openDbs.length > 0) {
      openDbs.pop()?.close();
    }
  });

  async function createTestApp() {
    const app = await createApp({
      dbPath: ":memory:",
      databaseUrl: null,
      enableVite: false,
      serveStatic: false,
    });
    openDbs.push(app.locals.db as Database.Database);
    return app;
  }

  it("enables SQLite foreign keys and seeds neutral defaults without MWVCAA/ARCHES branding", async () => {
    const app = await createTestApp();
    const db = app.locals.db as Database.Database;

    const fkEnabled = db.pragma("foreign_keys", { simple: true });
    expect(fkEnabled).toBe(1);

    const locationsRes = await request(app).get("/api/admin/locations");
    expect(locationsRes.status).toBe(200);
    expect(locationsRes.body.length).toBeGreaterThan(0);

    const serialized = JSON.stringify(locationsRes.body);
    expect(serialized).not.toMatch(/ARCHES|MWVCAA/i);
  });

  it("creates users and locations with UUIDs and records append-only audit logs without crashing (DATA-02)", async () => {
    const app = await createTestApp();

    const locRes = await request(app)
      .post("/api/admin/locations")
      .set("User-Agent", "WS1A-Integration-Test")
      .set("X-Forwarded-For", "198.51.100.42")
      .send({ name: "Eastside Annex", address: "500 Oak St", type: "Shelter" });

    expect(locRes.status).toBe(200);
    expect(locRes.body.success).toBe(true);
    expect(isValidUuid(locRes.body.id)).toBe(true);

    const userRes = await request(app)
      .post("/api/admin/users")
      .set("User-Agent", "WS1A-Integration-Test")
      .send({
        email: "ops@example.org",
        firstName: "Jordan",
        lastName: "Rivera",
        role_id: "facilities",
        location_id: locRes.body.id,
      });

    expect(userRes.status).toBe(200);
    expect(userRes.body.success).toBe(true);
    expect(isValidUuid(userRes.body.id)).toBe(true);

    const auditRes = await request(app).get("/api/admin/audit-logs");
    expect(auditRes.status).toBe(200);
    expect(Array.isArray(auditRes.body.logs)).toBe(true);
    expect(auditRes.body.logs).toHaveLength(2);

    const actions = auditRes.body.logs.map((l: { action: string }) => l.action);
    expect(actions).toContain("LOCATION_CREATED");
    expect(actions).toContain("USER_CREATED_BY_ADMIN");

    const locAudit = auditRes.body.logs.find(
      (l: { action: string }) => l.action === "LOCATION_CREATED"
    );
    expect(locAudit.resourceType).toBe("facility");
    expect(locAudit.resourceId).toBe(locRes.body.id);
    expect(locAudit.ipAddress).toBe("198.51.100.42");
    expect(locAudit.userAgent).toBe("WS1A-Integration-Test");
    expect(locAudit.metadata).toMatchObject({ name: "Eastside Annex", type: "Shelter" });
  });

  it("rolls back user creation atomically if User_Access FK fails (no partial write)", async () => {
    const app = await createTestApp();

    const badUserRes = await request(app).post("/api/admin/users").send({
      email: "broken@example.org",
      firstName: "Bad",
      lastName: "Role",
      role_id: "nonexistent_role",
      location_id: "loc1",
    });

    expect(badUserRes.status).toBe(500);

    const usersRes = await request(app).get("/api/admin/users");
    expect(usersRes.status).toBe(200);
    expect(
      usersRes.body.find((u: { email: string }) => u.email === "broken@example.org")
    ).toBeUndefined();
  });

  it("preserves existing operational endpoints across inventory, clients, rooms, occupancy, and SOS", async () => {
    const app = await createTestApp();

    const itemRes = await request(app).post("/api/inventory").send({
      location_id: "loc1",
      category: "Facility",
      item_name: "Blankets",
      quantity: 20,
      unit: "each",
      updated_by: "staff_1",
    });
    expect(itemRes.status).toBe(200);
    expect(isValidUuid(itemRes.body.id)).toBe(true);

    const txRes = await request(app)
      .post("/api/inventory/transaction")
      .send({
        staff_id: "staff_1",
        type: "OUT",
        items: [{ id: itemRes.body.id, quantity_change: 5 }],
      });
    expect(txRes.status).toBe(200);

    const invListRes = await request(app).get("/api/inventory?location_id=loc1");
    expect(invListRes.status).toBe(200);
    expect(invListRes.body[0].quantity).toBe(15);

    const roomRes = await request(app)
      .post("/api/locations/loc1/rooms")
      .send({ room_number: "101", capacity: 2 });
    expect(roomRes.status).toBe(200);

    const clientRes = await request(app)
      .post("/api/clients")
      .send({ firstName: "Alex", lastName: "Taylor" });
    expect(clientRes.status).toBe(200);

    const assignRes = await request(app)
      .post(`/api/clients/${clientRes.body.id}/assign`)
      .send({ location_id: "loc1", room_id: roomRes.body.id });
    expect(assignRes.status).toBe(200);

    const occRes = await request(app).get("/api/occupancy?site_id=loc1");
    expect(occRes.status).toBe(200);
    expect(occRes.body).toMatchObject({ total: 1, occupied: 1, available: 0, site_id: "loc1" });

    const sosRes = await request(app)
      .post("/api/sos")
      .send({ site_id: "loc1", severity: "HIGH", location_description: "Front Desk" });
    expect(sosRes.status).toBe(200);
    expect(isValidUuid(sosRes.body.id)).toBe(true);

    const incRes = await request(app).get("/api/incidents?site_id=loc1");
    expect(incRes.status).toBe(200);
    expect(incRes.body.incidents).toHaveLength(1);
  });

  it("uses tmpdir for SQLite fallback under VERCEL=1 and exposes lazy default handler", async () => {
    const prevVercel = process.env.VERCEL;
    const prevDbPath = process.env.ACTIONOS_DB_PATH;
    process.env.VERCEL = "1";
    delete process.env.ACTIONOS_DB_PATH;

    try {
      expect(resolveSqliteDbPath()).toBe(path.join(os.tmpdir(), "actionos.db"));

      process.env.ACTIONOS_DB_PATH = ":memory:";
      const res = await request(handler).get("/api/health");
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ status: "ok" });
    } finally {
      if (prevVercel === undefined) delete process.env.VERCEL;
      else process.env.VERCEL = prevVercel;
      if (prevDbPath === undefined) delete process.env.ACTIONOS_DB_PATH;
      else process.env.ACTIONOS_DB_PATH = prevDbPath;
    }
  });
});
