import type Database from "better-sqlite3";
import request from "supertest";
import { afterEach, describe, expect, it } from "vitest";
import { createApp } from "../../server";
import { DEFAULT_ORG_ID } from "../../server/db/sqlite";
import { createTokenAuthVerifier, seedUserWithAccess } from "../helpers/test-auth";

const ORG_A = DEFAULT_ORG_ID;
const ORG_B = "00000000-0000-4000-8000-000000000022";

const IDENTITIES = {
  "orgA-admin": {
    clerkUserId: "user_dash_orgA_admin",
    email: "admin@orga.org",
    emailVerified: true,
    firstName: "Avery",
    lastName: "Admin",
  },
  "orgA-cm": {
    clerkUserId: "user_dash_orgA_cm",
    email: "cm@orga.org",
    emailVerified: true,
    firstName: "Casey",
    lastName: "Manager",
  },
  "orgA-outreach": {
    clerkUserId: "user_dash_orgA_outreach",
    email: "outreach@orga.org",
    emailVerified: true,
    firstName: "Owen",
    lastName: "Outreach",
  },
  "orgA-resident": {
    clerkUserId: "user_dash_orgA_resident",
    email: "resident@orga.org",
    emailVerified: true,
    firstName: "Riley",
    lastName: "Resident",
  },
  "orgB-admin": {
    clerkUserId: "user_dash_orgB_admin",
    email: "admin@orgb.org",
    emailVerified: true,
    firstName: "Morgan",
    lastName: "OrgB",
  },
  "orgB-cm": {
    clerkUserId: "user_dash_orgB_cm",
    email: "cm@orgb.org",
    emailVerified: true,
    firstName: "Jordan",
    lastName: "OrgB",
  },
};

async function setupTestServer(openDbs: Database.Database[]) {
  const app = await createApp({
    dbPath: ":memory:",
    databaseUrl: null,
    enableVite: false,
    serveStatic: false,
    authVerifier: createTokenAuthVerifier(IDENTITIES),
  });
  const db = app.locals.db as Database.Database;
  openDbs.push(db);

  db.prepare(
    `INSERT OR IGNORE INTO Organizations (id, name, slug, plan_tier)
     VALUES (?, 'Org B Shelter', 'org-b-shelter', 'free_full_access')`
  ).run(ORG_B);

  db.prepare(
    `INSERT OR IGNORE INTO Locations (id, organization_id, name, address, type)
     VALUES ('loc_b1', ?, 'Org B Site', '200 Beta St', 'Shelter')`
  ).run(ORG_B);

  seedUserWithAccess(db, {
    id: IDENTITIES["orgA-admin"].clerkUserId,
    email: IDENTITIES["orgA-admin"].email,
    firstName: "Avery",
    lastName: "Admin",
    organizationId: ORG_A,
    roleId: "admin",
    locationId: "loc1",
  });

  seedUserWithAccess(db, {
    id: IDENTITIES["orgA-cm"].clerkUserId,
    email: IDENTITIES["orgA-cm"].email,
    firstName: "Casey",
    lastName: "Manager",
    organizationId: ORG_A,
    roleId: "case_manager",
    locationId: "loc1",
  });

  seedUserWithAccess(db, {
    id: IDENTITIES["orgA-outreach"].clerkUserId,
    email: IDENTITIES["orgA-outreach"].email,
    firstName: "Owen",
    lastName: "Outreach",
    organizationId: ORG_A,
    roleId: "outreach",
    locationId: "loc1",
  });

  seedUserWithAccess(db, {
    id: IDENTITIES["orgA-resident"].clerkUserId,
    email: IDENTITIES["orgA-resident"].email,
    firstName: "Riley",
    lastName: "Resident",
    organizationId: ORG_A,
    roleId: "resident",
    locationId: "loc1",
  });

  seedUserWithAccess(db, {
    id: IDENTITIES["orgB-admin"].clerkUserId,
    email: IDENTITIES["orgB-admin"].email,
    firstName: "Morgan",
    lastName: "OrgB",
    organizationId: ORG_B,
    roleId: "admin",
    locationId: "loc_b1",
  });

  seedUserWithAccess(db, {
    id: IDENTITIES["orgB-cm"].clerkUserId,
    email: IDENTITIES["orgB-cm"].email,
    firstName: "Jordan",
    lastName: "OrgB",
    organizationId: ORG_B,
    roleId: "case_manager",
    locationId: "loc_b1",
  });

  return { app, db };
}

describe("WS-3A Unified Staff Dashboard API (Compose, Grants, Customize)", () => {
  const openDbs: Database.Database[] = [];

  afterEach(() => {
    while (openDbs.length > 0) {
      openDbs.pop()?.close();
    }
  });

  it("rejects unauthenticated requests with 401 and resident accounts with 403", async () => {
    const { app } = await setupTestServer(openDbs);

    const unauthRes = await request(app).get("/api/dashboard/config");
    expect(unauthRes.status).toBe(401);

    const residentConfig = await request(app)
      .get("/api/dashboard/config")
      .set("Authorization", "Bearer orgA-resident");
    expect(residentConfig.status).toBe(403);
    expect(residentConfig.body.code).toBe("FORBIDDEN_STAFF_ONLY");

    const residentLayout = await request(app)
      .put("/api/dashboard/layout")
      .set("Authorization", "Bearer orgA-resident")
      .send({
        layout: [{ moduleKey: "overview", visible: true, width: "full", order: 0 }],
      });
    expect(residentLayout.status).toBe(403);
  });

  it("computes authorizedModules strictly on the server from plan entitlements and role capabilities", async () => {
    const { app } = await setupTestServer(openDbs);

    const adminRes = await request(app)
      .get("/api/dashboard/config")
      .set("Authorization", "Bearer orgA-admin");
    expect(adminRes.status).toBe(200);
    expect(adminRes.body.canManageTemplates).toBe(true);
    expect(adminRes.body.canManageGrants).toBe(true);
    expect(adminRes.body.canManageEntitlements).toBe(true);

    const adminKeys = adminRes.body.authorizedModules.map((m: { key: string }) => m.key);
    expect(adminKeys).toEqual(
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

    const cmRes = await request(app)
      .get("/api/dashboard/config")
      .set("Authorization", "Bearer orgA-cm");
    expect(cmRes.status).toBe(200);
    expect(cmRes.body.canManageTemplates).toBe(false);
    expect(cmRes.body.canManageGrants).toBe(false);
    expect(cmRes.body.availableTemplates).toEqual([]);

    const cmKeys = cmRes.body.authorizedModules.map((m: { key: string }) => m.key);
    expect(cmKeys).toContain("overview");
    expect(cmKeys).toContain("case-management");
    expect(cmKeys).toContain("incidents");
    expect(cmKeys).not.toContain("admin");
    expect(cmKeys).not.toContain("hr");
  });

  it("enforces 403 MODULE_NOT_AUTHORIZED when a user submits an unauthorized module in layout save", async () => {
    const { app } = await setupTestServer(openDbs);

    const attempt = await request(app)
      .put("/api/dashboard/layout")
      .set("Authorization", "Bearer orgA-cm")
      .send({
        layout: [
          { moduleKey: "overview", visible: true, width: "full", order: 0 },
          { moduleKey: "admin", visible: true, width: "full", order: 1 },
        ],
      });

    expect(attempt.status).toBe(403);
    expect(attempt.body.code).toBe("MODULE_NOT_AUTHORIZED");
    expect(attempt.body.unauthorizedModules).toEqual(["admin"]);
  });

  it("saves, persists, and resets per-user layout cleanly", async () => {
    const { app } = await setupTestServer(openDbs);

    const saveRes = await request(app)
      .put("/api/dashboard/layout")
      .set("Authorization", "Bearer orgA-cm")
      .send({
        layout: [
          { moduleKey: "case-management", visible: true, width: "full", order: 0 },
          { moduleKey: "incidents", visible: true, width: "half", order: 1 },
          { moduleKey: "overview", visible: false, width: "half", order: 2 },
        ],
      });

    expect(saveRes.status).toBe(200);
    expect(saveRes.body.customized).toBe(true);
    expect(saveRes.body.layout[0]).toMatchObject({
      moduleKey: "case-management",
      visible: true,
      width: "full",
      order: 0,
    });

    const reloaded = await request(app)
      .get("/api/dashboard/config")
      .set("Authorization", "Bearer orgA-cm");
    expect(reloaded.status).toBe(200);
    expect(reloaded.body.customized).toBe(true);
    expect(reloaded.body.layout.map((i: { moduleKey: string }) => i.moduleKey).slice(0, 3)).toEqual([
      "case-management",
      "incidents",
      "overview",
    ]);

    const resetRes = await request(app)
      .delete("/api/dashboard/layout")
      .set("Authorization", "Bearer orgA-cm");
    expect(resetRes.status).toBe(200);
    expect(resetRes.body.customized).toBe(false);

    const afterReset = await request(app)
      .get("/api/dashboard/config")
      .set("Authorization", "Bearer orgA-cm");
    expect(afterReset.body.customized).toBe(false);
  });

  it("supports admin Compose templates CRUD and enforces tenant isolation", async () => {
    const { app, db } = await setupTestServer(openDbs);

    // Non-admin rejected
    const forbidden = await request(app)
      .post("/api/dashboard/templates")
      .set("Authorization", "Bearer orgA-cm")
      .send({
        name: "Unauthorized Template",
        presetId: "preset-frontline-ops",
      });
    expect(forbidden.status).toBe(403);

    // Org A admin creates a role-scoped template for case_manager
    const createRes = await request(app)
      .post("/api/dashboard/templates")
      .set("Authorization", "Bearer orgA-admin")
      .send({
        name: "Org A Case Team Default",
        description: "Prioritizes case management at top",
        roleId: "case_manager",
        isDefault: true,
        layout: [
          { moduleKey: "case-management", visible: true, width: "full", order: 0 },
          { moduleKey: "overview", visible: true, width: "half", order: 1 },
          { moduleKey: "incidents", visible: true, width: "half", order: 2 },
        ],
      });
    expect(createRes.status).toBe(201);
    const templateId = createRes.body.template.id as string;

    // Org A case manager now inherits this template
    const cmConfig = await request(app)
      .get("/api/dashboard/config")
      .set("Authorization", "Bearer orgA-cm");
    expect(cmConfig.status).toBe(200);
    expect(cmConfig.body.activeTemplate.name).toBe("Org A Case Team Default");
    expect(cmConfig.body.layout[0].moduleKey).toBe("case-management");

    // Org B admin cannot see or mutate Org A's template
    const orgBList = await request(app)
      .get("/api/dashboard/templates")
      .set("Authorization", "Bearer orgB-admin");
    expect(orgBList.status).toBe(200);
    const orgBIds = orgBList.body.templates.map((t: { id: string }) => t.id);
    expect(orgBIds).not.toContain(templateId);

    const crossTenantUpdate = await request(app)
      .put(`/api/dashboard/templates/${templateId}`)
      .set("Authorization", "Bearer orgB-admin")
      .send({ name: "Hijacked" });
    expect(crossTenantUpdate.status).toBe(403);
    expect(crossTenantUpdate.body.code).toBe("FORBIDDEN_TENANT");

    // Audit log captured template creation
    const auditRow = db
      .prepare(
        `SELECT action, resource_type, resource_id FROM Audit_Logs
         WHERE action = 'DASHBOARD_TEMPLATE_CREATED' AND organization_id = ?`
      )
      .get(ORG_A) as { action: string; resource_type: string; resource_id: string } | undefined;
    expect(auditRow).toMatchObject({
      action: "DASHBOARD_TEMPLATE_CREATED",
      resource_type: "dashboard_template",
      resource_id: templateId,
    });
  });

  it("enforces admin self-lockout protection on entitlements and cascades disabled entitlements", async () => {
    const { app, db } = await setupTestServer(openDbs);

    // Attempting to disable admin must fail with 400 ADMIN_LOCKOUT_PREVENTED
    const lockoutRes = await request(app)
      .put("/api/dashboard/entitlements")
      .set("Authorization", "Bearer orgA-admin")
      .send({
        entitlements: [{ moduleKey: "admin", enabled: false }],
      });
    expect(lockoutRes.status).toBe(400);
    expect(lockoutRes.body.code).toBe("ADMIN_LOCKOUT_PREVENTED");

    // Disabling outreach succeeds and removes outreach for orgA-outreach
    const disableRes = await request(app)
      .put("/api/dashboard/entitlements")
      .set("Authorization", "Bearer orgA-admin")
      .send({
        entitlements: [{ moduleKey: "outreach", enabled: false }],
      });
    expect(disableRes.status).toBe(200);

    const outreachConfig = await request(app)
      .get("/api/dashboard/config")
      .set("Authorization", "Bearer orgA-outreach");
    const outreachKeys = outreachConfig.body.authorizedModules.map(
      (m: { key: string }) => m.key
    );
    expect(outreachKeys).not.toContain("outreach");

    // Org B's outreach entitlement remains unaffected (tenant isolation)
    const orgBConfig = await request(app)
      .get("/api/dashboard/config")
      .set("Authorization", "Bearer orgB-admin");
    const orgBKeys = orgBConfig.body.authorizedModules.map((m: { key: string }) => m.key);
    expect(orgBKeys).toContain("outreach");

    // Audit log recorded
    const auditCount = db
      .prepare(
        `SELECT COUNT(*) AS count FROM Audit_Logs
         WHERE action = 'DASHBOARD_ENTITLEMENTS_UPDATED' AND organization_id = ?`
      )
      .get(ORG_A) as { count: number };
    expect(auditCount.count).toBeGreaterThanOrEqual(1);
  });

  it("applies per-user grant/revoke overrides within org entitlements, enforces same-tenant isolation, and audits mutations", async () => {
    const { app, db } = await setupTestServer(openDbs);

    // Grant hr (not in case_manager baseline) & revoke incidents for orgA-cm
    const grantRes = await request(app)
      .put(`/api/dashboard/grants/${IDENTITIES["orgA-cm"].clerkUserId}`)
      .set("Authorization", "Bearer orgA-admin")
      .send({
        overrides: [
          { moduleKey: "hr", effect: "grant" },
          { moduleKey: "incidents", effect: "revoke" },
        ],
      });
    expect(grantRes.status).toBe(200);
    expect(grantRes.body.member.effectiveModules).toContain("hr");
    expect(grantRes.body.member.effectiveModules).not.toContain("incidents");

    // Verify GET /api/dashboard/config reflects overrides
    const cmConfig = await request(app)
      .get("/api/dashboard/config")
      .set("Authorization", "Bearer orgA-cm");
    const cmKeys = cmConfig.body.authorizedModules.map((m: { key: string }) => m.key);
    expect(cmKeys).toContain("hr");
    expect(cmKeys).not.toContain("incidents");

    // Now disable org-level hr entitlement — grant must NOT bypass org entitlement!
    await request(app)
      .put("/api/dashboard/entitlements")
      .set("Authorization", "Bearer orgA-admin")
      .send({ entitlements: [{ moduleKey: "hr", enabled: false }] });

    const cmAfterEntitlementDisable = await request(app)
      .get("/api/dashboard/config")
      .set("Authorization", "Bearer orgA-cm");
    const cmKeysAfter = cmAfterEntitlementDisable.body.authorizedModules.map(
      (m: { key: string }) => m.key
    );
    expect(cmKeysAfter).not.toContain("hr");

    // Cross-tenant grant attempt must fail with 403 FORBIDDEN_TENANT
    const crossTenantGrant = await request(app)
      .put(`/api/dashboard/grants/${IDENTITIES["orgB-cm"].clerkUserId}`)
      .set("Authorization", "Bearer orgA-admin")
      .send({
        overrides: [{ moduleKey: "hr", effect: "grant" }],
      });
    expect(crossTenantGrant.status).toBe(403);
    expect(crossTenantGrant.body.code).toBe("FORBIDDEN_TENANT");

    // Granting dashboard modules to a resident-only user is rejected
    const residentGrant = await request(app)
      .put(`/api/dashboard/grants/${IDENTITIES["orgA-resident"].clerkUserId}`)
      .set("Authorization", "Bearer orgA-admin")
      .send({
        overrides: [{ moduleKey: "overview", effect: "grant" }],
      });
    expect(residentGrant.status).toBe(400);
    expect(residentGrant.body.code).toBe("RESIDENT_NOT_ELIGIBLE");

    // Audit log recorded per-user grant change
    const grantAudit = db
      .prepare(
        `SELECT action, resource_id FROM Audit_Logs
         WHERE action = 'DASHBOARD_GRANTS_UPDATED' AND organization_id = ?`
      )
      .get(ORG_A) as { action: string; resource_id: string } | undefined;
    expect(grantAudit).toMatchObject({
      action: "DASHBOARD_GRANTS_UPDATED",
      resource_id: IDENTITIES["orgA-cm"].clerkUserId,
    });
  });
});
