import type Database from "better-sqlite3";
import request from "supertest";
import { afterEach, describe, expect, it } from "vitest";
import { createApp } from "../../server/app.js";
import { createTokenAuthVerifier, seedUserWithAccess } from "../helpers/test-auth.js";

const openDbs: Database.Database[] = [];

async function createTestEnv() {
  const verifier = createTokenAuthVerifier({
    "admin-a": {
      clerkUserId: "clerk-admin-a",
      email: "admin-a@org-a.org",
      emailVerified: true,
      firstName: "Alice",
      lastName: "Admin",
    },
    "hr-a": {
      clerkUserId: "clerk-hr-a",
      email: "hr-a@org-a.org",
      emailVerified: true,
      firstName: "Hannah",
      lastName: "HR",
    },
    "fac-a": {
      clerkUserId: "clerk-fac-a",
      email: "fac-a@org-a.org",
      emailVerified: true,
      firstName: "Frank",
      lastName: "Facilities",
    },
    "admin-b": {
      clerkUserId: "clerk-admin-b",
      email: "admin-b@org-b.org",
      emailVerified: true,
      firstName: "Bob",
      lastName: "OtherOrg",
    },
  });

  const app = await createApp({
    dbPath: ":memory:",
    databaseUrl: null,
    enableVite: false,
    serveStatic: false,
    authVerifier: verifier,
  });
  const db = app.locals.db as Database.Database;
  openDbs.push(db);

  // Org A users
  seedUserWithAccess(db, {
    id: "user-admin-a",
    email: "admin-a@org-a.org",
    firstName: "Alice",
    lastName: "Admin",
    organizationId: "org-a",
    roleId: "admin",
    locationId: "loc-a1",
  });
  seedUserWithAccess(db, {
    id: "user-hr-a",
    email: "hr-a@org-a.org",
    firstName: "Hannah",
    lastName: "HR",
    organizationId: "org-a",
    roleId: "hr",
    locationId: "loc-a1",
  });
  seedUserWithAccess(db, {
    id: "user-fac-a",
    email: "fac-a@org-a.org",
    firstName: "Frank",
    lastName: "Facilities",
    organizationId: "org-a",
    roleId: "facilities",
    locationId: "loc-a1",
  });

  // Give Alice Admin a second role+location to test HR deduplication
  db.prepare(
    "INSERT OR IGNORE INTO Locations (id, organization_id, name, address, type) VALUES (?, ?, ?, ?, ?)"
  ).run("loc-a2", "org-a", "North Annex", "200 Oak St", "Shelter");
  db.prepare(
    "INSERT OR IGNORE INTO User_Access (user_id, role_id, location_id, organization_id) VALUES (?, ?, ?, ?)"
  ).run("user-admin-a", "director", "loc-a2", "org-a");

  // Pending user in Org A (no role assignment yet)
  seedUserWithAccess(db, {
    id: "user-pending-a",
    email: "pending-a@org-a.org",
    firstName: "Pat",
    lastName: "Pending",
    status: "Pending",
    organizationId: "org-a",
  });

  // Org B user (cross-tenant isolation checks)
  seedUserWithAccess(db, {
    id: "user-admin-b",
    email: "admin-b@org-b.org",
    firstName: "Bob",
    lastName: "OtherOrg",
    organizationId: "org-b",
    roleId: "admin",
    locationId: "loc-b1",
  });

  return { app, db };
}

afterEach(() => {
  while (openDbs.length > 0) {
    openDbs.pop()?.close();
  }
});

describe("WS-2B: Multi-bed occupancy, room checkout, and capacity enforcement (DATA-03)", () => {
  it("tracks multi-bed check-ins up to capacity, rejects over-booking with 409 ROOM_AT_CAPACITY, and decrements accurately on checkout without going negative", async () => {
    const { app, db } = await createTestEnv();

    // Create a 3-bed room
    const createRoom = await request(app)
      .post("/api/locations/loc-a1/rooms")
      .set("Authorization", "Bearer fac-a")
      .send({ room_number: "301", capacity: 3 });

    expect(createRoom.status).toBe(200);
    expect(createRoom.body.room).toMatchObject({
      room_number: "301",
      capacity: 3,
      occupied_beds: 0,
      available_beds: 3,
      status: "available",
    });
    const roomId = createRoom.body.id as string;

    // Check in 1 bed -> partially_occupied (1/3)
    const ci1 = await request(app)
      .post(`/api/rooms/${roomId}/check-in`)
      .set("Authorization", "Bearer fac-a")
      .send({ beds: 1 });
    expect(ci1.status).toBe(200);
    expect(ci1.body.room).toMatchObject({
      occupied_beds: 1,
      available_beds: 2,
      status: "partially_occupied",
    });

    // Check in 2 more beds -> full (3/3)
    const ci2 = await request(app)
      .post(`/api/rooms/${roomId}/check-in`)
      .set("Authorization", "Bearer fac-a")
      .send({ beds: 2 });
    expect(ci2.status).toBe(200);
    expect(ci2.body.room).toMatchObject({
      occupied_beds: 3,
      available_beds: 0,
      status: "full",
    });

    // Over-booking 4th bed -> 409 ROOM_AT_CAPACITY
    const overBook = await request(app)
      .post(`/api/rooms/${roomId}/check-in`)
      .set("Authorization", "Bearer fac-a")
      .send({ beds: 1 });
    expect(overBook.status).toBe(409);
    expect(overBook.body.code).toBe("ROOM_AT_CAPACITY");

    // Verify occupancy endpoint reflects 3/3 beds
    const occFull = await request(app)
      .get("/api/occupancy?site_id=loc-a1")
      .set("Authorization", "Bearer fac-a");
    expect(occFull.status).toBe(200);
    expect(occFull.body).toMatchObject({
      total: 3,
      occupied: 3,
      available: 0,
      total_beds: 3,
      occupied_beds: 3,
      available_beds: 0,
      full_rooms: 1,
      partially_occupied_rooms: 0,
      available_rooms: 0,
    });

    // Attempting to check out 4 beds when only 3 are occupied -> 409 INSUFFICIENT_OCCUPANCY
    const overCheckout = await request(app)
      .post(`/api/rooms/${roomId}/check-out`)
      .set("Authorization", "Bearer fac-a")
      .send({ beds: 4 });
    expect(overCheckout.status).toBe(409);
    expect(overCheckout.body.code).toBe("INSUFFICIENT_OCCUPANCY");

    // Check out 2 beds -> partially_occupied (1/3)
    const co1 = await request(app)
      .post(`/api/rooms/${roomId}/check-out`)
      .set("Authorization", "Bearer fac-a")
      .send({ beds: 2 });
    expect(co1.status).toBe(200);
    expect(co1.body.checked_out_count).toBe(2);
    expect(co1.body.room).toMatchObject({
      occupied_beds: 1,
      available_beds: 2,
      status: "partially_occupied",
    });

    // Check out final bed -> available (0/3)
    const co2 = await request(app)
      .post(`/api/rooms/${roomId}/check-out`)
      .set("Authorization", "Bearer fac-a")
      .send({ beds: 1 });
    expect(co2.status).toBe(200);
    expect(co2.body.room).toMatchObject({
      occupied_beds: 0,
      available_beds: 3,
      status: "available",
    });

    // Checkout on already empty room -> 409 ROOM_EMPTY (never negative)
    const emptyCheckout = await request(app)
      .post(`/api/rooms/${roomId}/check-out`)
      .set("Authorization", "Bearer fac-a")
      .send({ beds: 1 });
    expect(emptyCheckout.status).toBe(409);
    expect(emptyCheckout.body.code).toBe("ROOM_EMPTY");

    // Audit log recorded ROOM_CREATED, ROOM_CHECK_IN, ROOM_CHECK_OUT
    const auditActions = db
      .prepare(
        "SELECT action FROM Audit_Logs WHERE organization_id = ? AND resource_id = ? ORDER BY rowid ASC"
      )
      .all("org-a", roomId) as Array<{ action: string }>;
    expect(auditActions.map((a) => a.action)).toEqual([
      "ROOM_CREATED",
      "ROOM_CHECK_IN",
      "ROOM_CHECK_IN",
      "ROOM_CHECK_OUT",
      "ROOM_CHECK_OUT",
    ]);

  });

  it("blocks putting an occupied room into maintenance, blocks check-in during maintenance, and enforces tenant isolation", async () => {
    const { app } = await createTestEnv();

    const roomRes = await request(app)
      .post("/api/locations/loc-a1/rooms")
      .set("Authorization", "Bearer admin-a")
      .send({ room_number: "105", capacity: 2 });
    const roomId = roomRes.body.id as string;

    // Cross-tenant admin-b cannot check into Org A's room
    const crossTenant = await request(app)
      .post(`/api/rooms/${roomId}/check-in`)
      .set("Authorization", "Bearer admin-b")
      .send({ beds: 1 });
    expect(crossTenant.status).toBe(403);
    expect(crossTenant.body.code).toBe("FORBIDDEN_TENANT");

    // Check in 1 bed
    await request(app)
      .post(`/api/rooms/${roomId}/check-in`)
      .set("Authorization", "Bearer admin-a")
      .send({ beds: 1 })
      .expect(200);

    // Cannot put occupied room into maintenance
    const maintBlocked = await request(app)
      .patch(`/api/rooms/${roomId}/status`)
      .set("Authorization", "Bearer admin-a")
      .send({ status: "maintenance" });
    expect(maintBlocked.status).toBe(409);
    expect(maintBlocked.body.code).toBe("ROOM_OCCUPIED");

    // Check out, then set maintenance
    await request(app)
      .post(`/api/rooms/${roomId}/check-out`)
      .set("Authorization", "Bearer admin-a")
      .send({ beds: 1 })
      .expect(200);

    const maintOk = await request(app)
      .patch(`/api/rooms/${roomId}/status`)
      .set("Authorization", "Bearer admin-a")
      .send({ status: "maintenance" });
    expect(maintOk.status).toBe(200);
    expect(maintOk.body.room.status).toBe("maintenance");

    // Cannot check into a maintenance room
    const ciBlocked = await request(app)
      .post(`/api/rooms/${roomId}/check-in`)
      .set("Authorization", "Bearer admin-a")
      .send({ beds: 1 });
    expect(ciBlocked.status).toBe(409);
    expect(ciBlocked.body.code).toBe("ROOM_IN_MAINTENANCE");

    // Maintenance room is excluded from active bed capacity
    const occ = await request(app)
      .get("/api/occupancy?site_id=loc-a1")
      .set("Authorization", "Bearer admin-a");
    expect(occ.status).toBe(200);
    expect(occ.body).toMatchObject({
      total_beds: 0,
      occupied_beds: 0,
      available_beds: 0,
      maintenance_rooms: 1,
    });

  });
});

describe("WS-2B: Maintenance Request round-trip & validation", () => {
  it("validates required description and round-trips description, priority, room_id, room_number, and status", async () => {
    const { app, db } = await createTestEnv();

    const roomRes = await request(app)
      .post("/api/locations/loc-a1/rooms")
      .set("Authorization", "Bearer fac-a")
      .send({ room_number: "204", capacity: 2 });
    const roomId = roomRes.body.id as string;

    // Missing description -> 400 VALIDATION_ERROR
    const invalid = await request(app)
      .post("/api/maintenance")
      .set("Authorization", "Bearer fac-a")
      .send({ location_id: "loc-a1", priority: "High" });
    expect(invalid.status).toBe(400);
    expect(invalid.body.code).toBe("VALIDATION_ERROR");

    // Create maintenance request
    const created = await request(app)
      .post("/api/maintenance")
      .set("Authorization", "Bearer fac-a")
      .send({
        location_id: "loc-a1",
        room_id: roomId,
        description: "Leaking faucet in Room 204 bathroom",
        priority: "High",
      });

    expect(created.status).toBe(201);
    expect(created.body.request).toMatchObject({
      location_id: "loc-a1",
      room_id: roomId,
      room_number: "204",
      description: "Leaking faucet in Room 204 bathroom",
      issue_description: "Leaking faucet in Room 204 bathroom",
      priority: "High",
      status: "Open",
    });
    const maintId = created.body.id as string;

    // GET list returns canonical + alias fields
    const listRes = await request(app)
      .get("/api/maintenance?location_id=loc-a1")
      .set("Authorization", "Bearer fac-a");
    expect(listRes.status).toBe(200);
    expect(listRes.body).toHaveLength(1);
    expect(listRes.body[0]).toMatchObject({
      id: maintId,
      description: "Leaking faucet in Room 204 bathroom",
      issue_description: "Leaking faucet in Room 204 bathroom",
      room_id: roomId,
      room_number: "204",
      priority: "High",
      status: "Open",
    });

    // PATCH updates status cleanly and audits
    const patchRes = await request(app)
      .patch(`/api/maintenance/${maintId}`)
      .set("Authorization", "Bearer fac-a")
      .send({ status: "Completed" });
    expect(patchRes.status).toBe(200);
    expect(patchRes.body.request.status).toBe("Completed");

    const auditRows = db
      .prepare(
        "SELECT action FROM Audit_Logs WHERE organization_id = ? AND resource_id = ? ORDER BY rowid ASC"
      )
      .all("org-a", maintId) as Array<{ action: string }>;
    expect(auditRows.map((r) => r.action)).toEqual([
      "MAINTENANCE_REQUEST_CREATED",
      "MAINTENANCE_REQUEST_UPDATED",
    ]);

  });
});

describe("WS-2B: HR staff contract, ActionButton & HR propose -> confirm flows (API-01, API-02, DEC-08)", () => {
  it("returns tenant-scoped deduplicated staff with role_name, assignments, and stats on GET /api/hr/staff", async () => {
    const { app } = await createTestEnv();

    const res = await request(app)
      .get("/api/hr/staff")
      .set("Authorization", "Bearer hr-a");

    expect(res.status).toBe(200);
    expect(res.body.organization_id).toBe("org-a");
    expect(res.body.stats).toMatchObject({
      activeStaff: 3,
      pendingUsers: 1,
      disabledUsers: 0,
      totalUsers: 4,
    });

    // Org B user must NOT appear
    const ids = res.body.users.map((u: { id: string }) => u.id);
    expect(ids).not.toContain("user-admin-b");
    expect(new Set(ids).size).toBe(ids.length);

    // Alice Admin has 2 assignments deduplicated into 1 user record
    const alice = res.body.users.find((u: { id: string }) => u.id === "user-admin-a");
    expect(alice).toBeDefined();
    expect(alice.role_name).toBeTruthy();
    expect(alice.assignments).toHaveLength(2);

  });

  it("enforces propose-only 503 fallback with zero DB writes on ActionButton, then commits reviewed draft with audit log", async () => {
    const prevKey = process.env.GEMINI_API_KEY;
    delete process.env.GEMINI_API_KEY;

    const { app, db } = await createTestEnv();

    try {
      // Propose returns 503 with manual fallback hint and writes NOTHING
      const proposeRes = await request(app)
        .post("/api/action/propose")
        .set("Authorization", "Bearer admin-a")
        .send({ site_id: "loc-a1", text: "Heater broken in hallway" });

      expect(proposeRes.status).toBe(503);
      expect(proposeRes.body.code).toBe("AI_UNAVAILABLE");
      expect(proposeRes.body.manualFallbackAllowed).toBe(true);

      const logsBefore = db
        .prepare("SELECT COUNT(*) as c FROM Logs WHERE organization_id = ?")
        .get("org-a") as { c: number };
      expect(logsBefore.c).toBe(0);

      // Commit human-reviewed/manual draft
      const commitRes = await request(app)
        .post("/api/action/commit")
        .set("Authorization", "Bearer admin-a")
        .send({
          site_id: "loc-a1",
          raw_content: "Heater broken in hallway",
          summary: "Hallway heater malfunction reported; facilities notified.",
          tags: ["Maintenance", "HVAC"],
          source: "manual",
          tasks: [
            {
              description: "Inspect and repair hallway heater",
              assigned_to_role: "Facilities",
              priority: "High",
              category: "Maintenance",
            },
          ],
        });

      expect(commitRes.status).toBe(201);
      expect(commitRes.body.success).toBe(true);
      expect(commitRes.body.log.ai_summary).toBe(
        "Hallway heater malfunction reported; facilities notified."
      );
      expect(commitRes.body.tasks).toHaveLength(1);
      expect(commitRes.body.tasks[0]).toMatchObject({
        description: "Inspect and repair hallway heater",
        assigned_to_role: "Facilities",
        priority: "High",
        site_id: "loc-a1",
      });

      const auditEntry = db
        .prepare(
          "SELECT action, resource_id FROM Audit_Logs WHERE organization_id = ? AND action = 'ACTION_LOG_COMMITTED'"
        )
        .get("org-a") as { action: string; resource_id: string } | undefined;
      expect(auditEntry).toBeDefined();
      expect(auditEntry?.resource_id).toBe(commitRes.body.log.id);
    } finally {
      if (prevKey !== undefined) process.env.GEMINI_API_KEY = prevKey;
    }
  });

  it("enforces propose-only 503 fallback on HR proposals and commits HR onboarding checklist with tenant check & audit log", async () => {
    const prevKey = process.env.GEMINI_API_KEY;
    delete process.env.GEMINI_API_KEY;

    const { app, db } = await createTestEnv();

    try {
      const proposeRes = await request(app)
        .post("/api/hr/proposals")
        .set("Authorization", "Bearer hr-a")
        .send({
          prompt: "Onboard new night coordinator",
          staff_user_id: "user-pending-a",
          site_id: "loc-a1",
        });

      expect(proposeRes.status).toBe(503);
      expect(proposeRes.body.code).toBe("AI_UNAVAILABLE");
      expect(proposeRes.body.manualFallbackAllowed).toBe(true);

      // Cross-tenant staff_user_id must be rejected
      const crossTenantCommit = await request(app)
        .post("/api/hr/proposals/commit")
        .set("Authorization", "Bearer hr-a")
        .send({
          raw_content: "Onboard Bob",
          summary: "Onboard cross-tenant user",
          site_id: "loc-a1",
          staff_user_id: "user-admin-b",
          source: "manual",
          tasks: [],
        });
      expect(crossTenantCommit.status).toBe(403);
      expect(crossTenantCommit.body.code).toBe("FORBIDDEN_TENANT");

      // Valid commit persists log + HR tasks with site_id + audit log
      const commitRes = await request(app)
        .post("/api/hr/proposals/commit")
        .set("Authorization", "Bearer hr-a")
        .send({
          raw_content: "Onboard new night coordinator",
          summary: "Onboarding checklist for Pat Pending",
          site_id: "loc-a1",
          staff_user_id: "user-pending-a",
          source: "manual",
          tasks: [
            {
              description: "Verify CPR certification",
              assigned_to_role: "HR",
              priority: "High",
              category: "HR",
            },
            {
              description: "Issue facility access badge",
              assigned_to_role: "Facilities",
              priority: "Medium",
              category: "HR",
            },
          ],
        });

      expect(commitRes.status).toBe(201);
      expect(commitRes.body.task_count).toBe(2);
      expect(commitRes.body.tasks[0].site_id).toBe("loc-a1");
      expect(commitRes.body.tasks[0].assigned_to).toBe("user-pending-a");

      const auditEntry = db
        .prepare(
          "SELECT action, resource_id FROM Audit_Logs WHERE organization_id = ? AND action = 'HR_PROPOSAL_COMMITTED'"
        )
        .get("org-a") as { action: string; resource_id: string } | undefined;
      expect(auditEntry).toBeDefined();
      expect(auditEntry?.resource_id).toBe(commitRes.body.log.id);
    } finally {
      if (prevKey !== undefined) process.env.GEMINI_API_KEY = prevKey;
    }
  });
});
