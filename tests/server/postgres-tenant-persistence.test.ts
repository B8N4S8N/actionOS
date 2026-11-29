import fs from "fs";
import os from "os";
import path from "path";
import { describe, it, expect, afterEach, vi } from "vitest";
import request from "supertest";
import { eq } from "drizzle-orm";
import { createApp } from "../../server/app.js";
import { DatabaseUnavailableError } from "../../server/db/postgres.js";
import {
  auditLogs,
  facilities,
  facilityAssignments,
  membershipRoles,
  organizationMemberships,
  organizations,
  roleDefinitions,
  users,
} from "../../server/db/schema.js";
import { DEFAULT_POSTGRES_ORG_ID } from "../../server/db/tenant-store.js";
import type { ClerkProfileResolver, VerifiedClerkIdentity } from "../../server/middleware/auth.js";
import { repairOrphanedOrgAdminsWithStore } from "../../server/services/org-admin-repair.js";
import { createInMemoryPostgresHarness } from "../helpers/in-memory-postgres.js";
import { createTokenAuthVerifier } from "../helpers/test-auth.js";

function createTestAuthenticator() {
  return async (req: { headers: Record<string, string | string[] | undefined> }) => {
    const raw = req.headers["x-test-user"];
    const header = Array.isArray(raw) ? raw[0] : raw;
    if (!header) return null;
    const [clerkUserId, email, firstName, lastName] = header.split("|");
    return {
      clerkUserId,
      email: email || `${clerkUserId}@example.com`,
      emailVerified: true,
      firstName: firstName || "Test",
      lastName: lastName || "User",
    };
  };
}

function extractInviteTokenFromUrl(inviteUrl: string): string {
  const url = new URL(inviteUrl);
  const parts = url.pathname.split("/").filter(Boolean);
  return parts[parts.length - 1] ?? "";
}

describe("Shared Postgres auth & tenant persistence (INFRA-01, DEC-05)", () => {
  const cleanups: Array<() => void> = [];

  afterEach(() => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop();
      fn?.();
    }
  });

  it("persists org, membership, org_admin role, entitlements, dashboard, and invites across fresh serverless instances", async () => {
    const harness = createInMemoryPostgresHarness();
    cleanups.push(harness.close);

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "actionos-pg-zero-sqlite-"));
    cleanups.push(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
    const unusedSqlitePath = path.join(tmpDir, "should-not-exist.db");

    const founderHeader = "clerk_pg_founder|founder@harbor.org|Ada|Lovelace";
    const inviteeHeader = "clerk_pg_staff|staff@harbor.org|Grace|Hopper";

    // Instance 1 (simulating serverless container A)
    const appInstance1 = await createApp({
      databaseUrl: "postgres://test:test@127.0.0.1:5432/actionos_test",
      postgresDb: harness.pgDb,
      dbPath: unusedSqlitePath,
      authVerifier: createTestAuthenticator(),
    });

    // Zero local SQLite reliance when DATABASE_URL is configured
    expect(appInstance1.locals.storageBackend).toBe("postgres");
    expect(appInstance1.locals.db).toBeNull();
    expect(fs.existsSync(unusedSqlitePath)).toBe(false);

    // 1. Pre-onboarding sync returns 403 ACCESS_NOT_PROVISIONED + needsOnboarding: true
    const preSync = await request(appInstance1)
      .post("/api/auth/sync")
      .set("x-test-user", founderHeader);
    expect(preSync.status).toBe(403);
    expect(preSync.body.code).toBe("ACCESS_NOT_PROVISIONED");
    expect(preSync.body.needsOnboarding).toBe(true);

    // 2. Self-serve onboarding on Instance 1 creates org, facility, org_admin membership, entitlements, and initial invite
    const onboardRes = await request(appInstance1)
      .post("/api/onboarding/organization")
      .set("x-test-user", founderHeader)
      .send({
        organizationName: "Harbor Hope Collective",
        organizationType: "Shelter & Outreach",
        timezone: "America/Los_Angeles",
        facility: {
          name: "Harbor Main Campus",
          address: "100 Harbor Way",
          type: "Shelter",
        },
        initialInvites: [
          {
            email: "staff@harbor.org",
            role: "case_manager",
          },
        ],
      });
    expect(onboardRes.status).toBe(201);
    expect(onboardRes.body.organization.name).toBe("Harbor Hope Collective");
    expect(onboardRes.body.roles).toContain("org_admin");
    expect(onboardRes.body.capabilities).toContain("org:manage");
    expect(onboardRes.body.facility.name).toBe("Harbor Main Campus");
    expect(onboardRes.body.invitations).toHaveLength(1);

    const orgId: string = onboardRes.body.organization_id;
    const primaryFacilityId: string = onboardRes.body.facility.id;
    const initialInviteToken = extractInviteTokenFromUrl(
      onboardRes.body.invitations[0].inviteUrl
    );
    expect(initialInviteToken.length).toBeGreaterThanOrEqual(16);

    // 3. Brand-new Instance 2 (simulating a DIFFERENT serverless container B with zero shared memory or SQLite files)
    const appInstance2 = await createApp({
      databaseUrl: "postgres://test:test@127.0.0.1:5432/actionos_test",
      postgresDb: harness.pgDb,
      dbPath: unusedSqlitePath,
      authVerifier: createTestAuthenticator(),
    });
    expect(appInstance2.locals.storageBackend).toBe("postgres");
    expect(appInstance2.locals.db).toBeNull();
    expect(fs.existsSync(unusedSqlitePath)).toBe(false);

    // Instance 2 immediately sees the org, membership, org_admin role, and org:manage permission (no 403!)
    const syncOnInstance2 = await request(appInstance2)
      .post("/api/auth/sync")
      .set("x-test-user", founderHeader);
    expect(syncOnInstance2.status).toBe(200);
    expect(syncOnInstance2.body.organization_id).toBe(orgId);
    expect(syncOnInstance2.body.roles).toContain("org_admin");
    expect(syncOnInstance2.body.capabilities).toContain("org:manage");
    expect(syncOnInstance2.body.organization.plan_tier).toBe("free_full_access");

    const userDataOnInstance2 = await request(appInstance2)
      .get("/api/auth/user-data")
      .set("x-test-user", founderHeader);
    expect(userDataOnInstance2.status).toBe(200);
    expect(userDataOnInstance2.body.organization_id).toBe(orgId);

    // 4. Dashboard config, layout persistence, templates, and entitlements across instances
    const dashConfig1 = await request(appInstance2)
      .get("/api/dashboard/config")
      .set("x-test-user", founderHeader);
    expect(dashConfig1.status).toBe(200);
    expect(dashConfig1.body.authorizedModuleKeys.length).toBeGreaterThan(0);

    const firstModuleKey: string = dashConfig1.body.authorizedModuleKeys[0];
    const saveLayout = await request(appInstance1)
      .put("/api/dashboard/layout")
      .set("x-test-user", founderHeader)
      .send({
        layout: [
          {
            moduleKey: firstModuleKey,
            visible: true,
            width: "full",
            order: 0,
          },
        ],
      });
    expect(saveLayout.status).toBe(200);
    expect(saveLayout.body.customized).toBe(true);
    expect(saveLayout.body.layout[0].moduleKey).toBe(firstModuleKey);

    // Instance 2 reads the saved layout written by Instance 1
    const dashConfig2 = await request(appInstance2)
      .get("/api/dashboard/config")
      .set("x-test-user", founderHeader);
    expect(dashConfig2.status).toBe(200);
    expect(dashConfig2.body.customized).toBe(true);
    expect(dashConfig2.body.layout[0].moduleKey).toBe(firstModuleKey);
    expect(dashConfig2.body.layout[0].width).toBe("full");

    // Templates CRUD
    const createTpl = await request(appInstance1)
      .post("/api/dashboard/templates")
      .set("x-test-user", founderHeader)
      .send({
        name: "Case Manager Default",
        roleId: "case_manager",
        isDefault: true,
        layout: [{ moduleKey: firstModuleKey, visible: true, width: "half", order: 0 }],
      });
    expect(createTpl.status).toBe(201);
    const tplId: string = createTpl.body.template.id;

    const listTpl = await request(appInstance2)
      .get("/api/dashboard/templates")
      .set("x-test-user", founderHeader);
    expect(listTpl.status).toBe(200);
    expect(listTpl.body.templates.some((t: { id: string }) => t.id === tplId)).toBe(true);

    // Admin locations & users on Instance 2
    const addLocation = await request(appInstance2)
      .post("/api/admin/locations")
      .set("x-test-user", founderHeader)
      .send({ name: "Harbor North Annex", address: "200 North Ave" });
    expect(addLocation.status).toBe(200);

    const listLocations = await request(appInstance1)
      .get("/api/admin/locations")
      .set("x-test-user", founderHeader);
    expect(listLocations.status).toBe(200);
    expect(listLocations.body).toHaveLength(2);
    expect(
      listLocations.body.some((loc: { id: string }) => loc.id === primaryFacilityId)
    ).toBe(true);

    // 5. Invite preview + acceptance on Instance 2 (for invite created on Instance 1)
    const previewRes = await request(appInstance2).get(
      `/api/invitations/preview/${initialInviteToken}`
    );
    expect(previewRes.status).toBe(200);
    expect(previewRes.body.organizationName).toBe("Harbor Hope Collective");
    expect(previewRes.body.role).toBe("case_manager");
    expect(previewRes.body.status).toBe("pending");

    const acceptRes = await request(appInstance2)
      .post("/api/invitations/accept")
      .set("x-test-user", inviteeHeader)
      .send({ token: initialInviteToken });
    expect(acceptRes.status).toBe(200);
    expect(acceptRes.body.organization_id).toBe(orgId);
    expect(acceptRes.body.roles).toContain("case_manager");

    // Invitee now syncs on Instance 1 and sees the same org & membership
    const staffSync = await request(appInstance1)
      .post("/api/auth/sync")
      .set("x-test-user", inviteeHeader);
    expect(staffSync.status).toBe(200);
    expect(staffSync.body.organization_id).toBe(orgId);
    expect(staffSync.body.roles).toContain("case_manager");

    // Member widget grants on Instance 1 -> visible to staff on Instance 2
    const staffUserId: string = staffSync.body.id;
    const staffDashBefore = await request(appInstance2)
      .get("/api/dashboard/config")
      .set("x-test-user", inviteeHeader);
    expect(staffDashBefore.status).toBe(200);
    const revocableKey: string = staffDashBefore.body.authorizedModuleKeys.find(
      (k: string) => k !== "settings"
    );
    expect(revocableKey).toBeTruthy();

    const grantRes = await request(appInstance1)
      .put(`/api/dashboard/grants/${staffUserId}`)
      .set("x-test-user", founderHeader)
      .send({
        overrides: [{ moduleKey: revocableKey, effect: "revoke" }],
      });
    expect(grantRes.status).toBe(200);

    const staffDashAfter = await request(appInstance2)
      .get("/api/dashboard/config")
      .set("x-test-user", inviteeHeader);
    expect(staffDashAfter.status).toBe(200);
    expect(staffDashAfter.body.authorizedModuleKeys).not.toContain(revocableKey);

    // Verify RLS session config was explicitly set for tenant queries
    const orgRlsCalls = harness.pool.rlsSettings.filter(
      (s) => s.key === "app.current_org_id" && s.value === orgId && s.isLocal
    );
    expect(orgRlsCalls.length).toBeGreaterThan(0);
  });

  it("reproduces the old per-container SQLite failure so cross-instance Postgres persistence is directly contrasted", async () => {
    const founderHeader = "clerk_sqlite_founder|founder@ephemeral.org|Sam|Carter";

    // Two isolated SQLite :memory: instances mimic two separate Vercel /tmp/actionos.db containers
    const containerA = await createApp({
      dbPath: ":memory:",
      authVerifier: createTestAuthenticator(),
    });
    const containerB = await createApp({
      dbPath: ":memory:",
      authVerifier: createTestAuthenticator(),
    });

    const onboard = await request(containerA)
      .post("/api/onboarding/organization")
      .set("x-test-user", founderHeader)
      .send({
        organizationName: "Ephemeral Org",
        facility: { name: "Ephemeral Shelter" },
      });
    expect(onboard.status).toBe(201);

    // Container B has its own local SQLite file and cannot see Container A's org -> 403
    const syncOnB = await request(containerB)
      .post("/api/auth/sync")
      .set("x-test-user", founderHeader);
    expect(syncOnB.status).toBe(403);
    expect(syncOnB.body.code).toBe("ACCESS_NOT_PROVISIONED");
  });

  it("fails honestly with 503 DATABASE_UNREACHABLE instead of silently falling back to SQLite", async () => {
    const harness = createInMemoryPostgresHarness();
    cleanups.push(harness.close);

    // 1. Startup check fails cleanly when Postgres is unreachable
    harness.pool.setUnreachable(true);
    await expect(
      createApp({
        databaseUrl: "postgres://test:test@127.0.0.1:5432/actionos_test",
        postgresDb: harness.pgDb,
        authVerifier: createTestAuthenticator(),
      })
    ).rejects.toBeInstanceOf(DatabaseUnavailableError);

    // 2. Runtime outage after startup returns HTTP 503 DATABASE_UNREACHABLE
    harness.pool.setUnreachable(false);
    const app = await createApp({
      databaseUrl: "postgres://test:test@127.0.0.1:5432/actionos_test",
      postgresDb: harness.pgDb,
      authVerifier: createTestAuthenticator(),
    });
    expect(app.locals.db).toBeNull();

    harness.pool.setUnreachable(true);
    const res = await request(app)
      .post("/api/auth/sync")
      .set("x-test-user", "clerk_outage|outage@example.com|Out|Age");
    expect(res.status).toBe(503);
    expect(res.body.code).toBe("DATABASE_UNREACHABLE");
  });

  it("enforces cross-tenant isolation across organizations in Postgres mode", async () => {
    const harness = createInMemoryPostgresHarness();
    cleanups.push(harness.close);

    const app = await createApp({
      databaseUrl: "postgres://test:test@127.0.0.1:5432/actionos_test",
      postgresDb: harness.pgDb,
      authVerifier: createTestAuthenticator(),
    });

    const orgAAdmin = "clerk_org_a|a@orga.org|Alice|A";
    const orgBAdmin = "clerk_org_b|b@orgb.org|Bob|B";

    const onboardA = await request(app)
      .post("/api/onboarding/organization")
      .set("x-test-user", orgAAdmin)
      .send({
        organizationName: "Org Alpha",
        facility: { name: "Alpha HQ" },
      });
    expect(onboardA.status).toBe(201);
    const orgAFacilityId: string = onboardA.body.facility.id;
    const orgAUserId: string = onboardA.body.id;

    const onboardB = await request(app)
      .post("/api/onboarding/organization")
      .set("x-test-user", orgBAdmin)
      .send({
        organizationName: "Org Beta",
        facility: { name: "Beta HQ" },
      });
    expect(onboardB.status).toBe(201);

    const dashA = await request(app)
      .get("/api/dashboard/config")
      .set("x-test-user", orgAAdmin);
    const moduleKey: string = dashA.body.authorizedModuleKeys[0];

    // Org A creates a dashboard template
    const tplA = await request(app)
      .post("/api/dashboard/templates")
      .set("x-test-user", orgAAdmin)
      .send({
        name: "Alpha Secret Layout",
        layout: [{ moduleKey, visible: true, width: "half", order: 0 }],
      });
    expect(tplA.status).toBe(201);
    const orgATemplateId: string = tplA.body.template.id;

    // Org B cannot invite someone into Org A's facility
    const crossFacilityInvite = await request(app)
      .post("/api/invitations")
      .set("x-test-user", orgBAdmin)
      .send({
        email: "intruder@orgb.org",
        role: "case_manager",
        facility_ids: [orgAFacilityId],
      });
    expect(crossFacilityInvite.status).toBe(403);
    expect(crossFacilityInvite.body.code).toBe("FACILITY_OUT_OF_TENANT");

    // Org B cannot assign Org A's facility to Org B's user (RLS-scoped lookup hides Org A's facility -> 404)
    const orgBUserId: string = onboardB.body.id;
    const crossFacilityAssign = await request(app)
      .put(`/api/admin/users/${orgBUserId}`)
      .set("x-test-user", orgBAdmin)
      .send({
        role_id: "org_admin",
        location_id: orgAFacilityId,
      });
    expect(crossFacilityAssign.status).toBe(404);
    expect(crossFacilityAssign.body.code).toBe("FACILITY_NOT_FOUND");

    // Org B cannot see or modify Org A's custom template
    const orgBTemplates = await request(app)
      .get("/api/dashboard/templates")
      .set("x-test-user", orgBAdmin);
    expect(orgBTemplates.status).toBe(200);
    expect(
      orgBTemplates.body.templates.some((t: { id: string }) => t.id === orgATemplateId)
    ).toBe(false);

    const crossTemplatePatch = await request(app)
      .put(`/api/dashboard/templates/${orgATemplateId}`)
      .set("x-test-user", orgBAdmin)
      .send({ name: "Hijacked Template" });
    expect(crossTemplatePatch.status).toBe(404);

    // Org B cannot set dashboard grants for Org A's user
    const crossGrant = await request(app)
      .put(`/api/dashboard/grants/${orgAUserId}`)
      .set("x-test-user", orgBAdmin)
      .send({ overrides: [{ moduleKey, effect: "revoke" }] });
    expect(crossGrant.status).toBe(403);
    expect(crossGrant.body.code).toBe("FORBIDDEN_TENANT");
  });

  it("repairs orphaned org creators missing org_admin role in Postgres idempotently", async () => {
    const harness = createInMemoryPostgresHarness();
    cleanups.push(harness.close);

    const app = await createApp({
      databaseUrl: "postgres://test:test@127.0.0.1:5432/actionos_test",
      postgresDb: harness.pgDb,
      authVerifier: createTestAuthenticator(),
    });

    const founderHeader = "clerk_repair_founder|repair@example.org|Ray|Repair";
    const onboard = await request(app)
      .post("/api/onboarding/organization")
      .set("x-test-user", founderHeader)
      .send({
        organizationName: "Repair Test Org",
        facility: { name: "Repair HQ" },
      });
    expect(onboard.status).toBe(201);

    const userId: string = onboard.body.id;

    // Simulate legacy bug: downgrade founder's membership & facility assignment from org_admin to case_manager
    const [caseManagerRole] = await harness.pgDb
      .select({ id: roleDefinitions.id })
      .from(roleDefinitions)
      .where(eq(roleDefinitions.key, "case_manager"));
    expect(caseManagerRole?.id).toBeTruthy();

    const [membership] = await harness.pgDb
      .select({ id: organizationMemberships.id })
      .from(organizationMemberships)
      .where(eq(organizationMemberships.userId, userId));
    expect(membership?.id).toBeTruthy();

    await harness.pgDb
      .update(organizationMemberships)
      .set({ roleId: caseManagerRole.id })
      .where(eq(organizationMemberships.id, membership.id));

    await harness.pgDb
      .update(facilityAssignments)
      .set({ roleId: caseManagerRole.id })
      .where(eq(facilityAssignments.membershipId, membership.id));

    await harness.pgDb
      .delete(membershipRoles)
      .where(eq(membershipRoles.membershipId, membership.id));

    // Confirm founder is missing org_admin before repair
    const brokenSync = await request(app)
      .post("/api/auth/sync")
      .set("x-test-user", founderHeader);
    expect(brokenSync.status).toBe(200);
    expect(brokenSync.body.roles).not.toContain("org_admin");
    expect(brokenSync.body.capabilities).not.toContain("org:manage");

    // Dry run detects the orphan without mutating
    const dryRun = await repairOrphanedOrgAdminsWithStore(app.locals.tenantStore, {
      dryRun: true,
    });
    expect(dryRun.dryRun).toBe(true);
    expect(dryRun.repairedOrgs).toHaveLength(1);
    expect(dryRun.repairedOrgs[0].applied).toBe(false);

    // Apply restores org_admin
    const applied = await repairOrphanedOrgAdminsWithStore(app.locals.tenantStore, {
      dryRun: false,
    });
    expect(applied.dryRun).toBe(false);
    expect(applied.repairedOrgs).toHaveLength(1);
    expect(applied.repairedOrgs[0].applied).toBe(true);

    // Second run is an idempotent no-op
    const secondRun = await repairOrphanedOrgAdminsWithStore(app.locals.tenantStore, {
      dryRun: false,
    });
    expect(secondRun.repairedOrgs).toHaveLength(0);
    expect(secondRun.skippedAlreadyHasAdmin).toBe(1);

    // Founder now has org_admin + org:manage on /api/auth/sync
    const repairedSync = await request(app)
      .post("/api/auth/sync")
      .set("x-test-user", founderHeader);
    expect(repairedSync.status).toBe(200);
    expect(repairedSync.body.roles).toContain("org_admin");
    expect(repairedSync.body.capabilities).toContain("org:manage");

    // Sanity check role_definitions and users tables still have valid rows
    const [orgAdminRole] = await harness.pgDb
      .select({ id: roleDefinitions.id })
      .from(roleDefinitions)
      .where(eq(roleDefinitions.key, "org_admin"));
    expect(orgAdminRole?.id).toBeTruthy();

    const [userRow] = await harness.pgDb
      .select({ id: users.id })
      .from(users)
      .where(eq(users.id, userId));
    expect(userRow?.id).toBe(userId);
  });

  it("supports entitlement updates, layout reset, invite revocation, and honest 503 for unmigrated Phase 3 routes in Postgres mode", async () => {
    const harness = createInMemoryPostgresHarness();
    cleanups.push(harness.close);

    const app = await createApp({
      databaseUrl: "postgres://test:test@127.0.0.1:5432/actionos_test",
      postgresDb: harness.pgDb,
      authVerifier: createTestAuthenticator(),
    });

    const founderHeader = "clerk_pg_ops|ops@harbor.org|Linus|Ops";
    const onboard = await request(app)
      .post("/api/onboarding/organization")
      .set("x-test-user", founderHeader)
      .send({
        organizationName: "Ops Harbor",
        facility: { name: "Ops HQ" },
      });
    expect(onboard.status).toBe(201);

    // Toggle a non-admin module entitlement off and verify persistence
    const disableRes = await request(app)
      .put("/api/dashboard/entitlements")
      .set("x-test-user", founderHeader)
      .send({ entitlements: [{ moduleKey: "inventory", enabled: false }] });
    expect(disableRes.status).toBe(200);

    const dashAfterDisable = await request(app)
      .get("/api/dashboard/config")
      .set("x-test-user", founderHeader);
    expect(dashAfterDisable.status).toBe(200);
    expect(dashAfterDisable.body.authorizedModuleKeys).not.toContain("inventory");

    // Save + reset user layout
    const saveRes = await request(app)
      .put("/api/dashboard/layout")
      .set("x-test-user", founderHeader)
      .send({
        layout: [
          {
            moduleKey: dashAfterDisable.body.authorizedModuleKeys[0],
            visible: true,
            width: "full",
            order: 0,
          },
        ],
      });
    expect(saveRes.status).toBe(200);
    expect(saveRes.body.customized).toBe(true);

    const resetRes = await request(app)
      .delete("/api/dashboard/layout")
      .set("x-test-user", founderHeader);
    expect(resetRes.status).toBe(200);
    expect(resetRes.body.customized).toBe(false);

    // Create + revoke an invitation via Postgres
    const createInv = await request(app)
      .post("/api/invitations")
      .set("x-test-user", founderHeader)
      .send({ email: "temp@harbor.org", role: "outreach" });
    expect(createInv.status).toBe(201);
    const inviteId: string = createInv.body.invitation.id;

    const revokeInv = await request(app)
      .delete(`/api/invitations/${inviteId}`)
      .set("x-test-user", founderHeader);
    expect(revokeInv.status).toBe(200);

    // Unmigrated Phase 3 operational endpoint responds honestly with 503 STORAGE_NOT_MIGRATED instead of crashing
    const phase3Res = await request(app)
      .get("/api/clients")
      .set("x-test-user", founderHeader);
    expect(phase3Res.status).toBe(503);
    expect(phase3Res.body.code).toBe("STORAGE_NOT_MIGRATED");
  });
});

function createJwtOnlyVerifier(tokenToClerkId: Record<string, string>) {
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

describe("Shared Postgres cold-start bootstrap auth & PR #53 parity", () => {
  const cleanups: Array<() => void> = [];
  const origBootstrap = process.env.BOOTSTRAP_ADMIN_EMAILS;

  afterEach(() => {
    vi.restoreAllMocks();
    while (cleanups.length > 0) {
      cleanups.pop()?.();
    }
    if (origBootstrap === undefined) {
      delete process.env.BOOTSTRAP_ADMIN_EMAILS;
    } else {
      process.env.BOOTSTRAP_ADMIN_EMAILS = origBootstrap;
    }
  });

  it("hydrates a verified BOOTSTRAP_ADMIN_EMAILS admin on cold Postgres across parallel requests with deduplicated profile lookup and seeds core entitlements", async () => {
    process.env.BOOTSTRAP_ADMIN_EMAILS = "founder@actionos.org";
    const harness = createInMemoryPostgresHarness();
    cleanups.push(harness.close);

    const profileResolver = vi.fn<ClerkProfileResolver>(async (clerkUserId) => {
      await new Promise((resolve) => setTimeout(resolve, 15));
      return {
        clerkUserId,
        email: "founder@actionos.org",
        emailVerified: true,
        firstName: "Ryan",
        lastName: "Founder",
      };
    });

    const app = await createApp({
      databaseUrl: "postgres://test:test@127.0.0.1:5432/actionos_test",
      postgresDb: harness.pgDb,
      authVerifier: createJwtOnlyVerifier({ "founder-tok": "user_pg_founder" }),
      profileResolver,
    });

    expect(app.locals.storageBackend).toBe("postgres");
    expect(app.locals.db).toBeNull();

    const initialUsers = await harness.pgDb.select({ id: users.id }).from(users);
    expect(initialUsers).toHaveLength(0);

    const [dashRes, userDataRes, adminUsersRes, adminLocsRes] = await Promise.all([
      request(app)
        .get("/api/dashboard/config")
        .set("Authorization", "Bearer founder-tok")
        .set("X-Organization-Id", DEFAULT_POSTGRES_ORG_ID),
      request(app)
        .get("/api/auth/user-data")
        .set("Authorization", "Bearer founder-tok")
        .set("X-Organization-Id", DEFAULT_POSTGRES_ORG_ID),
      request(app)
        .get("/api/admin/users")
        .set("Authorization", "Bearer founder-tok")
        .set("X-Organization-Id", DEFAULT_POSTGRES_ORG_ID),
      request(app)
        .get("/api/admin/locations")
        .set("Authorization", "Bearer founder-tok")
        .set("X-Organization-Id", DEFAULT_POSTGRES_ORG_ID),
    ]);

    expect(dashRes.status).toBe(200);
    expect(dashRes.body.authorizedModules).toHaveLength(8);
    expect(userDataRes.status).toBe(200);
    expect(userDataRes.body.organization_id).toBe(DEFAULT_POSTGRES_ORG_ID);
    expect(userDataRes.body.roles).toContain("admin");
    expect(adminUsersRes.status).toBe(200);
    expect(adminLocsRes.status).toBe(200);

    // Concurrent cold-start requests must deduplicate into a single Clerk profile lookup
    expect(profileResolver).toHaveBeenCalledTimes(1);
    expect(profileResolver).toHaveBeenCalledWith("user_pg_founder");

    // Audit log records BOOTSTRAP_ADMIN_PROVISIONED in Postgres
    const auditRows = await harness.pgDb
      .select({
        action: auditLogs.action,
        organizationId: auditLogs.organizationId,
      })
      .from(auditLogs)
      .where(eq(auditLogs.action, "BOOTSTRAP_ADMIN_PROVISIONED"));
    expect(auditRows.length).toBeGreaterThanOrEqual(1);
    expect(auditRows[0]?.organizationId).toBe(DEFAULT_POSTGRES_ORG_ID);

    // Warm requests & Phase 3 operational stub succeed with zero extra Clerk profile lookups
    const warmRes = await request(app)
      .get("/api/invitations")
      .set("Authorization", "Bearer founder-tok")
      .set("X-Organization-Id", DEFAULT_POSTGRES_ORG_ID);
    expect(warmRes.status).toBe(200);

    const phase3Res = await request(app)
      .get("/api/clients")
      .set("Authorization", "Bearer founder-tok")
      .set("X-Organization-Id", DEFAULT_POSTGRES_ORG_ID);
    expect(phase3Res.status).toBe(503);
    expect(phase3Res.body.code).toBe("STORAGE_NOT_MIGRATED");

    expect(profileResolver).toHaveBeenCalledTimes(1);
  });

  it("stays strictly fail-closed on cold Postgres for unauthenticated, non-bootstrap, unverified, disabled, cross-tenant, and email-hijack requests", async () => {
    process.env.BOOTSTRAP_ADMIN_EMAILS = "founder@actionos.org,disabled-admin@actionos.org";
    const harness = createInMemoryPostgresHarness();
    cleanups.push(harness.close);

    const profileMap: Record<string, VerifiedClerkIdentity> = {
      user_pg_stranger: {
        clerkUserId: "user_pg_stranger",
        email: "stranger@example.org",
        emailVerified: true,
        firstName: "Random",
        lastName: "User",
      },
      user_pg_unverified: {
        clerkUserId: "user_pg_unverified",
        email: "founder@actionos.org",
        emailVerified: false,
        firstName: "Spoof",
        lastName: "Attempt",
      },
      user_pg_disabled: {
        clerkUserId: "user_pg_disabled",
        email: "disabled-admin@actionos.org",
        emailVerified: true,
        firstName: "Disabled",
        lastName: "Admin",
      },
      user_pg_founder: {
        clerkUserId: "user_pg_founder",
        email: "founder@actionos.org",
        emailVerified: true,
        firstName: "Real",
        lastName: "Founder",
      },
      user_pg_hijack: {
        clerkUserId: "user_pg_hijack",
        email: "founder@actionos.org",
        emailVerified: true,
        firstName: "Other",
        lastName: "ClerkAccount",
      },
    };

    const app = await createApp({
      databaseUrl: "postgres://test:test@127.0.0.1:5432/actionos_test",
      postgresDb: harness.pgDb,
      authVerifier: createJwtOnlyVerifier({
        "stranger-tok": "user_pg_stranger",
        "unverified-tok": "user_pg_unverified",
        "disabled-tok": "user_pg_disabled",
        "founder-tok": "user_pg_founder",
        "hijack-tok": "user_pg_hijack",
      }),
      profileResolver: async (clerkUserId) => profileMap[clerkUserId] ?? null,
    });

    // Seed disabled bootstrap admin row in Postgres
    await harness.pgDb.insert(users).values({
      clerkUserId: "user_pg_disabled",
      email: "disabled-admin@actionos.org",
      firstName: "Disabled",
      lastName: "Admin",
      status: "Disabled",
    });

    // 1. Unauthenticated -> 401
    const unauthRes = await request(app).get("/api/dashboard/config");
    expect(unauthRes.status).toBe(401);
    expect(unauthRes.body.code).toBe("UNAUTHENTICATED");

    // 2. Non-bootstrap stranger -> 403 ACCESS_NOT_PROVISIONED + needsOnboarding
    const strangerRes = await request(app)
      .get("/api/dashboard/config")
      .set("Authorization", "Bearer stranger-tok");
    expect(strangerRes.status).toBe(403);
    expect(strangerRes.body.code).toBe("ACCESS_NOT_PROVISIONED");
    expect(strangerRes.body.needsOnboarding).toBe(true);

    // 3. Unverified email matching BOOTSTRAP_ADMIN_EMAILS -> 403 ACCESS_NOT_PROVISIONED
    const unverifiedRes = await request(app)
      .get("/api/dashboard/config")
      .set("Authorization", "Bearer unverified-tok");
    expect(unverifiedRes.status).toBe(403);
    expect(unverifiedRes.body.code).toBe("ACCESS_NOT_PROVISIONED");
    expect(unverifiedRes.body.needsOnboarding).toBe(true);

    // 4. Disabled bootstrap admin -> 403 ACCOUNT_DISABLED (never re-enabled)
    const disabledRes = await request(app)
      .get("/api/dashboard/config")
      .set("Authorization", "Bearer disabled-tok");
    expect(disabledRes.status).toBe(403);
    expect(disabledRes.body.code).toBe("ACCOUNT_DISABLED");

    // 5. Real verified founder hydrates cleanly, but cross-tenant header is rejected
    const crossOrgRes = await request(app)
      .get("/api/dashboard/config")
      .set("Authorization", "Bearer founder-tok")
      .set("X-Organization-Id", "00000000-0000-4000-8000-000000000099");
    expect(crossOrgRes.status).toBe(403);
    expect(crossOrgRes.body.code).toBe("FORBIDDEN_TENANT");

    // 6. Different real Clerk user claiming founder's email cannot hijack the account
    const hijackRes = await request(app)
      .get("/api/dashboard/config")
      .set("Authorization", "Bearer hijack-tok");
    expect(hijackRes.status).toBe(403);
    expect(hijackRes.body.code).toBe("ACCESS_NOT_PROVISIONED");
  });

  it("returns 502 AUTH_PROVIDER_ERROR if lazy Clerk profile lookup fails on cold Postgres miss", async () => {
    process.env.BOOTSTRAP_ADMIN_EMAILS = "founder@actionos.org";
    const harness = createInMemoryPostgresHarness();
    cleanups.push(harness.close);

    const app = await createApp({
      databaseUrl: "postgres://test:test@127.0.0.1:5432/actionos_test",
      postgresDb: harness.pgDb,
      authVerifier: createJwtOnlyVerifier({ "founder-tok": "user_pg_founder" }),
      profileResolver: async () => {
        throw new Error("Clerk API timeout");
      },
    });

    const res = await request(app)
      .get("/api/dashboard/config")
      .set("Authorization", "Bearer founder-tok");
    expect(res.status).toBe(502);
    expect(res.body.code).toBe("AUTH_PROVIDER_ERROR");
  });

  it("resolves a pre-provisioned placeholder user in Postgres via verified email on non-sync routes", async () => {
    delete process.env.BOOTSTRAP_ADMIN_EMAILS;
    const harness = createInMemoryPostgresHarness();
    cleanups.push(harness.close);

    const orgId = "11111111-1111-4111-8111-111111111111";
    const facilityId = "22222222-2222-4222-8222-222222222222";
    const placeholderUserId = "33333333-3333-4333-8333-333333333333";
    const membershipId = "44444444-4444-4444-8444-444444444444";

    const [caseManagerRole] = await harness.pgDb
      .select({ id: roleDefinitions.id })
      .from(roleDefinitions)
      .where(eq(roleDefinitions.key, "case_manager"))
      .limit(1);
    expect(caseManagerRole).toBeDefined();

    await harness.pgDb.insert(organizations).values({
      id: orgId,
      name: "Harbor Shelter",
      slug: "harbor-shelter",
      status: "active",
      planTier: "free_full_access",
      subscriptionStatus: "active",
      timezone: "UTC",
    });
    await harness.pgDb.insert(facilities).values({
      id: facilityId,
      organizationId: orgId,
      name: "Harbor Main",
      facilityType: "Shelter",
      status: "active",
    });
    await harness.pgDb.insert(users).values({
      id: placeholderUserId,
      clerkUserId: null,
      email: "case.worker@harbor.org",
      firstName: "Sam",
      lastName: "Worker",
      status: "Active",
    });
    await harness.pgDb.insert(organizationMemberships).values({
      id: membershipId,
      organizationId: orgId,
      userId: placeholderUserId,
      roleId: caseManagerRole.id,
      status: "active",
    });
    await harness.pgDb.insert(membershipRoles).values({
      organizationId: orgId,
      membershipId,
      roleId: caseManagerRole.id,
    });
    await harness.pgDb.insert(facilityAssignments).values({
      organizationId: orgId,
      membershipId,
      facilityId,
      roleId: caseManagerRole.id,
      isPrimary: true,
    });

    const app = await createApp({
      databaseUrl: "postgres://test:test@127.0.0.1:5432/actionos_test",
      postgresDb: harness.pgDb,
      authVerifier: createJwtOnlyVerifier({ "staff-tok": "user_pg_staff_new" }),
      profileResolver: async (clerkUserId) => ({
        clerkUserId,
        email: "case.worker@harbor.org",
        emailVerified: true,
        firstName: "Sam",
        lastName: "Worker",
      }),
    });

    const res = await request(app)
      .get("/api/auth/user-data")
      .set("Authorization", "Bearer staff-tok")
      .set("X-Organization-Id", orgId);

    expect(res.status).toBe(200);
    expect(res.body.organization_id).toBe(orgId);
    expect(res.body.roles).toContain("case_manager");
  });

  it("handles concurrent POST /api/auth/sync safely on empty Postgres and seeds all 8 core modules", async () => {
    process.env.BOOTSTRAP_ADMIN_EMAILS = "founder@actionos.org";
    const harness = createInMemoryPostgresHarness();
    cleanups.push(harness.close);

    const app = await createApp({
      databaseUrl: "postgres://test:test@127.0.0.1:5432/actionos_test",
      postgresDb: harness.pgDb,
      authVerifier: createTokenAuthVerifier({
        "founder-sync-tok": {
          clerkUserId: "user_pg_founder_concurrent",
          email: "founder@actionos.org",
          emailVerified: true,
          firstName: "Ryan",
          lastName: "Founder",
        },
      }),
    });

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

    const storedUsers = await harness.pgDb
      .select({ id: users.id })
      .from(users)
      .where(eq(users.clerkUserId, "user_pg_founder_concurrent"));
    expect(storedUsers).toHaveLength(1);

    const dashRes = await request(app)
      .get("/api/dashboard/config")
      .set("Authorization", "Bearer founder-sync-tok")
      .set("X-Organization-Id", DEFAULT_POSTGRES_ORG_ID);
    expect(dashRes.status).toBe(200);
    expect(dashRes.body.authorizedModules).toHaveLength(8);
  });

  it("returns 503 DATABASE_UNREACHABLE instead of falling back to SQLite if Postgres drops during cold requireTenant", async () => {
    process.env.BOOTSTRAP_ADMIN_EMAILS = "founder@actionos.org";
    const harness = createInMemoryPostgresHarness();
    cleanups.push(harness.close);

    const app = await createApp({
      databaseUrl: "postgres://test:test@127.0.0.1:5432/actionos_test",
      postgresDb: harness.pgDb,
      authVerifier: createJwtOnlyVerifier({ "founder-tok": "user_pg_founder" }),
      profileResolver: async (clerkUserId) => ({
        clerkUserId,
        email: "founder@actionos.org",
        emailVerified: true,
        firstName: "Ryan",
        lastName: "Founder",
      }),
    });

    harness.pool.setUnreachable(true);

    const res = await request(app)
      .get("/api/dashboard/config")
      .set("Authorization", "Bearer founder-tok");
    expect(res.status).toBe(503);
    expect(res.body.code).toBe("DATABASE_UNREACHABLE");
  });
});
