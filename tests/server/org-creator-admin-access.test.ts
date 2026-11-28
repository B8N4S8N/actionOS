import crypto from "crypto";
import type Database from "better-sqlite3";
import type express from "express";
import request from "supertest";
import { afterEach, describe, expect, it } from "vitest";
import { createApp } from "../../server/app";
import {
  CORE_WORKSPACE_MODULE_KEYS,
  DEFAULT_ORG_ID,
  initDatabase,
} from "../../server/db/sqlite";
import { ALL_STAFF_CAPABILITIES } from "../../server/middleware/auth";
import { createEmailService } from "../../server/services/email";
import { repairOrphanedOrgAdmins } from "../../server/services/org-admin-repair";
import { createTokenAuthVerifier } from "../helpers/test-auth";

describe("Org creator org_admin provisioning and dashboard access", () => {
  const openDbs: Database.Database[] = [];

  afterEach(() => {
    while (openDbs.length > 0) {
      openDbs.pop()?.close();
    }
  });

  const founderIdentity = {
    clerkUserId: "user_org_founder_1",
    email: "founder@newagency.org",
    emailVerified: true,
    firstName: "Morgan",
    lastName: "Founder",
  };

  const secondFounderIdentity = {
    clerkUserId: "user_org_founder_2",
    email: "founder@otheragency.org",
    emailVerified: true,
    firstName: "Jordan",
    lastName: "Other",
  };

  const invitedCaseManagerIdentity = {
    clerkUserId: "user_invited_cm_1",
    email: "cm@newagency.org",
    emailVerified: true,
    firstName: "Taylor",
    lastName: "Caseworker",
  };

  const invitedResidentIdentity = {
    clerkUserId: "user_invited_res_1",
    email: "resident@newagency.org",
    emailVerified: true,
    firstName: "Riley",
    lastName: "Resident",
  };

  const authVerifier = createTokenAuthVerifier({
    "tok-founder": founderIdentity,
    "tok-founder-2": secondFounderIdentity,
    "tok-cm": invitedCaseManagerIdentity,
    "tok-resident": invitedResidentIdentity,
  });

  async function buildTestApp(seedDefaults: boolean): Promise<{
    app: express.Express;
    db: Database.Database;
  }> {
    const app = await createApp({
      dbPath: ":memory:",
      seedDefaults,
      enableVite: false,
      serveStatic: false,
      authVerifier,
    });
    app.locals.emailService = createEmailService({ resendApiKey: null, smtpHost: null });
    const db = app.locals.db as Database.Database;
    openDbs.push(db);
    return { app, db };
  }

  it("grants org creator full org_admin access even when DB starts with seedDefaults: false", async () => {
    const { app } = await buildTestApp(false);

    const createRes = await request(app)
      .post("/api/onboarding/organization")
      .set("Authorization", "Bearer tok-founder")
      .send({
        organizationName: "Sunrise Community Aid",
        organizationType: "Emergency Shelter & Housing",
        timezone: "America/Los_Angeles",
        facility: {
          name: "Sunrise Main Shelter",
          address: "500 Sunrise Blvd",
          type: "Shelter",
        },
        selectedModules: ["inventory", "facilities", "operations"],
      });

    expect(createRes.status).toBe(201);
    expect(createRes.body.roles).toContain("org_admin");
    expect(createRes.body.capabilities).toEqual(
      expect.arrayContaining([...ALL_STAFF_CAPABILITIES])
    );
    expect(createRes.body.entitlements).toEqual(
      expect.arrayContaining([...CORE_WORKSPACE_MODULE_KEYS])
    );

    const orgId = createRes.body.organization_id as string;
    const facilityId = createRes.body.facility.id as string;

    const endpoints = [
      `/api/auth/user-data`,
      `/api/dashboard/config`,
      `/api/occupancy?site_id=${encodeURIComponent(facilityId)}`,
      `/api/incidents?site_id=${encodeURIComponent(facilityId)}`,
      `/api/logs?site_id=${encodeURIComponent(facilityId)}`,
      `/api/tasks?site_id=${encodeURIComponent(facilityId)}`,
      `/api/admin/users`,
      `/api/admin/locations`,
      `/api/admin/audit-logs`,
      `/api/invitations`,
    ];

    for (const url of endpoints) {
      const res = await request(app)
        .get(url)
        .set("Authorization", "Bearer tok-founder")
        .set("X-Organization-Id", orgId);

      expect(
        res.status,
        `Expected 200 for ${url}, got ${res.status}: ${JSON.stringify(res.body)}`
      ).toBe(200);
    }
  });

  it("grants org creator full org_admin dashboard entitlements and capabilities, while invitees get only their assigned role", async () => {
    const { app } = await buildTestApp(true);

    const createRes = await request(app)
      .post("/api/onboarding/organization")
      .set("Authorization", "Bearer tok-founder")
      .send({
        organizationName: "Cascade Relief Network",
        facility: { name: "Cascade Hub", type: "Shelter" },
        initialInvites: [
          { email: "cm@newagency.org", role: "case_manager" },
          { email: "resident@newagency.org", role: "resident" },
        ],
      });

    expect(createRes.status).toBe(201);
    expect(createRes.body.roles).toContain("org_admin");
    expect(createRes.body.capabilities).toEqual(
      expect.arrayContaining([...ALL_STAFF_CAPABILITIES])
    );
    expect(createRes.body.entitlements).toEqual(
      expect.arrayContaining([...CORE_WORKSPACE_MODULE_KEYS])
    );

    const orgId = createRes.body.organization_id as string;
    const facilityId = createRes.body.facility.id as string;

    const founderConfigRes = await request(app)
      .get("/api/dashboard/config")
      .set("Authorization", "Bearer tok-founder")
      .set("X-Organization-Id", orgId);
    expect(founderConfigRes.status).toBe(200);
    expect(founderConfigRes.body.roles).toContain("org_admin");
    expect(founderConfigRes.body.canManageTemplates).toBe(true);
    expect(founderConfigRes.body.canManageGrants).toBe(true);
    expect(founderConfigRes.body.canManageEntitlements).toBe(true);
    expect(founderConfigRes.body.authorizedModuleKeys).toEqual(
      expect.arrayContaining([
        "overview",
        "inventory",
        "facilities",
        "case-management",
        "outreach",
        "incidents",
        "hr",
        "admin",
      ])
    );

    for (const url of [
      `/api/occupancy?site_id=${encodeURIComponent(facilityId)}`,
      `/api/incidents?site_id=${encodeURIComponent(facilityId)}`,
      `/api/logs?site_id=${encodeURIComponent(facilityId)}`,
      `/api/tasks?site_id=${encodeURIComponent(facilityId)}`,
      `/api/admin/users`,
      `/api/admin/locations`,
    ]) {
      const res = await request(app)
        .get(url)
        .set("Authorization", "Bearer tok-founder")
        .set("X-Organization-Id", orgId);
      expect(res.status, `Expected 200 for ${url}`).toBe(200);
    }

    // Second user accepts case_manager invite — must NOT get org_admin or admin
    const cmInvite = (
      createRes.body.invitations as Array<{ email: string; inviteUrl: string }>
    ).find((inv) => inv.email === "cm@newagency.org");
    expect(cmInvite).toBeDefined();
    const cmToken = cmInvite!.inviteUrl.split("/invite/")[1];

    const cmAcceptRes = await request(app)
      .post("/api/invitations/accept")
      .set("Authorization", "Bearer tok-cm")
      .send({ token: cmToken });

    expect(cmAcceptRes.status).toBe(200);
    expect(cmAcceptRes.body.organization_id).toBe(orgId);
    expect(cmAcceptRes.body.roles).toEqual(["case_manager"]);
    expect(cmAcceptRes.body.roles).not.toContain("org_admin");
    expect(cmAcceptRes.body.roles).not.toContain("admin");
    expect(cmAcceptRes.body.capabilities).not.toContain("org:manage");
    expect(cmAcceptRes.body.capabilities).not.toContain("users:write");

    const cmAdminUsersRes = await request(app)
      .get("/api/admin/users")
      .set("Authorization", "Bearer tok-cm")
      .set("X-Organization-Id", orgId);
    expect(cmAdminUsersRes.status).toBe(403);
    expect(cmAdminUsersRes.body.code).toBe("FORBIDDEN_CAPABILITY");

    const cmConfigRes = await request(app)
      .get("/api/dashboard/config")
      .set("Authorization", "Bearer tok-cm")
      .set("X-Organization-Id", orgId);
    expect(cmConfigRes.status).toBe(200);
    expect(cmConfigRes.body.canManageTemplates).toBe(false);
    expect(cmConfigRes.body.canManageGrants).toBe(false);
    expect(cmConfigRes.body.canManageEntitlements).toBe(false);
    expect(cmConfigRes.body.authorizedModuleKeys).not.toContain("admin");

    // Third user accepts resident invite — strictly isolated from staff & admin
    const resInvite = (
      createRes.body.invitations as Array<{ email: string; inviteUrl: string }>
    ).find((inv) => inv.email === "resident@newagency.org");
    expect(resInvite).toBeDefined();
    const resToken = resInvite!.inviteUrl.split("/invite/")[1];

    const resAcceptRes = await request(app)
      .post("/api/invitations/accept")
      .set("Authorization", "Bearer tok-resident")
      .send({ token: resToken });

    expect(resAcceptRes.status).toBe(200);
    expect(resAcceptRes.body.roles).toEqual(["resident"]);
    expect(resAcceptRes.body.capabilities).toEqual(["resident:self"]);

    const resDashboardRes = await request(app)
      .get("/api/dashboard/config")
      .set("Authorization", "Bearer tok-resident")
      .set("X-Organization-Id", orgId);
    expect(resDashboardRes.status).toBe(403);

    const resOccupancyRes = await request(app)
      .get(`/api/occupancy?site_id=${encodeURIComponent(facilityId)}`)
      .set("Authorization", "Bearer tok-resident")
      .set("X-Organization-Id", orgId);
    expect(resOccupancyRes.status).toBe(403);
  });

  it("preserves strict cross-tenant isolation between two newly onboarded org_admins", async () => {
    const { app } = await buildTestApp(false);

    const orgARes = await request(app)
      .post("/api/onboarding/organization")
      .set("Authorization", "Bearer tok-founder")
      .send({
        organizationName: "Northside Shelter",
        facility: { name: "Northside Main", type: "Shelter" },
      });
    expect(orgARes.status).toBe(201);

    const orgBRes = await request(app)
      .post("/api/onboarding/organization")
      .set("Authorization", "Bearer tok-founder-2")
      .send({
        organizationName: "Southside Shelter",
        facility: { name: "Southside Main", type: "Shelter" },
      });
    expect(orgBRes.status).toBe(201);

    const crossTenantRes = await request(app)
      .get("/api/admin/users")
      .set("Authorization", "Bearer tok-founder")
      .set("X-Organization-Id", orgBRes.body.organization_id);

    expect(crossTenantRes.status).toBe(403);
    expect(crossTenantRes.body.code).toBe("FORBIDDEN_TENANT");
  });

  it("recovers cleanly if an existing user row has no valid role assignments yet", async () => {
    const { app, db } = await buildTestApp(true);

    // Pre-existing user record with no User_Access rows
    db.prepare(
      "INSERT INTO Users (id, organization_id, email, firstName, lastName, status) VALUES (?, ?, ?, ?, ?, 'Pending')"
    ).run(
      founderIdentity.clerkUserId,
      DEFAULT_ORG_ID,
      founderIdentity.email,
      founderIdentity.firstName,
      founderIdentity.lastName
    );

    const res = await request(app)
      .post("/api/onboarding/organization")
      .set("Authorization", "Bearer tok-founder")
      .send({
        organizationName: "Fresh Start Aid",
        facility: { name: "Fresh Start Hub", type: "Shelter" },
      });

    expect(res.status).toBe(201);
    expect(res.body.roles).toContain("org_admin");
    expect(res.body.capabilities).toContain("org:manage");
  });
});

describe("repairOrphanedOrgAdmins safe idempotent migration helper", () => {
  const openDbs: Database.Database[] = [];

  afterEach(() => {
    while (openDbs.length > 0) {
      openDbs.pop()?.close();
    }
  });

  it("promotes only the founding owner of an org with zero admins, supports dry-run, and is idempotent", () => {
    const db = initDatabase({ dbPath: ":memory:", seedDefaults: true });
    openDbs.push(db);

    const orphanedOrgId = crypto.randomUUID();
    const orphanedFacId = crypto.randomUUID();
    db.prepare(
      "INSERT INTO Organizations (id, name, slug, status, plan_tier, subscription_status, created_by) VALUES (?, ?, ?, 'active', 'free_full_access', 'active', ?)"
    ).run(orphanedOrgId, "Orphaned Aid", "orphaned-aid", "user_owner_orphaned");
    db.prepare(
      "INSERT INTO Locations (id, organization_id, name, type) VALUES (?, ?, ?, 'Shelter')"
    ).run(orphanedFacId, orphanedOrgId, "Main Site");
    db.prepare(
      "INSERT INTO Users (id, organization_id, email, firstName, lastName, status) VALUES (?, ?, ?, 'Owner', 'One', 'Active')"
    ).run("user_owner_orphaned", orphanedOrgId, "owner@orphaned.org");

    // Dry run identifies candidate without mutating DB
    const preview = repairOrphanedOrgAdmins(db, { dryRun: true });
    expect(preview.dryRun).toBe(true);
    expect(preview.repairedOrgs).toHaveLength(1);
    expect(preview.repairedOrgs[0]).toMatchObject({
      organizationId: orphanedOrgId,
      userId: "user_owner_orphaned",
      assignedRole: "org_admin",
      selectionReason: "created_by",
      applied: false,
    });

    const beforeCount = (
      db
        .prepare("SELECT COUNT(*) as count FROM User_Access WHERE user_id = ?")
        .get("user_owner_orphaned") as { count: number }
    ).count;
    expect(beforeCount).toBe(0);

    // Apply repair
    const applied = repairOrphanedOrgAdmins(db, { dryRun: false });
    expect(applied.repairedOrgs).toHaveLength(1);
    expect(applied.repairedOrgs[0].applied).toBe(true);
    expect(applied.repairedOrgs[0].entitlementsRestored).toBe(
      CORE_WORKSPACE_MODULE_KEYS.length
    );

    const accessRow = db
      .prepare(
        "SELECT role_id, location_id, organization_id FROM User_Access WHERE user_id = ?"
      )
      .get("user_owner_orphaned") as
      | { role_id: string; location_id: string; organization_id: string }
      | undefined;
    expect(accessRow).toEqual({
      role_id: "org_admin",
      location_id: orphanedFacId,
      organization_id: orphanedOrgId,
    });

    const auditRow = db
      .prepare(
        "SELECT action, organization_id, resource_id FROM Audit_Logs WHERE action = 'ORG_ADMIN_REPAIRED' AND organization_id = ?"
      )
      .get(orphanedOrgId) as
      | { action: string; organization_id: string; resource_id: string }
      | undefined;
    expect(auditRow).toMatchObject({
      action: "ORG_ADMIN_REPAIRED",
      organization_id: orphanedOrgId,
      resource_id: "user_owner_orphaned",
    });

    // Idempotent second run changes nothing
    const secondRun = repairOrphanedOrgAdmins(db, { dryRun: false });
    expect(secondRun.repairedOrgs).toHaveLength(0);
    expect(secondRun.skippedAlreadyHasAdmin).toBe(1);
  });

  it("never promotes residents, invited members, disabled users, orgs that already have an admin, or DEFAULT_ORG_ID", () => {
    const db = initDatabase({ dbPath: ":memory:", seedDefaults: true });
    openDbs.push(db);

    // 1. DEFAULT_ORG_ID with a non-admin user must be untouched by default
    db.prepare(
      "INSERT INTO Users (id, organization_id, email, status) VALUES ('user_default_staff', ?, 'staff@default.org', 'Active')"
    ).run(DEFAULT_ORG_ID);

    // 2. Org that already has a legacy `admin` must be untouched
    const healthyOrgId = crypto.randomUUID();
    const healthyFacId = crypto.randomUUID();
    db.prepare(
      "INSERT INTO Organizations (id, name, slug, status, plan_tier, subscription_status) VALUES (?, 'Healthy Org', 'healthy-org', 'active', 'free_full_access', 'active')"
    ).run(healthyOrgId);
    db.prepare(
      "INSERT INTO Locations (id, organization_id, name, type) VALUES (?, ?, 'Healthy Site', 'Shelter')"
    ).run(healthyFacId, healthyOrgId);
    db.prepare(
      "INSERT INTO Users (id, organization_id, email, status) VALUES ('user_healthy_admin', ?, 'admin@healthy.org', 'Active')"
    ).run(healthyOrgId);
    db.prepare(
      "INSERT INTO User_Access (user_id, role_id, location_id, organization_id) VALUES ('user_healthy_admin', 'admin', ?, ?)"
    ).run(healthyFacId, healthyOrgId);

    // 3. Org containing only a resident, a disabled user, and an accepted invitee must NOT promote anyone
    const restrictedOrgId = crypto.randomUUID();
    const restrictedFacId = crypto.randomUUID();
    db.prepare(
      "INSERT INTO Organizations (id, name, slug, status, plan_tier, subscription_status) VALUES (?, 'Restricted Org', 'restricted-org', 'active', 'free_full_access', 'active')"
    ).run(restrictedOrgId);
    db.prepare(
      "INSERT INTO Locations (id, organization_id, name, type) VALUES (?, ?, 'Restricted Site', 'Shelter')"
    ).run(restrictedFacId, restrictedOrgId);
    db.prepare(
      "INSERT INTO Users (id, organization_id, email, status) VALUES ('user_only_resident', ?, 'res@restricted.org', 'Active')"
    ).run(restrictedOrgId);
    db.prepare(
      "INSERT INTO User_Access (user_id, role_id, location_id, organization_id) VALUES ('user_only_resident', 'resident', ?, ?)"
    ).run(restrictedFacId, restrictedOrgId);
    db.prepare(
      "INSERT INTO Users (id, organization_id, email, status) VALUES ('user_disabled_owner', ?, 'disabled@restricted.org', 'Disabled')"
    ).run(restrictedOrgId);
    db.prepare(
      "INSERT INTO Users (id, organization_id, email, status) VALUES ('user_invited_only', ?, 'invited@restricted.org', 'Active')"
    ).run(restrictedOrgId);
    db.prepare(
      "INSERT INTO Organization_Invitations (id, organization_id, email, role, facility_ids, token_hash, status, expires_at) VALUES (?, ?, 'invited@restricted.org', 'case_manager', '[]', 'hash_123', 'accepted', datetime('now', '+7 days'))"
    ).run(crypto.randomUUID(), restrictedOrgId);

    const result = repairOrphanedOrgAdmins(db, { dryRun: false });
    expect(result.repairedOrgs).toHaveLength(0);
    expect(result.skippedAlreadyHasAdmin).toBe(1);
    expect(result.skippedNoEligibleOwner).toBe(1);

    // Verify none of the restricted or default users received admin roles
    const promoted = db
      .prepare("SELECT user_id FROM User_Access WHERE role_id = 'org_admin'")
      .all() as Array<{ user_id: string }>;
    expect(promoted).toHaveLength(0);
  });
});
