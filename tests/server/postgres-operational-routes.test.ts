import fs from "fs";
import os from "os";
import path from "path";
import { eq } from "drizzle-orm";
import request from "supertest";
import { afterEach, describe, expect, it } from "vitest";
import { createApp } from "../../server/app.js";
import { auditLogs, clients, hmisRecords } from "../../server/db/schema.js";
import { createPortalUploadService } from "../../server/services/portal-uploads.js";
import { createInMemoryPostgresHarness } from "../helpers/in-memory-postgres.js";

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

async function onboardOrg(
  app: Awaited<ReturnType<typeof createApp>>,
  founderHeader: string,
  orgName: string,
  facilityName: string
): Promise<{ orgId: string; facilityId: string }> {
  const res = await request(app)
    .post("/api/onboarding/organization")
    .set("x-test-user", founderHeader)
    .send({
      organizationName: orgName,
      organizationType: "Shelter & Outreach",
      timezone: "America/Los_Angeles",
      facility: {
        name: facilityName,
        address: "100 Main St",
        type: "Shelter",
      },
    });
  expect(res.status).toBe(201);
  return {
    orgId: res.body.organization.id as string,
    facilityId: res.body.facility.id as string,
  };
}

async function inviteAndAccept(
  app: Awaited<ReturnType<typeof createApp>>,
  adminHeader: string,
  orgId: string,
  inviteeHeader: string,
  email: string,
  role: string,
  facilityId?: string
): Promise<{ userId: string }> {
  const invRes = await request(app)
    .post("/api/invitations")
    .set("x-test-user", adminHeader)
    .set("X-Organization-Id", orgId)
    .send({
      email,
      role,
      ...(facilityId ? { facilityId } : {}),
    });
  expect(invRes.status).toBe(201);
  const token = extractInviteTokenFromUrl(invRes.body.inviteUrl as string);

  const acceptRes = await request(app)
    .post("/api/invitations/accept")
    .set("x-test-user", inviteeHeader)
    .send({ token });
  expect(acceptRes.status).toBe(200);

  const userDataRes = await request(app)
    .get("/api/auth/user-data")
    .set("x-test-user", inviteeHeader)
    .set("X-Organization-Id", orgId);
  expect(userDataRes.status).toBe(200);
  const userId = userDataRes.body.user_id as string;
  expect(typeof userId).toBe("string");
  expect(userId.length).toBeGreaterThan(0);
  return { userId };
}

describe("Phase 3 operational routes on shared PostgreSQL (ACT-22)", () => {
  const cleanups: Array<() => void> = [];
  const origPhiBaa = process.env.PHI_BAA_ENABLED;
  const origGemini = process.env.GEMINI_API_KEY;
  const origEncKey = process.env.ENCRYPTION_KEY;

  afterEach(() => {
    while (cleanups.length > 0) {
      cleanups.pop()?.();
    }
    if (origPhiBaa === undefined) delete process.env.PHI_BAA_ENABLED;
    else process.env.PHI_BAA_ENABLED = origPhiBaa;
    if (origGemini === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = origGemini;
    if (origEncKey === undefined) delete process.env.ENCRYPTION_KEY;
    else process.env.ENCRYPTION_KEY = origEncKey;
  });

  it("serves Operations, HR, Facilities, Occupancy, Maintenance, SOS, and Inventory on Postgres with zero SQLite and strict cross-tenant isolation", async () => {
    const harness = createInMemoryPostgresHarness();
    cleanups.push(harness.close);

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "actionos-phase3-pg-"));
    cleanups.push(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
    const unusedSqlitePath = path.join(tmpDir, "must-not-exist.db");

    const app = await createApp({
      databaseUrl: "postgres://test:test@127.0.0.1:5432/actionos_test",
      postgresDb: harness.pgDb,
      dbPath: unusedSqlitePath,
      authVerifier: createTestAuthenticator(),
    });

    expect(app.locals.storageBackend).toBe("postgres");
    expect(app.locals.operationalStore.backend).toBe("postgres");
    expect(app.locals.db).toBeNull();
    expect(fs.existsSync(unusedSqlitePath)).toBe(false);

    const orgAAdmin = "clerk_p3_a_admin|admin-a@org-a.org|Alice|Admin";
    const orgBAdmin = "clerk_p3_b_admin|admin-b@org-b.org|Bob|Admin";

    const orgA = await onboardOrg(app, orgAAdmin, "Alpha Shelter", "Alpha North");
    const orgB = await onboardOrg(app, orgBAdmin, "Beta Shelter", "Beta South");

    // -----------------------------------------------------------------------
    // 1. Operations & HR
    // -----------------------------------------------------------------------
    const actionCommit = await request(app)
      .post("/api/action/commit")
      .set("x-test-user", orgAAdmin)
      .set("X-Organization-Id", orgA.orgId)
      .send({
        site_id: orgA.facilityId,
        raw_content: "Heater in Room 101 needs filter replacement.",
        summary: "Replace heater filter in Room 101",
        tags: ["Facilities", "Maintenance"],
        source: "manual",
        tasks: [
          {
            description: "Inspect and replace Room 101 HVAC filter",
            assigned_to_role: "Facilities",
            priority: "High",
            category: "Maintenance",
          },
        ],
      });
    expect(actionCommit.status).toBe(201);
    expect(actionCommit.body.task_count).toBe(1);
    expect(JSON.parse(actionCommit.body.log.tags)).toEqual(["Facilities", "Maintenance"]);

    const logsA = await request(app)
      .get("/api/logs")
      .set("x-test-user", orgAAdmin)
      .set("X-Organization-Id", orgA.orgId);
    expect(logsA.status).toBe(200);
    expect(logsA.body.logs).toHaveLength(1);
    expect(logsA.body.logs[0].ai_summary).toContain("Room 101");

    const tasksA = await request(app)
      .get("/api/tasks")
      .set("x-test-user", orgAAdmin)
      .set("X-Organization-Id", orgA.orgId);
    expect(tasksA.status).toBe(200);
    expect(tasksA.body.tasks).toHaveLength(1);

    // Cross-tenant isolation on logs/tasks
    const logsB = await request(app)
      .get("/api/logs")
      .set("x-test-user", orgBAdmin)
      .set("X-Organization-Id", orgB.orgId);
    expect(logsB.status).toBe(200);
    expect(logsB.body.logs).toHaveLength(0);

    const hrStaffA = await request(app)
      .get("/api/hr/staff")
      .set("x-test-user", orgAAdmin)
      .set("X-Organization-Id", orgA.orgId);
    expect(hrStaffA.status).toBe(200);
    expect(hrStaffA.body.stats.activeStaff).toBe(1);

    const hrCommit = await request(app)
      .post("/api/hr/proposals/commit")
      .set("x-test-user", orgAAdmin)
      .set("X-Organization-Id", orgA.orgId)
      .send({
        site_id: orgA.facilityId,
        raw_content: "Schedule safety orientation for new shift lead",
        summary: "Safety orientation checklist",
        source: "manual",
        tasks: [
          {
            title: "Orientation",
            description: "Complete building fire-exit walkthrough",
            assigned_to_role: "HR",
            priority: "Medium",
          },
        ],
      });
    expect(hrCommit.status).toBe(201);
    expect(hrCommit.body.task_count).toBe(1);

    // -----------------------------------------------------------------------
    // 2. Facilities, Rooms, Bed Occupancy & Maintenance
    // -----------------------------------------------------------------------
    const createRoom = await request(app)
      .post(`/api/locations/${orgA.facilityId}/rooms`)
      .set("x-test-user", orgAAdmin)
      .set("X-Organization-Id", orgA.orgId)
      .send({ room_number: "101", capacity: 2, status: "available" });
    expect(createRoom.status).toBe(200);
    const roomId = createRoom.body.id as string;
    expect(createRoom.body.room.capacity).toBe(2);
    expect(createRoom.body.room.occupied_beds).toBe(0);

    const checkIn1 = await request(app)
      .post(`/api/rooms/${roomId}/check-in`)
      .set("x-test-user", orgAAdmin)
      .set("X-Organization-Id", orgA.orgId)
      .send({ beds: 1 });
    expect(checkIn1.status).toBe(200);
    expect(checkIn1.body.room.occupied_beds).toBe(1);
    expect(checkIn1.body.room.status).toBe("partially_occupied");

    // Exceeding capacity returns 409 ROOM_FULL
    const checkInOverflow = await request(app)
      .post(`/api/rooms/${roomId}/check-in`)
      .set("x-test-user", orgAAdmin)
      .set("X-Organization-Id", orgA.orgId)
      .send({ beds: 2 });
    expect(checkInOverflow.status).toBe(409);

    const occRes = await request(app)
      .get(`/api/occupancy?site_id=${orgA.facilityId}`)
      .set("x-test-user", orgAAdmin)
      .set("X-Organization-Id", orgA.orgId);
    expect(occRes.status).toBe(200);
    expect(occRes.body.total_beds).toBe(2);
    expect(occRes.body.occupied_beds).toBe(1);
    expect(occRes.body.available_beds).toBe(1);

    // Cross-org room access denied (404 under Postgres RLS or 403 tenant check)
    const crossOrgRoom = await request(app)
      .post(`/api/rooms/${roomId}/check-out`)
      .set("x-test-user", orgBAdmin)
      .set("X-Organization-Id", orgB.orgId)
      .send({ beds: 1 });
    expect([403, 404]).toContain(crossOrgRoom.status);

    const checkOut1 = await request(app)
      .post(`/api/rooms/${roomId}/check-out`)
      .set("x-test-user", orgAAdmin)
      .set("X-Organization-Id", orgA.orgId)
      .send({ beds: 1 });
    expect(checkOut1.status).toBe(200);
    expect(checkOut1.body.room.occupied_beds).toBe(0);
    expect(checkOut1.body.room.status).toBe("available");

    const statusMaint = await request(app)
      .patch(`/api/rooms/${roomId}/status`)
      .set("x-test-user", orgAAdmin)
      .set("X-Organization-Id", orgA.orgId)
      .send({ status: "maintenance" });
    expect(statusMaint.status).toBe(200);
    expect(statusMaint.body.room.status).toBe("maintenance");

    const maintCreate = await request(app)
      .post("/api/maintenance")
      .set("x-test-user", orgAAdmin)
      .set("X-Organization-Id", orgA.orgId)
      .send({
        location_id: orgA.facilityId,
        room_id: roomId,
        description: "Replace broken door latch",
        priority: "High",
        status: "Open",
      });
    expect(maintCreate.status).toBe(201);
    const maintId = maintCreate.body.id as string;

    const maintPatch = await request(app)
      .patch(`/api/maintenance/${maintId}`)
      .set("x-test-user", orgAAdmin)
      .set("X-Organization-Id", orgA.orgId)
      .send({ status: "In Progress" });
    expect(maintPatch.status).toBe(200);
    expect(maintPatch.body.request.status).toBe("In Progress");

    const maintListA = await request(app)
      .get("/api/maintenance")
      .set("x-test-user", orgAAdmin)
      .set("X-Organization-Id", orgA.orgId);
    expect(maintListA.status).toBe(200);
    expect(maintListA.body).toHaveLength(1);

    // -----------------------------------------------------------------------
    // 3. Incidents / SOS
    // -----------------------------------------------------------------------
    const sosCreate = await request(app)
      .post("/api/sos")
      .set("x-test-user", orgAAdmin)
      .set("X-Organization-Id", orgA.orgId)
      .send({
        facility_id: orgA.facilityId,
        severity: "high",
        location_note: "Main Lobby Entrance",
        description: "Safety support requested at intake desk",
      });
    expect(sosCreate.status).toBe(200);
    const sosId = sosCreate.body.id as string;
    expect(sosCreate.body.lifecycle_status).toBe("ACTIVE");
    expect(sosCreate.body.delivery_status).toBe("unconfigured");

    // Cross-org cannot read or acknowledge orgA's SOS
    const crossOrgSos = await request(app)
      .get(`/api/sos/${sosId}`)
      .set("x-test-user", orgBAdmin)
      .set("X-Organization-Id", orgB.orgId);
    expect([403, 404]).toContain(crossOrgSos.status);

    const sosAck = await request(app)
      .post(`/api/sos/${sosId}/acknowledge`)
      .set("x-test-user", orgAAdmin)
      .set("X-Organization-Id", orgA.orgId)
      .send({ note: "Security lead en route" });
    expect(sosAck.status).toBe(200);
    expect(sosAck.body.lifecycle_status).toBe("ACKNOWLEDGED");

    const sosResolve = await request(app)
      .post(`/api/sos/${sosId}/resolve`)
      .set("x-test-user", orgAAdmin)
      .set("X-Organization-Id", orgA.orgId)
      .send({ resolution_notes: "Situation de-escalated safely." });
    expect(sosResolve.status).toBe(200);
    expect(sosResolve.body.lifecycle_status).toBe("RESOLVED");

    const sosDoubleResolve = await request(app)
      .post(`/api/sos/${sosId}/resolve`)
      .set("x-test-user", orgAAdmin)
      .set("X-Organization-Id", orgA.orgId)
      .send({ resolution_notes: "Duplicate" });
    expect(sosDoubleResolve.status).toBe(409);

    // -----------------------------------------------------------------------
    // 4. Inventory (atomic non-negative stock + transactions + profile commit)
    // -----------------------------------------------------------------------
    const invCreate = await request(app)
      .post("/api/inventory")
      .set("x-test-user", orgAAdmin)
      .set("X-Organization-Id", orgA.orgId)
      .send({
        location_id: orgA.facilityId,
        category: "Hygiene",
        item_name: "Toothbrush Kit",
        quantity: 5,
        unit: "kits",
        low_stock_limit: 10,
      });
    expect(invCreate.status).toBe(200);
    const invId = invCreate.body.id as string;
    expect(invCreate.body.item.is_low_stock).toBe(true);

    // Overdraw must be rejected atomically
    const invOverdraw = await request(app)
      .post(`/api/inventory/${invId}/adjust`)
      .set("x-test-user", orgAAdmin)
      .set("X-Organization-Id", orgA.orgId)
      .send({ delta: -10, use_case: "Should fail" });
    expect(invOverdraw.status).toBe(409);

    // Valid stock-in succeeds
    const invRestock = await request(app)
      .post(`/api/inventory/${invId}/adjust`)
      .set("x-test-user", orgAAdmin)
      .set("X-Organization-Id", orgA.orgId)
      .send({ delta: 15, use_case: "Weekly delivery" });
    expect(invRestock.status).toBe(200);

    const invGet = await request(app)
      .get(`/api/inventory/${invId}`)
      .set("x-test-user", orgAAdmin)
      .set("X-Organization-Id", orgA.orgId);
    expect(invGet.status).toBe(200);
    expect(invGet.body.quantity).toBe(20);
    expect(invGet.body.is_low_stock).toBe(false);

    // Cross-org inventory read denied
    const invCrossOrg = await request(app)
      .get(`/api/inventory/${invId}`)
      .set("x-test-user", orgBAdmin)
      .set("X-Organization-Id", orgB.orgId);
    expect([403, 404]).toContain(invCrossOrg.status);

    const invTxs = await request(app)
      .get("/api/inventory/transactions")
      .set("x-test-user", orgAAdmin)
      .set("X-Organization-Id", orgA.orgId);
    expect(invTxs.status).toBe(200);
    expect(invTxs.body.length).toBeGreaterThanOrEqual(2);

    const profileCommit = await request(app)
      .post("/api/inventory/profile/commit")
      .set("x-test-user", orgAAdmin)
      .set("X-Organization-Id", orgA.orgId)
      .send({
        facilityId: orgA.facilityId,
        source: "manual",
        profiles: [
          {
            name: "Winter Socks",
            category: "Clothing",
            quantity: 3,
            unit: "pairs",
            low_stock_limit: 5,
            action: "create_new",
          },
        ],
      });
    expect(profileCommit.status).toBe(200);
    expect(profileCommit.body.created_count).toBe(1);

    const lowStockRes = await request(app)
      .get("/api/inventory/low-stock")
      .set("x-test-user", orgAAdmin)
      .set("X-Organization-Id", orgA.orgId);
    expect(lowStockRes.status).toBe(200);
    expect(lowStockRes.body.some((i: { item_name: string }) => i.item_name === "Winter Socks")).toBe(
      true
    );

    // Zero local SQLite file created throughout entire test
    expect(fs.existsSync(unusedSqlitePath)).toBe(false);
  });

  it("enforces PHI gating, AES-256-GCM encryption at rest, caseload isolation, Outreach, HMIS, and Resident Portal self-scoping on Postgres", async () => {
    delete process.env.PHI_BAA_ENABLED;
    delete process.env.GEMINI_API_KEY;
    process.env.ENCRYPTION_KEY = "a".repeat(64);

    const harness = createInMemoryPostgresHarness();
    cleanups.push(harness.close);

    const app = await createApp({
      databaseUrl: "postgres://test:test@127.0.0.1:5432/actionos_test",
      postgresDb: harness.pgDb,
      authVerifier: createTestAuthenticator(),
    });

    // Inject configured upload service for portal document registration testing
    app.locals.portalUploadService = createPortalUploadService({
      bucketName: "actionos-private-docs-test",
      supabaseUrl: "https://example.supabase.co",
      supabaseServiceRoleKey: "test-service-role-key",
    });

    const orgAdmin = "clerk_phi_admin|admin@care.org|Diana|Director";
    const cm1Header = "clerk_phi_cm1|cm1@care.org|Clara|CaseMgr";
    const cm2Header = "clerk_phi_cm2|cm2@care.org|Carlos|CaseMgr";
    const res1Header = "clerk_phi_res1|res1@care.org|Sam|Resident";
    const res2Header = "clerk_phi_res2|res2@care.org|Taylor|Resident";

    const org = await onboardOrg(app, orgAdmin, "Care Network", "Care Center");
    await inviteAndAccept(app, orgAdmin, org.orgId, cm1Header, "cm1@care.org", "case_manager", org.facilityId);
    const cm2 = await inviteAndAccept(app, orgAdmin, org.orgId, cm2Header, "cm2@care.org", "case_manager", org.facilityId);
    const res1 = await inviteAndAccept(app, orgAdmin, org.orgId, res1Header, "res1@care.org", "resident", org.facilityId);
    await inviteAndAccept(app, orgAdmin, org.orgId, res2Header, "res2@care.org", "resident", org.facilityId);

    // -----------------------------------------------------------------------
    // 5. Clients, PHI Gate (DEC-06) & Caseload Isolation (DEC-09)
    // -----------------------------------------------------------------------
    const phiOff = await request(app)
      .get("/api/clients/phi-status")
      .set("x-test-user", cm1Header)
      .set("X-Organization-Id", org.orgId);
    expect(phiOff.status).toBe(200);
    expect(phiOff.body.phiEnabled).toBe(false);

    // PHI write blocked when PHI_BAA_ENABLED is off
    const blockedClient = await request(app)
      .post("/api/clients")
      .set("x-test-user", cm1Header)
      .set("X-Organization-Id", org.orgId)
      .send({
        firstName: "Jordan",
        lastName: "Rivera",
        medical_issues: "Asthma",
      });
    expect(blockedClient.status).toBe(403);
    expect(blockedClient.body.code).toBe("PHI_NOT_ENABLED");

    // Enable PHI BAA gate and create encrypted client as CM1
    process.env.PHI_BAA_ENABLED = "true";

    const createdClient = await request(app)
      .post("/api/clients")
      .set("x-test-user", cm1Header)
      .set("X-Organization-Id", org.orgId)
      .send({
        firstName: "Jordan",
        lastName: "Rivera",
        phone: "555-0199",
        medical_issues: "Asthma inhaler needed",
        medications: "Albuterol",
      });
    expect(createdClient.status).toBe(200);
    const clientId = createdClient.body.id as string;

    // Verify AES-256-GCM ciphertext at rest in Postgres (never plaintext)
    const storedClients = await harness.pgDb
      .select()
      .from(clients)
      .where(eq(clients.id, clientId));
    expect(storedClients).toHaveLength(1);
    expect(storedClients[0].phone).toMatch(/^v1:/);
    expect(storedClients[0].medicalIssues).toMatch(/^v1:/);
    expect(storedClients[0].medicalIssues).not.toContain("Asthma");

    // CM1 reads decrypted detail
    const cm1Detail = await request(app)
      .get(`/api/clients/${clientId}`)
      .set("x-test-user", cm1Header)
      .set("X-Organization-Id", org.orgId);
    expect(cm1Detail.status).toBe(200);
    expect(cm1Detail.body.phone).toBe("555-0199");
    expect(cm1Detail.body.medical_issues).toBe("Asthma inhaler needed");

    // CM2 is isolated from CM1's caseload
    const cm2List = await request(app)
      .get("/api/clients")
      .set("x-test-user", cm2Header)
      .set("X-Organization-Id", org.orgId);
    expect(cm2List.status).toBe(200);
    expect(cm2List.body).toHaveLength(0);

    const cm2DetailBlocked = await request(app)
      .get(`/api/clients/${clientId}`)
      .set("x-test-user", cm2Header)
      .set("X-Organization-Id", org.orgId);
    expect(cm2DetailBlocked.status).toBe(403);
    expect(cm2DetailBlocked.body.code).toBe("FORBIDDEN_CASELOAD");

    // Minimal non-PHI intake lookup works for CM2 without exposing PHI
    const cm2Lookup = await request(app)
      .get("/api/clients/lookup?q=Jordan")
      .set("x-test-user", cm2Header)
      .set("X-Organization-Id", org.orgId);
    expect(cm2Lookup.status).toBe(200);
    expect(cm2Lookup.body).toHaveLength(1);
    expect(cm2Lookup.body[0].display_name).toBe("Jordan R.");
    expect(cm2Lookup.body[0].assigned_to_me).toBe(false);
    expect(cm2Lookup.body[0].medical_issues).toBeUndefined();

    // Assign CM2 to caseload and confirm CM2 can read & write encrypted notes
    const assignCaseload = await request(app)
      .post(`/api/clients/${clientId}/caseload`)
      .set("x-test-user", cm1Header)
      .set("X-Organization-Id", org.orgId)
      .send({ staff_user_id: cm2.userId, role_in_case: "secondary", replace_primary: false });
    expect(assignCaseload.status).toBe(200);

    const addNote = await request(app)
      .post(`/api/clients/${clientId}/notes`)
      .set("x-test-user", cm2Header)
      .set("X-Organization-Id", org.orgId)
      .send({ note: "Connected client with transit voucher.", contains_phi: false });
    expect(addNote.status).toBe(200);

    const getNotes = await request(app)
      .get(`/api/clients/${clientId}/notes`)
      .set("x-test-user", cm2Header)
      .set("X-Organization-Id", org.orgId);
    expect(getNotes.status).toBe(200);
    expect(getNotes.body).toHaveLength(1);
    expect(getNotes.body[0].note).toBe("Connected client with transit voucher.");

    // -----------------------------------------------------------------------
    // 6. Outreach & AI Resources fallback
    // -----------------------------------------------------------------------
    const outreachConfirm = await request(app)
      .post("/api/outreach/confirm")
      .set("x-test-user", cm1Header)
      .set("X-Organization-Id", org.orgId)
      .send({
        confirmedByHuman: true,
        note: "Met at library plaza and provided hygiene kit.",
        location_desc: "Library Plaza",
        services_provided: ["Hygiene Kit", "Water"],
        clientAction: "link",
        client_id: clientId,
        aiAssisted: false,
      });
    expect(outreachConfirm.status).toBe(201);

    const outreachList = await request(app)
      .get("/api/outreach")
      .set("x-test-user", cm1Header)
      .set("X-Organization-Id", org.orgId);
    expect(outreachList.status).toBe(200);
    expect(outreachList.body).toHaveLength(1);
    expect(outreachList.body[0].notes).toBe("Met at library plaza and provided hygiene kit.");

    const aiResourcesFallback = await request(app)
      .post("/api/ai/resources")
      .set("x-test-user", cm1Header)
      .set("X-Organization-Id", org.orgId)
      .send({
        clientId,
        needs: ["Housing & Shelter"],
        caseNotes: "Looking for transitional housing options.",
      });
    expect(aiResourcesFallback.status).toBe(503);
    expect(aiResourcesFallback.body.code).toBe("AI_UNAVAILABLE");
    expect(Array.isArray(aiResourcesFallback.body.manualResources)).toBe(true);

    // -----------------------------------------------------------------------
    // 7. HMIS (AES-256-GCM at rest + PHI export gate)
    // -----------------------------------------------------------------------
    const hmisCreate = await request(app)
      .post("/api/hmis")
      .set("x-test-user", cm1Header)
      .set("X-Organization-Id", org.orgId)
      .send({
        client_name: "Jordan Rivera",
        client_id: clientId,
        is_clinical: true,
        data_json: { housing_status: "Emergency Shelter", assessment_score: 7 },
      });
    expect(hmisCreate.status).toBe(200);
    const hmisId = hmisCreate.body.id as string;

    const storedHmis = await harness.pgDb
      .select()
      .from(hmisRecords)
      .where(eq(hmisRecords.id, hmisId));
    expect(storedHmis).toHaveLength(1);
    expect(storedHmis[0].clientNameHash).toMatch(/^v1:/);
    expect(storedHmis[0].encryptedPayload).toMatch(/^v1:/);

    const hmisExport = await request(app)
      .get("/api/hmis/export")
      .set("x-test-user", cm1Header)
      .set("X-Organization-Id", org.orgId);
    expect(hmisExport.status).toBe(200);
    expect(hmisExport.body.count).toBe(1);
    expect(hmisExport.body.records[0].client_name).toBe("Jordan Rivera");

    // Turning PHI off blocks HMIS export
    delete process.env.PHI_BAA_ENABLED;
    const hmisExportBlocked = await request(app)
      .get("/api/hmis/export")
      .set("x-test-user", cm1Header)
      .set("X-Organization-Id", org.orgId);
    expect(hmisExportBlocked.status).toBe(403);
    expect(hmisExportBlocked.body.code).toBe("PHI_NOT_ENABLED");

    // -----------------------------------------------------------------------
    // 8. Resident Portal (strict self-only scoping)
    // -----------------------------------------------------------------------
    const portalPatch = await request(app)
      .patch("/api/portal/me")
      .set("x-test-user", res1Header)
      .set("X-Organization-Id", org.orgId)
      .send({ language: "es" });
    expect(portalPatch.status).toBe(200);
    expect(portalPatch.body.language).toBe("es");

    const portalReqCreate = await request(app)
      .post("/api/portal/requests")
      .set("x-test-user", res1Header)
      .set("X-Organization-Id", org.orgId)
      .send({
        category: "maintenance",
        title: "Need extra blanket",
        description: "Room is cold at night, requesting one extra wool blanket.",
        priority: "normal",
      });
    expect(portalReqCreate.status).toBe(201);
    const reqId = portalReqCreate.body.request.id as string;

    const portalMsgCreate = await request(app)
      .post("/api/portal/messages")
      .set("x-test-user", res1Header)
      .set("X-Organization-Id", org.orgId)
      .send({
        request_id: reqId,
        subject: "Thank you",
        body: "Please leave it at the front desk if I am at work.",
      });
    expect(portalMsgCreate.status).toBe(201);

    const validStorageKey = `org/${org.orgId}/user/${res1.userId}/11111111-2222-4333-8444-555555555555.pdf`;
    const portalDocCreate = await request(app)
      .post("/api/portal/documents")
      .set("x-test-user", res1Header)
      .set("X-Organization-Id", org.orgId)
      .send({
        category: "proof_of_residency",
        contains_phi: false,
        file_name: "id-card.pdf",
        mime_type: "application/pdf",
        file_size_bytes: 2048,
        storage_key: validStorageKey,
      });
    expect(portalDocCreate.status).toBe(201);

    const portalMe1 = await request(app)
      .get("/api/portal/me")
      .set("x-test-user", res1Header)
      .set("X-Organization-Id", org.orgId);
    expect(portalMe1.status).toBe(200);
    expect(portalMe1.body.language).toBe("es");
    expect(portalMe1.body.counts.requests.total).toBe(1);
    expect(portalMe1.body.counts.messages).toBe(1);
    expect(portalMe1.body.counts.documents).toBe(1);

    // Resident 2 cannot read Resident 1's request, messages, or documents
    const res2ReqGet = await request(app)
      .get(`/api/portal/requests/${reqId}`)
      .set("x-test-user", res2Header)
      .set("X-Organization-Id", org.orgId);
    expect(res2ReqGet.status).toBe(404);

    const res2Me = await request(app)
      .get("/api/portal/me")
      .set("x-test-user", res2Header)
      .set("X-Organization-Id", org.orgId);
    expect(res2Me.status).toBe(200);
    expect(res2Me.body.counts.requests.total).toBe(0);
    expect(res2Me.body.counts.messages).toBe(0);
    expect(res2Me.body.counts.documents).toBe(0);

    // Verify PHI_READ / PHI_WRITE / PORTAL_REQUEST_CREATED audit logs persisted in Postgres
    const audits = await harness.pgDb.select({ action: auditLogs.action }).from(auditLogs);
    const actions = new Set(audits.map((a) => a.action));
    expect(actions.has("PHI_WRITE_BLOCKED")).toBe(true);
    expect(actions.has("PHI_WRITE")).toBe(true);
    expect(actions.has("PHI_READ")).toBe(true);
    expect(actions.has("PHI_ACCESS_DENIED")).toBe(true);
    expect(actions.has("PORTAL_REQUEST_CREATED")).toBe(true);
  });
});
