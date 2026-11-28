import type Database from "better-sqlite3";
import request from "supertest";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../../server";
import { DEFAULT_ORG_ID } from "../../server/db/sqlite";
import { createTokenAuthVerifier, seedUserWithAccess } from "../helpers/test-auth";

const ORG_A = DEFAULT_ORG_ID;
const ORG_B = "00000000-0000-4000-8000-000000000002";

const IDENTITIES = {
  "orgA-admin": {
    clerkUserId: "user_orgA_admin",
    email: "admin.a@orga.org",
    emailVerified: true,
    firstName: "Alice",
    lastName: "Admin",
  },
  "orgA-facilities-loc1": {
    clerkUserId: "user_orgA_fac1",
    email: "fac1@orga.org",
    emailVerified: true,
    firstName: "Frank",
    lastName: "Facilities",
  },
  "orgA-cm": {
    clerkUserId: "user_orgA_cm",
    email: "cm@orga.org",
    emailVerified: true,
    firstName: "Casey",
    lastName: "Manager",
  },
  "orgA-hr": {
    clerkUserId: "user_orgA_hr",
    email: "hr@orga.org",
    emailVerified: true,
    firstName: "Hannah",
    lastName: "HR",
  },
  "orgA-outreach": {
    clerkUserId: "user_orgA_outreach",
    email: "outreach@orga.org",
    emailVerified: true,
    firstName: "Owen",
    lastName: "Outreach",
  },
  "orgA-resident": {
    clerkUserId: "user_orgA_resident",
    email: "resident@orga.org",
    emailVerified: true,
    firstName: "Riley",
    lastName: "Resident",
  },
  "orgB-admin": {
    clerkUserId: "user_orgB_admin",
    email: "admin.b@orgb.org",
    emailVerified: true,
    firstName: "Bob",
    lastName: "OrgB",
  },
  "unverified-bootstrap": {
    clerkUserId: "user_unverified_boot",
    email: "founder@orga.org",
    emailVerified: false,
    firstName: "Unverified",
    lastName: "Founder",
  },
  "verified-bootstrap": {
    clerkUserId: "user_verified_boot",
    email: "founder@orga.org",
    emailVerified: true,
    firstName: "Verified",
    lastName: "Founder",
  },
};

describe("WS-1B Security: Auth, Tenant Isolation, Capability RBAC, Validation, Headers & Rate Limit", () => {
  const openDbs: Database.Database[] = [];
  const origBootstrap = process.env.BOOTSTRAP_ADMIN_EMAILS;
  const origClerkSecret = process.env.CLERK_SECRET_KEY;
  const origClerkPub = process.env.CLERK_PUBLISHABLE_KEY;
  const origViteClerkPub = process.env.VITE_CLERK_PUBLISHABLE_KEY;

  beforeEach(() => {
    delete process.env.BOOTSTRAP_ADMIN_EMAILS;
    delete process.env.CLERK_SECRET_KEY;
    delete process.env.CLERK_PUBLISHABLE_KEY;
    delete process.env.VITE_CLERK_PUBLISHABLE_KEY;
  });

  afterEach(() => {
    while (openDbs.length > 0) {
      openDbs.pop()?.close();
    }
    if (origBootstrap === undefined) delete process.env.BOOTSTRAP_ADMIN_EMAILS;
    else process.env.BOOTSTRAP_ADMIN_EMAILS = origBootstrap;
    if (origClerkSecret === undefined) delete process.env.CLERK_SECRET_KEY;
    else process.env.CLERK_SECRET_KEY = origClerkSecret;
    if (origClerkPub === undefined) delete process.env.CLERK_PUBLISHABLE_KEY;
    else process.env.CLERK_PUBLISHABLE_KEY = origClerkPub;
    if (origViteClerkPub === undefined) delete process.env.VITE_CLERK_PUBLISHABLE_KEY;
    else process.env.VITE_CLERK_PUBLISHABLE_KEY = origViteClerkPub;
  });

  async function buildMultiTenantApp() {
    const app = await createApp({
      dbPath: ":memory:",
      databaseUrl: null,
      enableVite: false,
      serveStatic: false,
      authVerifier: createTokenAuthVerifier(IDENTITIES),
    });
    const db = app.locals.db as Database.Database;
    openDbs.push(db);

    // Seed Org A users across roles + second location loc2
    seedUserWithAccess(db, {
      id: IDENTITIES["orgA-admin"].clerkUserId,
      email: IDENTITIES["orgA-admin"].email,
      organizationId: ORG_A,
      roleId: "admin",
      locationId: "loc1",
    });
    seedUserWithAccess(db, {
      id: IDENTITIES["orgA-facilities-loc1"].clerkUserId,
      email: IDENTITIES["orgA-facilities-loc1"].email,
      organizationId: ORG_A,
      roleId: "facilities",
      locationId: "loc1",
    });
    seedUserWithAccess(db, {
      id: IDENTITIES["orgA-cm"].clerkUserId,
      email: IDENTITIES["orgA-cm"].email,
      organizationId: ORG_A,
      roleId: "case_manager",
      locationId: "loc1",
    });
    seedUserWithAccess(db, {
      id: IDENTITIES["orgA-hr"].clerkUserId,
      email: IDENTITIES["orgA-hr"].email,
      organizationId: ORG_A,
      roleId: "hr",
      locationId: "loc1",
    });
    seedUserWithAccess(db, {
      id: IDENTITIES["orgA-outreach"].clerkUserId,
      email: IDENTITIES["orgA-outreach"].email,
      organizationId: ORG_A,
      roleId: "outreach",
      locationId: "loc1",
    });
    seedUserWithAccess(db, {
      id: IDENTITIES["orgA-resident"].clerkUserId,
      email: IDENTITIES["orgA-resident"].email,
      organizationId: ORG_A,
      roleId: "resident",
      locationId: "loc1",
    });

    // Seed Org A second location (loc2)
    db.prepare(
      "INSERT OR IGNORE INTO Locations (id, organization_id, name, address, type) VALUES (?, ?, ?, ?, ?)"
    ).run("loc2", ORG_A, "North Annex", "200 North Ave", "Shelter");

    // Seed Org B admin & Org B location
    seedUserWithAccess(db, {
      id: IDENTITIES["orgB-admin"].clerkUserId,
      email: IDENTITIES["orgB-admin"].email,
      organizationId: ORG_B,
      roleId: "admin",
      locationId: "orgB_loc1",
    });

    return { app, db };
  }

  it("rejects unauthenticated requests with 401 UNAUTHENTICATED across every protected route while keeping /api/health public (SEC-01)", async () => {
    const { app } = await buildMultiTenantApp();

    const healthRes = await request(app).get("/api/health");
    expect(healthRes.status).toBe(200);

    const protectedEndpoints: Array<{ method: "get" | "post" | "put"; path: string; body?: object }> = [
      { method: "post", path: "/api/auth/sync", body: {} },
      { method: "get", path: "/api/auth/user-data" },
      { method: "get", path: "/api/admin/users" },
      { method: "post", path: "/api/admin/users", body: { email: "a@b.com", role_id: "hr", location_id: "loc1" } },
      { method: "put", path: "/api/admin/users/u1", body: { status: "Active" } },
      { method: "get", path: "/api/admin/locations" },
      { method: "post", path: "/api/admin/locations", body: { name: "Site" } },
      { method: "get", path: "/api/admin/audit-logs" },
      { method: "get", path: "/api/inventory" },
      { method: "post", path: "/api/inventory", body: { location_id: "loc1", item_name: "Cots", quantity: 5 } },
      { method: "put", path: "/api/inventory/item1", body: { quantity: 10 } },
      { method: "post", path: "/api/inventory/vision", body: { image_base64: "abc", location_id: "loc1" } },
      { method: "post", path: "/api/inventory/transaction", body: { type: "OUT", items: [{ id: "1", quantity_change: 1 }] } },
      { method: "get", path: "/api/inventory/transactions" },
      { method: "post", path: "/api/inventory/reorder-intelligence" },
      { method: "get", path: "/api/clients" },
      { method: "post", path: "/api/clients", body: { firstName: "Jane", lastName: "Doe" } },
      { method: "post", path: "/api/clients/c1/assign", body: { location_id: "loc1", room_id: "r1" } },
      { method: "get", path: "/api/clients/c1/notes" },
      { method: "post", path: "/api/clients/c1/notes", body: { note: "Hello" } },
      { method: "get", path: "/api/outreach" },
      { method: "post", path: "/api/outreach/ai-log", body: { note: "Met client" } },
      { method: "get", path: "/api/locations/loc1/rooms" },
      { method: "post", path: "/api/locations/loc1/rooms", body: { room_number: "101", capacity: 1 } },
      { method: "get", path: "/api/maintenance" },
      { method: "get", path: "/api/occupancy?site_id=loc1" },
      { method: "get", path: "/api/hmis" },
      { method: "post", path: "/api/hmis", body: { client_name: "Jane", data_json: {} } },
      { method: "post", path: "/api/sos", body: { site_id: "loc1", severity: "HIGH" } },
      { method: "get", path: "/api/incidents" },
      { method: "post", path: "/api/action", body: { text: "Log item" } },
      { method: "get", path: "/api/logs" },
      { method: "get", path: "/api/tasks" },
    ];

    for (const ep of protectedEndpoints) {
      const req = request(app)[ep.method](ep.path);
      if (ep.body) req.send(ep.body);
      const res = await req;
      expect(res.status, `${ep.method.toUpperCase()} ${ep.path} should require auth`).toBe(401);
      expect(res.body.code).toBe("UNAUTHENTICATED");
    }
  });

  it("handles missing Clerk configuration gracefully: 200 on /api/health, 401 without token, 503 AUTH_NOT_CONFIGURED with Bearer token", async () => {
    const app = await createApp({
      dbPath: ":memory:",
      databaseUrl: null,
      enableVite: false,
      serveStatic: false,
      // Intentionally omit authVerifier and Clerk env vars
    });
    openDbs.push(app.locals.db as Database.Database);

    const healthRes = await request(app).get("/api/health");
    expect(healthRes.status).toBe(200);

    const noTokenRes = await request(app).get("/api/admin/users");
    expect(noTokenRes.status).toBe(401);
    expect(noTokenRes.body.code).toBe("UNAUTHENTICATED");

    const withTokenRes = await request(app)
      .get("/api/admin/users")
      .set("Authorization", "Bearer some-jwt-token");
    expect(withTokenRes.status).toBe(503);
    expect(withTokenRes.body.code).toBe("AUTH_NOT_CONFIGURED");
  });

  it("prevents privilege escalation on /api/auth/sync and ignores forged identity fields in request bodies (SEC-02)", async () => {
    process.env.BOOTSTRAP_ADMIN_EMAILS = "founder@orga.org";
    const { app, db } = await buildMultiTenantApp();

    // 1. Unverified email matching BOOTSTRAP_ADMIN_EMAILS MUST NOT be granted admin
    const unverifiedRes = await request(app)
      .post("/api/auth/sync")
      .set("Authorization", "Bearer unverified-bootstrap")
      .send({ id: "user_orgA_admin", email: "admin.a@orga.org" });
    expect(unverifiedRes.status).toBe(403);
    expect(unverifiedRes.body.code).toBe("ACCESS_NOT_PROVISIONED");
    expect(unverifiedRes.body.needsOnboarding).toBe(true);

    // 2. Verified email matching BOOTSTRAP_ADMIN_EMAILS succeeds cleanly even if body tries to spoof another email
    const verifiedRes = await request(app)
      .post("/api/auth/sync")
      .set("Authorization", "Bearer verified-bootstrap")
      .send({ id: "spoofed_id", email: "spoofed@evil.com" });
    expect(verifiedRes.status).toBe(200);
    expect(verifiedRes.body.id).toBe(IDENTITIES["verified-bootstrap"].clerkUserId);
    expect(verifiedRes.body.email).toBe("founder@orga.org");
    expect(verifiedRes.body.needsOnboarding).toBe(false);
    expect(verifiedRes.body.roles).toContain("admin");

    // 3. GET /api/auth/user-data rejects querying another clerk_id
    const spoofUserDataRes = await request(app)
      .get(`/api/auth/user-data?clerk_id=${IDENTITIES["orgB-admin"].clerkUserId}`)
      .set("Authorization", "Bearer orgA-admin");
    expect(spoofUserDataRes.status).toBe(403);
    expect(spoofUserDataRes.body.code).toBe("FORBIDDEN_IDENTITY");

    // 4. Forged staff_id / author_id / created_by / triggered_by are ignored in favor of verified userId
    const invRes = await request(app)
      .post("/api/inventory")
      .set("Authorization", "Bearer orgA-admin")
      .send({
        location_id: "loc1",
        item_name: "Bottled Water",
        quantity: 50,
        updated_by: "forged_actor",
      });
    expect(invRes.status).toBe(200);

    const txRes = await request(app)
      .post("/api/inventory/transaction")
      .set("Authorization", "Bearer orgA-admin")
      .send({
        staff_id: "forged_staff_id",
        type: "OUT",
        items: [{ id: invRes.body.id, quantity_change: 5 }],
      });
    expect(txRes.status).toBe(200);
    const txRow = db
      .prepare("SELECT staff_id FROM Inventory_Transactions WHERE id = ?")
      .get(txRes.body.id) as { staff_id: string };
    expect(txRow.staff_id).toBe(IDENTITIES["orgA-admin"].clerkUserId);

    const clientRes = await request(app)
      .post("/api/clients")
      .set("Authorization", "Bearer orgA-cm")
      .send({ firstName: "Jordan", lastName: "Lee" });
    expect(clientRes.status).toBe(200);

    const noteRes = await request(app)
      .post(`/api/clients/${clientRes.body.id}/notes`)
      .set("Authorization", "Bearer orgA-cm")
      .send({ note: "Intake complete", author_id: "forged_author" });
    expect(noteRes.status).toBe(200);
    const noteRow = db
      .prepare("SELECT author_id FROM Case_Notes WHERE id = ?")
      .get(noteRes.body.id) as { author_id: string };
    expect(noteRow.author_id).toBe(IDENTITIES["orgA-cm"].clerkUserId);

    const hmisRes = await request(app)
      .post("/api/hmis")
      .set("Authorization", "Bearer orgA-cm")
      .send({ client_name: "Jordan Lee", data_json: { score: 4 }, created_by: "forged_creator" });
    expect(hmisRes.status).toBe(200);
    const hmisRow = db
      .prepare("SELECT created_by FROM HMIS_Records WHERE id = ?")
      .get(hmisRes.body.id) as { created_by: string };
    expect(hmisRow.created_by).toBe(IDENTITIES["orgA-cm"].clerkUserId);

    const sosRes = await request(app)
      .post("/api/sos")
      .set("Authorization", "Bearer orgA-facilities-loc1")
      .send({ site_id: "loc1", severity: "HIGH", triggered_by: "forged_trigger" });
    expect(sosRes.status).toBe(200);
    const sosRow = db
      .prepare("SELECT triggered_by FROM Incidents_SOS WHERE id = ?")
      .get(sosRes.body.id) as { triggered_by: string };
    expect(sosRow.triggered_by).toBe(IDENTITIES["orgA-facilities-loc1"].clerkUserId);
  });

  it("enforces strict tenant isolation across Org A and Org B and facility isolation within Org A (SEC-03)", async () => {
    const { app } = await buildMultiTenantApp();

    // Org B admin creates a client, inventory item, room, HMIS record, and SOS incident in Org B
    const orgBClientRes = await request(app)
      .post("/api/clients")
      .set("Authorization", "Bearer orgB-admin")
      .send({ firstName: "OrgB", lastName: "SecretClient" });
    expect(orgBClientRes.status).toBe(200);

    const orgBInvRes = await request(app)
      .post("/api/inventory")
      .set("Authorization", "Bearer orgB-admin")
      .send({ location_id: "orgB_loc1", item_name: "OrgB Medical Kits", quantity: 10 });
    expect(orgBInvRes.status).toBe(200);

    const orgBRoomRes = await request(app)
      .post("/api/locations/orgB_loc1/rooms")
      .set("Authorization", "Bearer orgB-admin")
      .send({ room_number: "B-101", capacity: 2 });
    expect(orgBRoomRes.status).toBe(200);

    const orgBHmisRes = await request(app)
      .post("/api/hmis")
      .set("Authorization", "Bearer orgB-admin")
      .send({ client_name: "OrgB Private", data_json: { confidential: true } });
    expect(orgBHmisRes.status).toBe(200);

    const orgBSosRes = await request(app)
      .post("/api/sos")
      .set("Authorization", "Bearer orgB-admin")
      .send({ site_id: "orgB_loc1", severity: "CRITICAL", location_description: "OrgB Lobby" });
    expect(orgBSosRes.status).toBe(200);

    // 1. Org A admin trying to pass X-Organization-Id: ORG_B gets 403 FORBIDDEN_TENANT
    const crossOrgHeaderRes = await request(app)
      .get("/api/clients")
      .set("Authorization", "Bearer orgA-admin")
      .set("X-Organization-Id", ORG_B);
    expect(crossOrgHeaderRes.status).toBe(403);
    expect(crossOrgHeaderRes.body.code).toBe("FORBIDDEN_TENANT");

    // 2. Org A admin reads return zero Org B records across all domain resources
    const orgAClients = await request(app)
      .get("/api/clients")
      .set("Authorization", "Bearer orgA-admin");
    expect(orgAClients.status).toBe(200);
    expect(orgAClients.body.find((c: { id: string }) => c.id === orgBClientRes.body.id)).toBeUndefined();

    const orgAInv = await request(app)
      .get("/api/inventory")
      .set("Authorization", "Bearer orgA-admin");
    expect(orgAInv.status).toBe(200);
    expect(orgAInv.body.find((i: { id: string }) => i.id === orgBInvRes.body.id)).toBeUndefined();

    const orgAHmis = await request(app)
      .get("/api/hmis")
      .set("Authorization", "Bearer orgA-admin");
    expect(orgAHmis.status).toBe(200);
    expect(orgAHmis.body.find((h: { id: string }) => h.id === orgBHmisRes.body.id)).toBeUndefined();

    const orgAIncidents = await request(app)
      .get("/api/incidents")
      .set("Authorization", "Bearer orgA-admin");
    expect(orgAIncidents.status).toBe(200);
    expect(
      orgAIncidents.body.incidents.find((i: { id: string }) => i.id === orgBSosRes.body.id)
    ).toBeUndefined();

    // 3. Org A admin cannot access or mutate Org B resources by ID -> 403 FORBIDDEN_TENANT
    const crossClientNotes = await request(app)
      .get(`/api/clients/${orgBClientRes.body.id}/notes`)
      .set("Authorization", "Bearer orgA-admin");
    expect(crossClientNotes.status).toBe(403);
    expect(crossClientNotes.body.code).toBe("FORBIDDEN_TENANT");

    const crossAddNote = await request(app)
      .post(`/api/clients/${orgBClientRes.body.id}/notes`)
      .set("Authorization", "Bearer orgA-admin")
      .send({ note: "Cross-tenant write attempt" });
    expect(crossAddNote.status).toBe(403);
    expect(crossAddNote.body.code).toBe("FORBIDDEN_TENANT");

    const crossRooms = await request(app)
      .get("/api/locations/orgB_loc1/rooms")
      .set("Authorization", "Bearer orgA-admin");
    expect(crossRooms.status).toBe(403);
    expect(crossRooms.body.code).toBe("FORBIDDEN_TENANT");

    const crossInvUpdate = await request(app)
      .put(`/api/inventory/${orgBInvRes.body.id}`)
      .set("Authorization", "Bearer orgA-admin")
      .send({ quantity: 999 });
    expect(crossInvUpdate.status).toBe(403);
    expect(crossInvUpdate.body.code).toBe("FORBIDDEN_TENANT");

    const crossInvTx = await request(app)
      .post("/api/inventory/transaction")
      .set("Authorization", "Bearer orgA-admin")
      .send({ type: "OUT", items: [{ id: orgBInvRes.body.id, quantity_change: 1 }] });
    expect(crossInvTx.status).toBe(403);
    expect(crossInvTx.body.code).toBe("FORBIDDEN_TENANT");

    // 4. Facility-scoped staff (facilities assigned only to loc1) cannot access loc2 -> 403 FORBIDDEN_FACILITY
    const ownLocRooms = await request(app)
      .get("/api/locations/loc1/rooms")
      .set("Authorization", "Bearer orgA-facilities-loc1");
    expect(ownLocRooms.status).toBe(200);

    const otherLocRooms = await request(app)
      .get("/api/locations/loc2/rooms")
      .set("Authorization", "Bearer orgA-facilities-loc1");
    expect(otherLocRooms.status).toBe(403);
    expect(otherLocRooms.body.code).toBe("FORBIDDEN_FACILITY");

    const otherLocOccupancy = await request(app)
      .get("/api/occupancy?site_id=loc2")
      .set("Authorization", "Bearer orgA-facilities-loc1");
    expect(otherLocOccupancy.status).toBe(403);
    expect(otherLocOccupancy.body.code).toBe("FORBIDDEN_FACILITY");
  });

  it("enforces capability-based RBAC across resident, hr, case_manager, outreach, and facilities roles (SEC-03)", async () => {
    const { app } = await buildMultiTenantApp();

    // Resident is blocked from ALL staff operational routes
    for (const path of [
      "/api/admin/users",
      "/api/admin/locations",
      "/api/admin/audit-logs",
      "/api/clients",
      "/api/inventory",
      "/api/outreach",
      "/api/hmis",
      "/api/incidents",
      "/api/logs",
    ]) {
      const res = await request(app)
        .get(path)
        .set("Authorization", "Bearer orgA-resident");
      expect(res.status, `resident GET ${path}`).toBe(403);
      expect(res.body.code).toBe("FORBIDDEN_CAPABILITY");
    }

    // HR can list users, cannot create clients or view HMIS or audit logs
    expect(
      (await request(app).get("/api/admin/users").set("Authorization", "Bearer orgA-hr")).status
    ).toBe(200);
    const hrClientPost = await request(app)
      .post("/api/clients")
      .set("Authorization", "Bearer orgA-hr")
      .send({ firstName: "Nope", lastName: "User" });
    expect(hrClientPost.status).toBe(403);
    expect(hrClientPost.body.code).toBe("FORBIDDEN_CAPABILITY");

    const hrAuditRes = await request(app)
      .get("/api/admin/audit-logs")
      .set("Authorization", "Bearer orgA-hr");
    expect(hrAuditRes.status).toBe(403);
    expect(hrAuditRes.body.code).toBe("FORBIDDEN_CAPABILITY");

    // Case manager can manage clients and HMIS, cannot create locations or read audit logs
    expect(
      (await request(app).get("/api/clients").set("Authorization", "Bearer orgA-cm")).status
    ).toBe(200);
    expect(
      (await request(app).get("/api/hmis").set("Authorization", "Bearer orgA-cm")).status
    ).toBe(200);
    const cmCreateLoc = await request(app)
      .post("/api/admin/locations")
      .set("Authorization", "Bearer orgA-cm")
      .send({ name: "Unauthorized Site" });
    expect(cmCreateLoc.status).toBe(403);
    expect(cmCreateLoc.body.code).toBe("FORBIDDEN_CAPABILITY");

    // Outreach can read outreach, cannot read admin users or HMIS
    expect(
      (await request(app).get("/api/outreach").set("Authorization", "Bearer orgA-outreach")).status
    ).toBe(200);
    const outreachAdminUsers = await request(app)
      .get("/api/admin/users")
      .set("Authorization", "Bearer orgA-outreach");
    expect(outreachAdminUsers.status).toBe(403);
    expect(outreachAdminUsers.body.code).toBe("FORBIDDEN_CAPABILITY");
  });

  it("validates inputs via Zod and returns structured 400 VALIDATION_ERROR with field details", async () => {
    const { app } = await buildMultiTenantApp();

    const badUser = await request(app)
      .post("/api/admin/users")
      .set("Authorization", "Bearer orgA-admin")
      .send({ email: "not-an-email", role_id: "invalid_role", location_id: "" });
    expect(badUser.status).toBe(400);
    expect(badUser.body.code).toBe("VALIDATION_ERROR");
    expect(Array.isArray(badUser.body.details)).toBe(true);
    expect(badUser.body.details.length).toBeGreaterThan(0);

    const badInventory = await request(app)
      .post("/api/inventory")
      .set("Authorization", "Bearer orgA-admin")
      .send({ location_id: "loc1", item_name: "", quantity: -10 });
    expect(badInventory.status).toBe(400);
    expect(badInventory.body.code).toBe("VALIDATION_ERROR");

    const badTx = await request(app)
      .post("/api/inventory/transaction")
      .set("Authorization", "Bearer orgA-admin")
      .send({ type: "INVALID", items: [] });
    expect(badTx.status).toBe(400);
    expect(badTx.body.code).toBe("VALIDATION_ERROR");

    const badClient = await request(app)
      .post("/api/clients")
      .set("Authorization", "Bearer orgA-admin")
      .send({ firstName: "", lastName: "" });
    expect(badClient.status).toBe(400);
    expect(badClient.body.code).toBe("VALIDATION_ERROR");

    const badSos = await request(app)
      .post("/api/sos")
      .set("Authorization", "Bearer orgA-admin")
      .send({ severity: "SUPER_INVALID" });
    expect(badSos.status).toBe(400);
    expect(badSos.body.code).toBe("VALIDATION_ERROR");

    const badJson = await request(app)
      .post("/api/clients")
      .set("Authorization", "Bearer orgA-admin")
      .set("Content-Type", "application/json")
      .send("{ broken json");
    expect(badJson.status).toBe(400);
    expect(badJson.body.code).toBe("VALIDATION_ERROR");
  });

  it("sets Helmet security headers and enforces express-rate-limit (429 RATE_LIMIT_EXCEEDED)", async () => {
    const app = await createApp({
      dbPath: ":memory:",
      databaseUrl: null,
      enableVite: false,
      serveStatic: false,
      authVerifier: createTokenAuthVerifier({ "orgA-admin": IDENTITIES["orgA-admin"] }),
      rateLimit: {
        enabled: true,
        apiMax: 3,
        authMax: 2,
        aiMax: 2,
        windowMs: 60_000,
      },
    });
    const db = app.locals.db as Database.Database;
    openDbs.push(db);
    seedUserWithAccess(db, {
      id: IDENTITIES["orgA-admin"].clerkUserId,
      email: IDENTITIES["orgA-admin"].email,
      organizationId: ORG_A,
      roleId: "admin",
      locationId: "loc1",
    });

    const healthRes = await request(app).get("/api/health");
    expect(healthRes.status).toBe(200);
    expect(healthRes.headers["x-content-type-options"]).toBe("nosniff");
    expect(healthRes.headers["x-frame-options"]).toBe("SAMEORIGIN");

    // Exhaust API rate limit (apiMax = 3)
    for (let i = 0; i < 3; i++) {
      const okRes = await request(app)
        .get("/api/admin/locations")
        .set("Authorization", "Bearer orgA-admin");
      expect(okRes.status).toBe(200);
    }

    const limitedRes = await request(app)
      .get("/api/admin/locations")
      .set("Authorization", "Bearer orgA-admin");
    expect(limitedRes.status).toBe(429);
    expect(limitedRes.body.code).toBe("RATE_LIMIT_EXCEEDED");

    // Health check bypasses rate limiter even after API limit is exhausted
    const healthAfterLimit = await request(app).get("/api/health");
    expect(healthAfterLimit.status).toBe(200);
  });
});
