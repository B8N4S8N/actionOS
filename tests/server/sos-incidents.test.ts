import crypto from "crypto";
import type Database from "better-sqlite3";
import request from "supertest";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../../server/app";
import { createAlertDispatcher, signWebhookPayload } from "../../server/services/alerts";
import type { AuditService } from "../../server/services/audit";
import { createTokenAuthVerifier, seedUserWithAccess } from "../helpers/test-auth";

const ORG_A = "00000000-0000-4000-8000-000000000010";
const ORG_B = "00000000-0000-4000-8000-000000000020";

const USERS = {
  orgA_admin: {
    clerkUserId: "user_sos_orgA_admin",
    email: "admin@orga.org",
    emailVerified: true,
    firstName: "Morgan",
    lastName: "Lead",
  },
  orgA_responder_loc1: {
    clerkUserId: "user_sos_orgA_loc1",
    email: "responder.loc1@orga.org",
    emailVerified: true,
    firstName: "Casey",
    lastName: "Responder",
  },
  orgA_staff_loc2: {
    clerkUserId: "user_sos_orgA_loc2",
    email: "staff.loc2@orga.org",
    emailVerified: true,
    firstName: "Devon",
    lastName: "North",
  },
  orgA_resident: {
    clerkUserId: "user_sos_orgA_resident",
    email: "resident@orga.org",
    emailVerified: true,
    firstName: "Pat",
    lastName: "Resident",
  },
  orgB_admin: {
    clerkUserId: "user_sos_orgB_admin",
    email: "admin@orgb.org",
    emailVerified: true,
    firstName: "Riley",
    lastName: "OtherOrg",
  },
};

describe("SOS verified delivery, lifecycle, tenancy, and audit trail (WS-2D / SAFE-01)", () => {
  const openDbs: Database.Database[] = [];

  afterEach(() => {
    vi.restoreAllMocks();
    while (openDbs.length > 0) {
      openDbs.pop()?.close();
    }
  });

  async function buildTestApp() {
    const app = await createApp({
      dbPath: ":memory:",
      databaseUrl: null,
      enableVite: false,
      serveStatic: false,
      authVerifier: createTokenAuthVerifier({
        "orgA-admin": USERS.orgA_admin,
        "orgA-loc1": USERS.orgA_responder_loc1,
        "orgA-loc2": USERS.orgA_staff_loc2,
        "orgA-resident": USERS.orgA_resident,
        "orgB-admin": USERS.orgB_admin,
      }),
    });

    const db = app.locals.db as Database.Database;
    openDbs.push(db);

    seedUserWithAccess(db, {
      id: USERS.orgA_admin.clerkUserId,
      email: USERS.orgA_admin.email,
      firstName: USERS.orgA_admin.firstName,
      lastName: USERS.orgA_admin.lastName,
      organizationId: ORG_A,
      roleId: "admin",
      locationId: "orgA_loc1",
    });
    seedUserWithAccess(db, {
      id: USERS.orgA_responder_loc1.clerkUserId,
      email: USERS.orgA_responder_loc1.email,
      firstName: USERS.orgA_responder_loc1.firstName,
      lastName: USERS.orgA_responder_loc1.lastName,
      organizationId: ORG_A,
      roleId: "facilities",
      locationId: "orgA_loc1",
    });
    seedUserWithAccess(db, {
      id: USERS.orgA_staff_loc2.clerkUserId,
      email: USERS.orgA_staff_loc2.email,
      firstName: USERS.orgA_staff_loc2.firstName,
      lastName: USERS.orgA_staff_loc2.lastName,
      organizationId: ORG_A,
      roleId: "case_manager",
      locationId: "orgA_loc2",
    });
    seedUserWithAccess(db, {
      id: USERS.orgA_resident.clerkUserId,
      email: USERS.orgA_resident.email,
      firstName: USERS.orgA_resident.firstName,
      lastName: USERS.orgA_resident.lastName,
      organizationId: ORG_A,
      roleId: "resident",
      locationId: "orgA_loc1",
    });
    seedUserWithAccess(db, {
      id: USERS.orgB_admin.clerkUserId,
      email: USERS.orgB_admin.email,
      firstName: USERS.orgB_admin.firstName,
      lastName: USERS.orgB_admin.lastName,
      organizationId: ORG_B,
      roleId: "admin",
      locationId: "orgB_loc1",
    });

    return { app, db, auditService: app.locals.auditService as AuditService };
  }

  it("enforces full ACTIVE -> ACKNOWLEDGED -> RESOLVED lifecycle, 409 invalid transitions, and append-only audit trail", async () => {
    const { app, auditService } = await buildTestApp();

    const mockFetch = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(JSON.stringify({ id: "wh_msg_101" }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      })
    );
    app.locals.alertDispatcher = createAlertDispatcher({
      webhookUrl: "https://hooks.example.org/sos?token=secret_query_value",
      webhookSecret: "whsec_test_123",
      resendApiKey: null,
      alertEmails: null,
      fetchImpl: mockFetch,
    });

    // 1. Trigger SOS with legacy uppercase severity + spoofed body actor (must be ignored)
    const createRes = await request(app)
      .post("/api/sos")
      .set("Authorization", "Bearer orgA-loc1")
      .set("User-Agent", "SOS-Test-Client")
      .send({
        facility_id: "orgA_loc1",
        severity: "CRITICAL",
        location_note: "Main Lobby Entrance",
        description: "Medical assistance needed near check-in desk",
        reported_by: "spoofed_actor_id",
        staff_id: "spoofed_staff_id",
      });

    expect(createRes.status).toBe(200);
    expect(createRes.body.status).toBe("ACTIVE");
    expect(createRes.body.lifecycle_status).toBe("ACTIVE");
    expect(createRes.body.severity).toBe("critical");
    expect(createRes.body.delivery_status).toBe("delivered");
    expect(createRes.body.delivery_warning).toBeNull();
    expect(createRes.body.delivery_receipts).toHaveLength(1);
    expect(createRes.body.delivery_receipts[0]).toMatchObject({
      channel: "webhook",
      target: "https://hooks.example.org/sos",
      status: "sent",
      statusCode: 200,
      messageId: "wh_msg_101",
    });
    expect(createRes.body.incident.reported_by).toBe(USERS.orgA_responder_loc1.clerkUserId);
    expect(createRes.body.incident.staff_id).toBe(USERS.orgA_responder_loc1.clerkUserId);

    // Verify HMAC webhook signature sent to transport
    expect(mockFetch).toHaveBeenCalledTimes(1);
    const [, fetchInit] = mockFetch.mock.calls[0] as [string, RequestInit];
    const reqHeaders = fetchInit.headers as Record<string, string>;
    const sentTimestamp = reqHeaders["X-ActionOS-Timestamp"];
    const sentSignature = reqHeaders["X-ActionOS-Signature"];
    expect(sentTimestamp).toBeTruthy();
    expect(sentSignature).toBe(
      signWebhookPayload("whsec_test_123", sentTimestamp, String(fetchInit.body))
    );

    const incidentId = createRes.body.id as string;

    // 2. List active incidents via GET /api/sos?status=ACTIVE
    const activeList = await request(app)
      .get("/api/sos?status=ACTIVE")
      .set("Authorization", "Bearer orgA-admin");
    expect(activeList.status).toBe(200);
    expect(activeList.body.incidents).toHaveLength(1);
    expect(activeList.body.incidents[0]).toMatchObject({
      id: incidentId,
      status: "ACTIVE",
      severity: "critical",
      delivery_status: "delivered",
      reported_by: USERS.orgA_responder_loc1.clerkUserId,
      reported_by_name: "Casey Responder",
    });

    // 3. Acknowledge ACTIVE -> ACKNOWLEDGED
    const ackRes = await request(app)
      .post(`/api/sos/${incidentId}/acknowledge`)
      .set("Authorization", "Bearer orgA-admin")
      .send({ note: "On-call lead heading to Main Lobby" });

    expect(ackRes.status).toBe(200);
    expect(ackRes.body.status).toBe("ACKNOWLEDGED");
    expect(ackRes.body.incident.acknowledged_by).toBe(USERS.orgA_admin.clerkUserId);
    expect(ackRes.body.incident.acknowledged_by_name).toBe("Morgan Lead");
    expect(ackRes.body.incident.acknowledged_at).toBeTruthy();
    expect(ackRes.body.incident.acknowledgment_note).toBe("On-call lead heading to Main Lobby");

    // 4. Re-acknowledging an ACKNOWLEDGED incident -> 409 INVALID_STATE_TRANSITION
    const duplicateAck = await request(app)
      .post(`/api/sos/${incidentId}/acknowledge`)
      .set("Authorization", "Bearer orgA-admin")
      .send({ note: "Duplicate ack" });
    expect(duplicateAck.status).toBe(409);
    expect(duplicateAck.body.code).toBe("INVALID_STATE_TRANSITION");

    // 5. Resolving without resolution_notes -> 400 VALIDATION_ERROR
    const badResolve = await request(app)
      .post(`/api/sos/${incidentId}/resolve`)
      .set("Authorization", "Bearer orgA-admin")
      .send({ resolution_notes: "   " });
    expect(badResolve.status).toBe(400);
    expect(badResolve.body.code).toBe("VALIDATION_ERROR");

    // 6. Resolve ACKNOWLEDGED -> RESOLVED
    const resolveRes = await request(app)
      .post(`/api/sos/${incidentId}/resolve`)
      .set("Authorization", "Bearer orgA-admin")
      .send({ resolution_notes: "EMS arrived and cleared the scene safely." });
    expect(resolveRes.status).toBe(200);
    expect(resolveRes.body.status).toBe("RESOLVED");
    expect(resolveRes.body.incident.resolved_by).toBe(USERS.orgA_admin.clerkUserId);
    expect(resolveRes.body.incident.resolved_at).toBeTruthy();
    expect(resolveRes.body.incident.resolution_notes).toBe(
      "EMS arrived and cleared the scene safely."
    );

    // 7. Acknowledging or re-resolving a RESOLVED incident -> 409 INVALID_STATE_TRANSITION
    const ackAfterResolve = await request(app)
      .post(`/api/sos/${incidentId}/acknowledge`)
      .set("Authorization", "Bearer orgA-admin")
      .send({});
    expect(ackAfterResolve.status).toBe(409);
    expect(ackAfterResolve.body.code).toBe("INVALID_STATE_TRANSITION");

    const doubleResolve = await request(app)
      .post(`/api/sos/${incidentId}/resolve`)
      .set("Authorization", "Bearer orgA-admin")
      .send({ resolution_notes: "Attempting second resolution" });
    expect(doubleResolve.status).toBe(409);
    expect(doubleResolve.body.code).toBe("INVALID_STATE_TRANSITION");

    // 8. Verify append-only audit logs captured all 3 lifecycle events
    const logs = await auditService.list({
      organizationId: ORG_A,
      resourceType: "incident_sos",
    });
    const actions = logs.map((entry) => entry.action);
    expect(actions).toContain("SOS_TRIGGERED");
    expect(actions).toContain("SOS_ACKNOWLEDGED");
    expect(actions).toContain("SOS_RESOLVED");

    const triggerLog = logs.find((l) => l.action === "SOS_TRIGGERED");
    expect(triggerLog?.actorId).toBe(USERS.orgA_responder_loc1.clerkUserId);
    expect(triggerLog?.resourceId).toBe(incidentId);
    expect(triggerLog?.metadata).toMatchObject({
      severity: "critical",
      delivery_status: "delivered",
      sent_count: 1,
      failed_count: 0,
    });
  });

  it("supports multi-channel webhook + Resend email dispatch with verified, partial, failed, and unconfigured honest states", async () => {
    const { app, db } = await buildTestApp();

    // Case A: Both webhook and email succeed -> delivered
    const dualSuccessFetch = vi.fn<typeof fetch>(async (input) => {
      const url = String(input);
      if (url.includes("api.resend.com/emails")) {
        return new Response(JSON.stringify({ id: "re_email_777" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response("ok", {
        status: 202,
        headers: { "x-request-id": "hook_req_555" },
      });
    });

    app.locals.alertDispatcher = createAlertDispatcher({
      webhookUrl: "https://dispatch.example.org/webhook",
      resendApiKey: "re_test_key",
      alertEmails: "oncall@orga.org, supervisor@orga.org",
      fetchImpl: dualSuccessFetch,
    });

    const deliveredRes = await request(app)
      .post("/api/sos")
      .set("Authorization", "Bearer orgA-admin")
      .send({ facility_id: "orgA_loc1", severity: "high", location_note: "Courtyard" });

    expect(deliveredRes.status).toBe(200);
    expect(deliveredRes.body.delivery_status).toBe("delivered");
    expect(deliveredRes.body.delivery_receipts).toHaveLength(2);
    expect(deliveredRes.body.delivery_summary).toEqual({
      total: 2,
      sent: 2,
      failed: 0,
      channels_sent: ["webhook", "email"],
      channels_failed: [],
    });

    // Case B: Webhook succeeds, Resend email fails -> partial
    const partialFetch = vi.fn<typeof fetch>(async (input) => {
      const url = String(input);
      if (url.includes("api.resend.com/emails")) {
        return new Response(JSON.stringify({ message: "Resend rate limit exceeded" }), {
          status: 429,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response(JSON.stringify({ id: "hook_ok_1" }), { status: 200 });
    });

    app.locals.alertDispatcher = createAlertDispatcher({
      webhookUrl: "https://dispatch.example.org/webhook",
      resendApiKey: "re_test_key",
      alertEmails: "oncall@orga.org",
      fetchImpl: partialFetch,
    });

    const partialRes = await request(app)
      .post("/api/sos")
      .set("Authorization", "Bearer orgA-admin")
      .send({ facility_id: "orgA_loc1", severity: "medium", location_note: "Hallway B" });

    expect(partialRes.status).toBe(200);
    expect(partialRes.body.delivery_status).toBe("partial");
    expect(partialRes.body.delivery_warning).toMatch(/911/i);
    expect(partialRes.body.delivery_summary).toEqual({
      total: 2,
      sent: 1,
      failed: 1,
      channels_sent: ["webhook"],
      channels_failed: ["email"],
    });

    // Case C: All transports fail -> incident STILL persisted, delivery_status = 'failed', honest 911 warning
    const allFailFetch = vi.fn<typeof fetch>(async (input) => {
      const url = String(input);
      if (url.includes("api.resend.com/emails")) {
        throw new Error("ECONNREFUSED");
      }
      return new Response("Service Unavailable", { status: 503 });
    });

    app.locals.alertDispatcher = createAlertDispatcher({
      webhookUrl: "https://dispatch.example.org/webhook",
      resendApiKey: "re_test_key",
      alertEmails: "oncall@orga.org",
      fetchImpl: allFailFetch,
    });

    const failedRes = await request(app)
      .post("/api/sos")
      .set("Authorization", "Bearer orgA-admin")
      .send({ facility_id: "orgA_loc1", severity: "critical", location_note: "Dorm 3" });

    expect(failedRes.status).toBe(200);
    expect(failedRes.body.delivery_status).toBe("failed");
    expect(failedRes.body.delivery_warning).toMatch(/NOT automatically notified/i);
    expect(failedRes.body.delivery_warning).toMatch(/911/i);
    expect(failedRes.body.message).toMatch(/NOT automatically notified/i);
    expect(failedRes.body.message).not.toMatch(/responders notified/i);

    const persistedFailed = db
      .prepare("SELECT id, delivery_status FROM Incidents_SOS WHERE id = ?")
      .get(failedRes.body.id) as { id: string; delivery_status: string };
    expect(persistedFailed).toEqual({ id: failedRes.body.id, delivery_status: "failed" });

    // Case D: Unconfigured (no webhook, no email) -> incident STILL persisted, delivery_status = 'unconfigured'
    app.locals.alertDispatcher = createAlertDispatcher({
      webhookUrl: null,
      resendApiKey: null,
      alertEmails: null,
    });

    const unconfiguredRes = await request(app)
      .post("/api/incidents/sos")
      .set("Authorization", "Bearer orgA-admin")
      .send({ facility_id: "orgA_loc1", severity_level: "LOW", location_description: "Back Gate" });

    expect(unconfiguredRes.status).toBe(200);
    expect(unconfiguredRes.body.severity).toBe("low");
    expect(unconfiguredRes.body.delivery_status).toBe("unconfigured");
    expect(unconfiguredRes.body.delivery_receipts).toEqual([]);
    expect(unconfiguredRes.body.delivery_warning).toMatch(/NOT automatically notified/i);
    expect(unconfiguredRes.body.delivery_warning).toMatch(/911/i);
  });

  it("validates severity contract and rejects invalid severities with 400 VALIDATION_ERROR", async () => {
    const { app } = await buildTestApp();
    app.locals.alertDispatcher = createAlertDispatcher({
      webhookUrl: null,
      resendApiKey: null,
      alertEmails: null,
    });

    const invalidSeverity = await request(app)
      .post("/api/sos")
      .set("Authorization", "Bearer orgA-admin")
      .send({ facility_id: "orgA_loc1", severity: "EXTREME_INVALID", location_note: "Office" });
    expect(invalidSeverity.status).toBe(400);
    expect(invalidSeverity.body.code).toBe("VALIDATION_ERROR");

    const emptySeverity = await request(app)
      .post("/api/sos")
      .set("Authorization", "Bearer orgA-admin")
      .send({ facility_id: "orgA_loc1", severity: "", location_note: "Office" });
    expect(emptySeverity.status).toBe(400);
    expect(emptySeverity.body.code).toBe("VALIDATION_ERROR");

    const invalidStatusQuery = await request(app)
      .get("/api/sos?status=NOT_A_STATE")
      .set("Authorization", "Bearer orgA-admin");
    expect(invalidStatusQuery.status).toBe(400);
    expect(invalidStatusQuery.body.code).toBe("VALIDATION_ERROR");
  });

  it("enforces strict cross-tenant, cross-facility, and resident isolation on SOS endpoints", async () => {
    const { app } = await buildTestApp();
    app.locals.alertDispatcher = createAlertDispatcher({
      webhookUrl: null,
      resendApiKey: null,
      alertEmails: null,
    });

    // Org B creates an SOS incident
    const orgBCreate = await request(app)
      .post("/api/sos")
      .set("Authorization", "Bearer orgB-admin")
      .send({ facility_id: "orgB_loc1", severity: "high", location_note: "Org B Desk" });
    expect(orgBCreate.status).toBe(200);
    const orgBIncidentId = orgBCreate.body.id as string;

    // Org A creates an SOS incident at orgA_loc1
    const orgACreate = await request(app)
      .post("/api/sos")
      .set("Authorization", "Bearer orgA-loc1")
      .send({ facility_id: "orgA_loc1", severity: "high", location_note: "Org A Loc 1" });
    expect(orgACreate.status).toBe(200);
    const orgAIncidentId = orgACreate.body.id as string;

    // Org A cannot see Org B incidents in GET /api/sos
    const orgAList = await request(app)
      .get("/api/sos")
      .set("Authorization", "Bearer orgA-admin");
    expect(orgAList.status).toBe(200);
    expect(orgAList.body.incidents.map((i: { id: string }) => i.id)).toEqual([orgAIncidentId]);

    // Org A cannot read, acknowledge, or resolve Org B's incident by ID -> 403 FORBIDDEN_TENANT
    const crossGet = await request(app)
      .get(`/api/sos/${orgBIncidentId}`)
      .set("Authorization", "Bearer orgA-admin");
    expect(crossGet.status).toBe(403);
    expect(crossGet.body.code).toBe("FORBIDDEN_TENANT");

    const crossAck = await request(app)
      .post(`/api/sos/${orgBIncidentId}/acknowledge`)
      .set("Authorization", "Bearer orgA-admin")
      .send({});
    expect(crossAck.status).toBe(403);
    expect(crossAck.body.code).toBe("FORBIDDEN_TENANT");

    const crossResolve = await request(app)
      .post(`/api/sos/${orgBIncidentId}/resolve`)
      .set("Authorization", "Bearer orgA-admin")
      .send({ resolution_notes: "Cross-tenant attempt" });
    expect(crossResolve.status).toBe(403);
    expect(crossResolve.body.code).toBe("FORBIDDEN_TENANT");

    // Unknown incident ID -> 404 INCIDENT_NOT_FOUND
    const missingAck = await request(app)
      .post(`/api/sos/${crypto.randomUUID()}/acknowledge`)
      .set("Authorization", "Bearer orgA-admin")
      .send({});
    expect(missingAck.status).toBe(404);
    expect(missingAck.body.code).toBe("INCIDENT_NOT_FOUND");

    // Facility-scoped staff at orgA_loc2 cannot acknowledge orgA_loc1's incident -> 403 FORBIDDEN_FACILITY
    const crossFacilityAck = await request(app)
      .post(`/api/sos/${orgAIncidentId}/acknowledge`)
      .set("Authorization", "Bearer orgA-loc2")
      .send({});
    expect(crossFacilityAck.status).toBe(403);
    expect(crossFacilityAck.body.code).toBe("FORBIDDEN_FACILITY");

    // Direct ACTIVE -> RESOLVED transition is also allowed with required resolution_notes
    const directResolve = await request(app)
      .post(`/api/sos/${orgAIncidentId}/resolve`)
      .set("Authorization", "Bearer orgA-loc1")
      .send({ resolution_notes: "False alarm confirmed in person by site staff." });
    expect(directResolve.status).toBe(200);
    expect(directResolve.body.status).toBe("RESOLVED");
    expect(directResolve.body.incident.resolved_by).toBe(USERS.orgA_responder_loc1.clerkUserId);

    // Resident cannot trigger or list SOS incidents -> 403
    const residentTrigger = await request(app)
      .post("/api/sos")
      .set("Authorization", "Bearer orgA-resident")
      .send({ severity: "high", location_note: "Room 1" });
    expect(residentTrigger.status).toBe(403);

    const residentList = await request(app)
      .get("/api/sos")
      .set("Authorization", "Bearer orgA-resident");
    expect(residentList.status).toBe(403);
  });

  it("handles webhook timeouts cleanly and reads alert env vars dynamically when options are omitted", async () => {
    const prevWebhook = process.env.SOS_WEBHOOK_URL;
    const prevResend = process.env.RESEND_API_KEY;
    const prevEmails = process.env.SOS_ALERT_EMAILS;

    delete process.env.SOS_WEBHOOK_URL;
    delete process.env.RESEND_API_KEY;
    delete process.env.SOS_ALERT_EMAILS;

    try {
      const envDispatcher = createAlertDispatcher();
      expect(envDispatcher.getConfiguredChannels()).toEqual([]);

      const unconfigured = await envDispatcher.dispatch({
        incidentId: "inc-env-1",
        organizationId: ORG_A,
        facilityId: "orgA_loc1",
        severity: "high",
        locationNote: "Env test",
        reportedBy: USERS.orgA_admin.clerkUserId,
        triggeredAt: new Date().toISOString(),
      });
      expect(unconfigured.delivery_status).toBe("unconfigured");
      expect(unconfigured.delivery_receipts).toEqual([]);
      expect(unconfigured.warning).toMatch(/911/i);

      const abortFetch = vi.fn<typeof fetch>((_input, init) => {
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            const abortErr = new Error("Aborted");
            abortErr.name = "AbortError";
            reject(abortErr);
          });
        });
      });

      const timeoutDispatcher = createAlertDispatcher({
        webhookUrl: "https://slow-dispatch.example.org/hook",
        resendApiKey: null,
        alertEmails: null,
        timeoutMs: 25,
        fetchImpl: abortFetch,
      });

      const timedOut = await timeoutDispatcher.dispatch({
        incidentId: "inc-timeout-1",
        organizationId: ORG_A,
        facilityId: "orgA_loc1",
        severity: "critical",
        locationNote: "Timeout test",
        reportedBy: USERS.orgA_admin.clerkUserId,
        triggeredAt: new Date().toISOString(),
      });

      expect(timedOut.delivery_status).toBe("failed");
      expect(timedOut.delivery_receipts).toHaveLength(1);
      expect(timedOut.delivery_receipts[0].status).toBe("failed");
      expect(timedOut.delivery_receipts[0].error).toMatch(/timed out/i);
      expect(timedOut.warning).toMatch(/NOT automatically notified/i);
    } finally {
      if (prevWebhook === undefined) delete process.env.SOS_WEBHOOK_URL;
      else process.env.SOS_WEBHOOK_URL = prevWebhook;
      if (prevResend === undefined) delete process.env.RESEND_API_KEY;
      else process.env.RESEND_API_KEY = prevResend;
      if (prevEmails === undefined) delete process.env.SOS_ALERT_EMAILS;
      else process.env.SOS_ALERT_EMAILS = prevEmails;
    }
  });
});
