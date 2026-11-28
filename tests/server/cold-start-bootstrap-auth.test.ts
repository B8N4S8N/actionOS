import type Database from "better-sqlite3";
import request from "supertest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../../server";
import { DEFAULT_ORG_ID } from "../../server/db/sqlite";
import type { ClerkProfileResolver, VerifiedClerkIdentity } from "../../server/middleware/auth";
import { createTokenAuthVerifier } from "../helpers/test-auth";

/**
 * Simulates production `guards.requireAuth` (`fetchProfile: false`), which verifies
 * the Clerk Bearer JWT and populates only `clerkUserId` (`email: null`, `emailVerified: false`).
 */
function createJwtOnlyAuthVerifier(tokenToClerkId: Record<string, string>) {
  const identities: Record<string, VerifiedClerkIdentity> = {};
  for (const [token, clerkUserId] of Object.entries(tokenToClerkId)) {
    identities[token] = {
      clerkUserId,
      email: null,
      emailVerified: false,
      firstName: null,
      lastName: null,
    };
  }
  return createTokenAuthVerifier(identities);
}

describe("Cold-start serverless bootstrap auth & admin/org_admin operational endpoints", () => {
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
    vi.restoreAllMocks();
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

  it("hydrates a verified BOOTSTRAP_ADMIN_EMAILS admin on a cold serverless instance across parallel operational requests with deduplicated profile lookup", async () => {
    process.env.BOOTSTRAP_ADMIN_EMAILS = "founder@actionos.org";

    // Instance 1: handles initial POST /api/auth/sync
    const instance1 = await createApp({
      dbPath: ":memory:",
      databaseUrl: null,
      enableVite: false,
      serveStatic: false,
      authVerifier: createTokenAuthVerifier({
        "founder-tok": {
          clerkUserId: "user_clerk_founder",
          email: "founder@actionos.org",
          emailVerified: true,
          firstName: "Ryan",
          lastName: "Founder",
        },
      }),
    });
    openDbs.push(instance1.locals.db as Database.Database);

    const syncRes = await request(instance1)
      .post("/api/auth/sync")
      .set("Authorization", "Bearer founder-tok")
      .send({});
    expect(syncRes.status).toBe(200);
    expect(syncRes.body.organization_id).toBe(DEFAULT_ORG_ID);
    expect(syncRes.body.roles).toContain("admin");

    // Instance 2: completely separate cold serverless instance with fresh empty Users table
    // and production-like JWT-only requireAuth (email: null) + lazy Clerk profileResolver.
    const profileResolver = vi.fn<ClerkProfileResolver>(async (clerkUserId) => {
      // Small async yield so all 4 parallel requests collide in-flight
      await new Promise((resolve) => setTimeout(resolve, 15));
      return {
        clerkUserId,
        email: "founder@actionos.org",
        emailVerified: true,
        firstName: "Ryan",
        lastName: "Founder",
      };
    });

    const instance2 = await createApp({
      dbPath: ":memory:",
      databaseUrl: null,
      enableVite: false,
      serveStatic: false,
      authVerifier: createJwtOnlyAuthVerifier({ "founder-tok": "user_clerk_founder" }),
      profileResolver,
    });
    const db2 = instance2.locals.db as Database.Database;
    openDbs.push(db2);

    // Confirm instance2 starts completely cold with zero Users
    const initialUserCount = db2.prepare("SELECT COUNT(*) as count FROM Users").get() as {
      count: number;
    };
    expect(initialUserCount.count).toBe(0);

    // Fire all 4 OperationsDashboard requests concurrently (mirrors Dashboard.tsx Promise.allSettled)
    const [occRes, tasksRes, incidentsRes, logsRes] = await Promise.all([
      request(instance2)
        .get("/api/occupancy?site_id=loc1")
        .set("Authorization", "Bearer founder-tok")
        .set("X-Organization-Id", DEFAULT_ORG_ID),
      request(instance2)
        .get("/api/tasks?site_id=loc1")
        .set("Authorization", "Bearer founder-tok")
        .set("X-Organization-Id", DEFAULT_ORG_ID),
      request(instance2)
        .get("/api/incidents?site_id=loc1")
        .set("Authorization", "Bearer founder-tok")
        .set("X-Organization-Id", DEFAULT_ORG_ID),
      request(instance2)
        .get("/api/logs?site_id=loc1")
        .set("Authorization", "Bearer founder-tok")
        .set("X-Organization-Id", DEFAULT_ORG_ID),
    ]);

    expect(occRes.status).toBe(200);
    expect(tasksRes.status).toBe(200);
    expect(incidentsRes.status).toBe(200);
    expect(logsRes.status).toBe(200);

    // Concurrent cold-start requests must deduplicate into a single Clerk profile lookup
    expect(profileResolver).toHaveBeenCalledTimes(1);
    expect(profileResolver).toHaveBeenCalledWith("user_clerk_founder");

    // Audit log records the cold-start bootstrap provisioning
    const auditRow = db2
      .prepare(
        "SELECT action, actor_id, organization_id FROM Audit_Logs WHERE action = 'BOOTSTRAP_ADMIN_PROVISIONED'"
      )
      .get() as { action: string; actor_id: string; organization_id: string } | undefined;
    expect(auditRow).toEqual({
      action: "BOOTSTRAP_ADMIN_PROVISIONED",
      actor_id: "user_clerk_founder",
      organization_id: DEFAULT_ORG_ID,
    });

    // All remaining module endpoints succeed on the now-warm instance with ZERO extra Clerk calls
    const moduleEndpoints = [
      "/api/auth/user-data",
      "/api/dashboard/config",
      "/api/sos",
      "/api/outreach",
      "/api/inventory",
      "/api/hr/staff",
      "/api/admin/users",
      "/api/admin/locations",
      "/api/clients",
      "/api/maintenance",
      "/api/hmis",
      "/api/invitations",
    ];

    for (const endpoint of moduleEndpoints) {
      const res = await request(instance2)
        .get(endpoint)
        .set("Authorization", "Bearer founder-tok")
        .set("X-Organization-Id", DEFAULT_ORG_ID);
      expect(res.status, `Expected 200 for ${endpoint}, got ${res.status}: ${JSON.stringify(res.body)}`).toBe(
        200
      );
    }

    // Warm requests must never invoke the profile resolver again
    expect(profileResolver).toHaveBeenCalledTimes(1);
  });

  it("allows an onboarded org_admin user to access all operational and module endpoints with full tenant scoping", async () => {
    const app = await createApp({
      dbPath: ":memory:",
      databaseUrl: null,
      enableVite: false,
      serveStatic: false,
      authVerifier: createTokenAuthVerifier({
        "creator-tok": {
          clerkUserId: "user_org_creator",
          email: "creator@sunrise.org",
          emailVerified: true,
          firstName: "Casey",
          lastName: "Creator",
        },
      }),
    });
    openDbs.push(app.locals.db as Database.Database);

    const createRes = await request(app)
      .post("/api/onboarding/organization")
      .set("Authorization", "Bearer creator-tok")
      .send({
        organizationName: "Sunrise Housing Collective",
        organizationType: "Emergency Shelter & Housing",
        timezone: "America/Los_Angeles",
        facility: {
          name: "Sunrise Main Shelter",
          address: "500 Sunrise Blvd",
          type: "Shelter",
        },
      });

    expect(createRes.status).toBe(201);
    const orgId = createRes.body.organization_id as string;
    const facilityId = createRes.body.facility.id as string;
    expect(createRes.body.roles).toContain("org_admin");

    const endpoints = [
      `/api/occupancy?site_id=${facilityId}`,
      `/api/tasks?site_id=${facilityId}`,
      `/api/incidents?site_id=${facilityId}`,
      `/api/logs?site_id=${facilityId}`,
      "/api/auth/user-data",
      "/api/dashboard/config",
      "/api/sos",
      "/api/outreach",
      "/api/inventory",
      "/api/hr/staff",
      "/api/admin/users",
      "/api/admin/locations",
      "/api/clients",
      "/api/maintenance",
      "/api/hmis",
      "/api/invitations",
    ];

    for (const endpoint of endpoints) {
      const res = await request(app)
        .get(endpoint)
        .set("Authorization", "Bearer creator-tok")
        .set("X-Organization-Id", orgId);
      expect(res.status, `Expected 200 for org_admin on ${endpoint}, got ${res.status}`).toBe(200);
    }

    // Cross-tenant attempt against Default Organization must still fail closed with 403 FORBIDDEN_TENANT
    const crossTenantRes = await request(app)
      .get("/api/occupancy?site_id=loc1")
      .set("Authorization", "Bearer creator-tok")
      .set("X-Organization-Id", DEFAULT_ORG_ID);
    expect(crossTenantRes.status).toBe(403);
    expect(crossTenantRes.body.code).toBe("FORBIDDEN_TENANT");
  });

  it("remains strictly fail-closed on cold instances for unauthenticated, non-bootstrap, unverified, disabled, and cross-tenant requests", async () => {
    process.env.BOOTSTRAP_ADMIN_EMAILS = "founder@actionos.org,disabled-admin@actionos.org";

    const profileMap: Record<string, VerifiedClerkIdentity> = {
      user_stranger: {
        clerkUserId: "user_stranger",
        email: "stranger@example.org",
        emailVerified: true,
        firstName: "Random",
        lastName: "User",
      },
      user_unverified_founder: {
        clerkUserId: "user_unverified_founder",
        email: "founder@actionos.org",
        emailVerified: false,
        firstName: "Spoof",
        lastName: "Attempt",
      },
      user_disabled_admin: {
        clerkUserId: "user_disabled_admin",
        email: "disabled-admin@actionos.org",
        emailVerified: true,
        firstName: "Disabled",
        lastName: "Admin",
      },
      user_verified_founder: {
        clerkUserId: "user_verified_founder",
        email: "founder@actionos.org",
        emailVerified: true,
        firstName: "Real",
        lastName: "Founder",
      },
      user_hijack_attempt: {
        clerkUserId: "user_hijack_attempt",
        email: "founder@actionos.org",
        emailVerified: true,
        firstName: "Other",
        lastName: "ClerkAccount",
      },
    };

    const app = await createApp({
      dbPath: ":memory:",
      databaseUrl: null,
      enableVite: false,
      serveStatic: false,
      authVerifier: createJwtOnlyAuthVerifier({
        "stranger-tok": "user_stranger",
        "unverified-tok": "user_unverified_founder",
        "disabled-tok": "user_disabled_admin",
        "founder-tok": "user_verified_founder",
        "hijack-tok": "user_hijack_attempt",
      }),
      profileResolver: async (clerkUserId) => profileMap[clerkUserId] ?? null,
    });
    const db = app.locals.db as Database.Database;
    openDbs.push(db);

    // Seed disabled bootstrap admin row
    db.prepare(
      "INSERT INTO Users (id, organization_id, email, firstName, lastName, status) VALUES (?, ?, ?, ?, ?, ?)"
    ).run(
      "user_disabled_admin",
      DEFAULT_ORG_ID,
      "disabled-admin@actionos.org",
      "Disabled",
      "Admin",
      "Disabled"
    );

    // 1. Unauthenticated request -> 401
    const unauthRes = await request(app).get("/api/occupancy?site_id=loc1");
    expect(unauthRes.status).toBe(401);
    expect(unauthRes.body.code).toBe("UNAUTHENTICATED");

    // 2. Verified non-bootstrap stranger -> 403 ACCESS_NOT_PROVISIONED + needsOnboarding
    const strangerRes = await request(app)
      .get("/api/occupancy?site_id=loc1")
      .set("Authorization", "Bearer stranger-tok");
    expect(strangerRes.status).toBe(403);
    expect(strangerRes.body.code).toBe("ACCESS_NOT_PROVISIONED");
    expect(strangerRes.body.needsOnboarding).toBe(true);

    // 3. Unverified email matching BOOTSTRAP_ADMIN_EMAILS -> 403 ACCESS_NOT_PROVISIONED
    const unverifiedRes = await request(app)
      .get("/api/tasks?site_id=loc1")
      .set("Authorization", "Bearer unverified-tok");
    expect(unverifiedRes.status).toBe(403);
    expect(unverifiedRes.body.code).toBe("ACCESS_NOT_PROVISIONED");
    expect(unverifiedRes.body.needsOnboarding).toBe(true);

    // 4. Disabled bootstrap admin -> 403 ACCOUNT_DISABLED (never re-enabled)
    const disabledRes = await request(app)
      .get("/api/incidents?site_id=loc1")
      .set("Authorization", "Bearer disabled-tok");
    expect(disabledRes.status).toBe(403);
    expect(disabledRes.body.code).toBe("ACCOUNT_DISABLED");

    // 5. Real verified founder hydrates cleanly, but cross-tenant header is still rejected
    const crossOrgRes = await request(app)
      .get("/api/logs?site_id=loc1")
      .set("Authorization", "Bearer founder-tok")
      .set("X-Organization-Id", "00000000-0000-4000-8000-000000000099");
    expect(crossOrgRes.status).toBe(403);
    expect(crossOrgRes.body.code).toBe("FORBIDDEN_TENANT");

    // 6. A different real Clerk user with the same email cannot hijack the linked account
    const hijackRes = await request(app)
      .get("/api/logs?site_id=loc1")
      .set("Authorization", "Bearer hijack-tok");
    expect(hijackRes.status).toBe(403);
    expect(hijackRes.body.code).toBe("ACCESS_NOT_PROVISIONED");
  });

  it("returns 502 AUTH_PROVIDER_ERROR if lazy Clerk profile lookup fails on a cold miss", async () => {
    process.env.BOOTSTRAP_ADMIN_EMAILS = "founder@actionos.org";

    const app = await createApp({
      dbPath: ":memory:",
      databaseUrl: null,
      enableVite: false,
      serveStatic: false,
      authVerifier: createJwtOnlyAuthVerifier({ "founder-tok": "user_clerk_founder" }),
      profileResolver: async () => {
        throw new Error("Clerk API timeout");
      },
    });
    openDbs.push(app.locals.db as Database.Database);

    const res = await request(app)
      .get("/api/occupancy?site_id=loc1")
      .set("Authorization", "Bearer founder-tok");
    expect(res.status).toBe(502);
    expect(res.body.code).toBe("AUTH_PROVIDER_ERROR");
  });

  it("resolves a pre-provisioned placeholder user via verified email on non-sync routes without calling /api/auth/sync first", async () => {
    const app = await createApp({
      dbPath: ":memory:",
      databaseUrl: null,
      enableVite: false,
      serveStatic: false,
      authVerifier: createJwtOnlyAuthVerifier({ "staff-tok": "user_clerk_staff_new" }),
      profileResolver: async (clerkUserId) => ({
        clerkUserId,
        email: "case.worker@actionos.org",
        emailVerified: true,
        firstName: "Sam",
        lastName: "Worker",
      }),
    });
    const db = app.locals.db as Database.Database;
    openDbs.push(db);

    db.prepare(
      "INSERT INTO Users (id, organization_id, email, firstName, lastName, status) VALUES (?, ?, ?, ?, ?, ?)"
    ).run("placeholder-staff-1", DEFAULT_ORG_ID, "case.worker@actionos.org", "Sam", "Worker", "Active");
    db.prepare(
      "INSERT INTO User_Access (user_id, role_id, location_id, organization_id) VALUES (?, ?, ?, ?)"
    ).run("placeholder-staff-1", "case_manager", "loc1", DEFAULT_ORG_ID);

    const res = await request(app)
      .get("/api/tasks?site_id=loc1")
      .set("Authorization", "Bearer staff-tok")
      .set("X-Organization-Id", DEFAULT_ORG_ID);

    expect(res.status).toBe(200);
  });

  it("hydrates a cold instance started with seedDefaults: false and handles concurrent /api/auth/sync safely", async () => {
    process.env.BOOTSTRAP_ADMIN_EMAILS = "founder@actionos.org";

    const app = await createApp({
      dbPath: ":memory:",
      databaseUrl: null,
      seedDefaults: false,
      enableVite: false,
      serveStatic: false,
      authVerifier: createTokenAuthVerifier({
        "founder-sync-tok": {
          clerkUserId: "user_clerk_founder_concurrent",
          email: "founder@actionos.org",
          emailVerified: true,
          firstName: "Ryan",
          lastName: "Founder",
        },
      }),
    });
    openDbs.push(app.locals.db as Database.Database);

    const [sync1, sync2] = await Promise.all([
      request(app)
        .post("/api/auth/sync")
        .set("Authorization", "Bearer founder-sync-tok")
        .send({}),
      request(app)
        .post("/api/auth/sync")
        .set("Authorization", "Bearer founder-sync-tok")
        .send({}),
    ]);

    expect(sync1.status).toBe(200);
    expect(sync2.status).toBe(200);

    const [dashRes, occRes] = await Promise.all([
      request(app)
        .get("/api/dashboard/config")
        .set("Authorization", "Bearer founder-sync-tok")
        .set("X-Organization-Id", DEFAULT_ORG_ID),
      request(app)
        .get("/api/occupancy?site_id=loc1")
        .set("Authorization", "Bearer founder-sync-tok")
        .set("X-Organization-Id", DEFAULT_ORG_ID),
    ]);

    expect(dashRes.status).toBe(200);
    expect(dashRes.body.authorizedModules).toHaveLength(8);
    expect(occRes.status).toBe(200);
  });
});
