import crypto from "crypto";
import type Database from "better-sqlite3";
import type express from "express";
import request from "supertest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../../server/app";
import { CORE_WORKSPACE_MODULE_KEYS, DEFAULT_ORG_ID } from "../../server/db/sqlite";
import { createEmailService, escapeHtml } from "../../server/services/email";
import { createTokenAuthVerifier } from "../helpers/test-auth";

describe("Transactional Email Service (DEC-15)", () => {
  const originalResend = process.env.RESEND_API_KEY;
  const originalSmtp = process.env.SMTP_HOST;

  beforeEach(() => {
    delete process.env.RESEND_API_KEY;
    delete process.env.SMTP_HOST;
  });

  afterEach(() => {
    if (originalResend === undefined) delete process.env.RESEND_API_KEY;
    else process.env.RESEND_API_KEY = originalResend;
    if (originalSmtp === undefined) delete process.env.SMTP_HOST;
    else process.env.SMTP_HOST = originalSmtp;
  });

  it("never fakes delivery when no email provider is configured", async () => {
    const emailService = createEmailService({ resendApiKey: null, smtpHost: null });
    expect(emailService.getProviderStatus()).toMatchObject({
      configured: false,
      provider: "none",
    });

    const result = await emailService.sendInvitationEmail({
      to: "teammate@nonprofit.org",
      organizationName: "Hope Shelter",
      roleName: "Case Manager",
      inviterName: "Alex Rivera",
      inviteUrl: "https://app.actionos.org/invite/sample-token",
      expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
    });

    expect(result.emailSent).toBe(false);
    expect(result.provider).toBe("none");
    expect(result.notice).toMatch(/not yet configured/i);
  });

  it("sends invitation emails via Resend HTTP API and escapes HTML", async () => {
    const mockFetch = vi.fn(async (_url: string, _init?: RequestInit) => {
      return new Response(JSON.stringify({ id: "re_msg_123" }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    });

    const emailService = createEmailService({
      resendApiKey: "re_test_key_123",
      emailFrom: "Action-OS <invites@actionos.org>",
      fetchImpl: mockFetch as unknown as typeof fetch,
    });

    expect(emailService.getProviderStatus()).toMatchObject({
      configured: true,
      provider: "resend",
    });

    const result = await emailService.sendInvitationEmail({
      to: "staff@nonprofit.org",
      organizationName: "Hope <Shelter> & Co",
      roleName: "Case Manager",
      inviterName: "Admin <User>",
      inviteUrl: "https://app.actionos.org/invite/tok-abc",
      expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
    });

    expect(result.emailSent).toBe(true);
    expect(result.provider).toBe("resend");
    expect(result.messageId).toBe("re_msg_123");
    expect(mockFetch).toHaveBeenCalledTimes(1);

    const fetchCall = mockFetch.mock.calls[0];
    const sentBody = JSON.parse(String(fetchCall?.[1]?.body)) as { html: string; to: string[] };
    expect(sentBody.to).toEqual(["staff@nonprofit.org"]);
    expect(sentBody.html).toContain(escapeHtml("Hope <Shelter> & Co"));
    expect(sentBody.html).not.toContain("<Shelter>");
  });
});

describe("Self-serve Organization Onboarding & Email Invitations API (DEC-15)", () => {
  let app: express.Express;
  let db: Database.Database;

  const founderA = {
    clerkUserId: "user_founder_a",
    email: "founder.a@hopeharbor.org",
    emailVerified: true,
    firstName: "Avery",
    lastName: "Founder",
  };

  const founderB = {
    clerkUserId: "user_founder_b",
    email: "founder.b@riveraid.org",
    emailVerified: true,
    firstName: "Jordan",
    lastName: "Director",
  };

  const invitedStaff = {
    clerkUserId: "user_invited_staff",
    email: "CASE.MANAGER@hopeharbor.org",
    emailVerified: true,
    firstName: "Casey",
    lastName: "Helper",
  };

  const wrongEmailUser = {
    clerkUserId: "user_wrong_email",
    email: "someone.else@other.org",
    emailVerified: true,
    firstName: "Wrong",
    lastName: "Person",
  };

  const unverifiedUser = {
    clerkUserId: "user_unverified",
    email: "unverified@hopeharbor.org",
    emailVerified: false,
    firstName: "Unverified",
    lastName: "User",
  };

  const authVerifier = createTokenAuthVerifier({
    "tok-founder-a": founderA,
    "tok-founder-b": founderB,
    "tok-invited-staff": invitedStaff,
    "tok-wrong-email": wrongEmailUser,
    "tok-unverified": unverifiedUser,
  });

  beforeEach(async () => {
    app = await createApp({
      dbPath: ":memory:",
      seedDefaults: true,
      enableVite: false,
      serveStatic: false,
      authVerifier,
    });
    app.locals.emailService = createEmailService({ resendApiKey: null, smtpHost: null });
    db = app.locals.db as Database.Database;
  });

  afterEach(() => {
    db.close();
  });

  it("provisions an isolated free_full_access org, facility, full entitlements, admin role, and rejects duplicate onboarding", async () => {

    // Unprovisioned user gets needsOnboarding: true from /api/auth/sync
    const syncBefore = await request(app)
      .post("/api/auth/sync")
      .set("Authorization", "Bearer tok-founder-a")
      .send({});
    expect(syncBefore.status).toBe(403);
    expect(syncBefore.body.needsOnboarding).toBe(true);

    // Unverified email is rejected
    const unverifiedRes = await request(app)
      .post("/api/onboarding/organization")
      .set("Authorization", "Bearer tok-unverified")
      .send({
        organizationName: "Unverified Org",
        facility: { name: "North Shelter" },
      });
    expect(unverifiedRes.status).toBe(403);
    expect(unverifiedRes.body.code).toBe("EMAIL_NOT_VERIFIED");

    // Create organization with initial invite
    const createRes = await request(app)
      .post("/api/onboarding/organization")
      .set("Authorization", "Bearer tok-founder-a")
      .send({
        organizationName: "Hope Harbor Services",
        organizationType: "Emergency Shelter & Housing",
        mission: "Compassionate shelter and rapid rehousing.",
        timezone: "America/Los_Angeles",
        facility: {
          name: "Harbor House",
          address: "100 Harbor Way",
          type: "Shelter",
        },
        selectedModules: ["inventory", "facilities", "case_management"],
        initialInvites: [
          { email: "case.manager@hopeharbor.org", role: "case_manager" },
        ],
      });

    expect(createRes.status).toBe(201);
    expect(createRes.body.needsOnboarding).toBe(false);
    expect(createRes.body.roles).toContain("org_admin");
    expect(createRes.body.capabilities).toContain("org:manage");
    expect(createRes.body.organization_id).not.toBe(DEFAULT_ORG_ID);
    expect(createRes.body.organization).toMatchObject({
      name: "Hope Harbor Services",
      plan_tier: "free_full_access",
      subscription_status: "active",
    });
    expect(createRes.body.entitlements).toEqual(
      expect.arrayContaining([...CORE_WORKSPACE_MODULE_KEYS])
    );
    expect(createRes.body.facility).toMatchObject({
      name: "Harbor House",
      organization_id: createRes.body.organization_id,
    });
    expect(createRes.body.invitations).toHaveLength(1);
    expect(createRes.body.invitations[0]).toMatchObject({
      email: "case.manager@hopeharbor.org",
      role: "case_manager",
      emailSent: false,
      provider: "none",
    });
    expect(createRes.body.invitations[0].inviteUrl).toContain("/invite/");

    // Audit log recorded
    const auditRow = db
      .prepare(
        "SELECT action, organization_id FROM Audit_Logs WHERE action = 'ORGANIZATION_ONBOARDED' AND organization_id = ?"
      )
      .get(createRes.body.organization_id) as { action: string; organization_id: string } | undefined;
    expect(auditRow).toBeDefined();

    // Duplicate onboarding rejected with 409 ALREADY_HAS_ORGANIZATION
    const duplicateRes = await request(app)
      .post("/api/onboarding/organization")
      .set("Authorization", "Bearer tok-founder-a")
      .send({
        organizationName: "Second Org Attempt",
        facility: { name: "Second Site" },
      });
    expect(duplicateRes.status).toBe(409);
    expect(duplicateRes.body.code).toBe("ALREADY_HAS_ORGANIZATION");

    // Subsequent /api/auth/sync succeeds with the new org
    const syncAfter = await request(app)
      .post("/api/auth/sync")
      .set("Authorization", "Bearer tok-founder-a")
      .send({});
    expect(syncAfter.status).toBe(200);
    expect(syncAfter.body.organization_id).toBe(createRes.body.organization_id);
    expect(syncAfter.body.roles).toContain("org_admin");
    expect(syncAfter.body.capabilities).toContain("org:manage");
  });

  it("handles full invitation lifecycle: hashed storage, safe preview, email-match enforcement, single-use acceptance, revocation, expiry, and tenant isolation", async () => {
    // Provision Org A and Org B
    const orgARes = await request(app)
      .post("/api/onboarding/organization")
      .set("Authorization", "Bearer tok-founder-a")
      .send({
        organizationName: "Org Alpha",
        facility: { name: "Alpha Site" },
      });
    expect(orgARes.status).toBe(201);
    const orgAId = orgARes.body.organization_id as string;
    const orgAFacilityId = orgARes.body.facility.id as string;

    const orgBRes = await request(app)
      .post("/api/onboarding/organization")
      .set("Authorization", "Bearer tok-founder-b")
      .send({
        organizationName: "Org Beta",
        facility: { name: "Beta Site" },
      });
    expect(orgBRes.status).toBe(201);
    const orgBFacilityId = orgBRes.body.facility.id as string;

    // Cross-tenant facility injection must be rejected
    const crossFacilityInvite = await request(app)
      .post("/api/invitations")
      .set("Authorization", "Bearer tok-founder-a")
      .send({
        email: "case.manager@hopeharbor.org",
        role: "case_manager",
        facility_ids: [orgBFacilityId],
      });
    expect(crossFacilityInvite.status).toBe(403);
    expect(crossFacilityInvite.body.code).toBe("FACILITY_OUT_OF_TENANT");

    // Create invitation in Org A
    const createInviteRes = await request(app)
      .post("/api/invitations")
      .set("Authorization", "Bearer tok-founder-a")
      .send({
        email: "case.manager@hopeharbor.org",
        role: "case_manager",
        facility_ids: [orgAFacilityId],
      });
    expect(createInviteRes.status).toBe(201);
    const inviteId = createInviteRes.body.invitation.id as string;
    const inviteUrl = createInviteRes.body.inviteUrl as string;
    const rawToken = decodeURIComponent(inviteUrl.split("/invite/")[1]);
    expect(rawToken.length).toBeGreaterThanOrEqual(32);

    // Verify ONLY SHA-256 hash is stored in DB (raw token never persisted)
    const dbInvite = db
      .prepare("SELECT token_hash, status FROM Organization_Invitations WHERE id = ?")
      .get(inviteId) as { token_hash: string; status: string };
    const expectedHash = crypto.createHash("sha256").update(rawToken).digest("hex");
    expect(dbInvite.token_hash).toBe(expectedHash);
    expect(dbInvite.token_hash).not.toBe(rawToken);

    // GET /api/invitations lists Org A invite without token_hash, and Org B cannot see it
    const listOrgA = await request(app)
      .get("/api/invitations")
      .set("Authorization", "Bearer tok-founder-a");
    expect(listOrgA.status).toBe(200);
    expect(listOrgA.body.invitations).toHaveLength(1);
    expect(listOrgA.body.invitations[0]).not.toHaveProperty("token_hash");

    const listOrgB = await request(app)
      .get("/api/invitations")
      .set("Authorization", "Bearer tok-founder-b");
    expect(listOrgB.status).toBe(200);
    expect(listOrgB.body.invitations).toHaveLength(0);

    // Cross-tenant revoke attempt by Org B fails with 404
    const crossRevoke = await request(app)
      .delete(`/api/invitations/${inviteId}`)
      .set("Authorization", "Bearer tok-founder-b");
    expect(crossRevoke.status).toBe(404);

    // Public preview returns minimal safe fields only
    const previewRes = await request(app).get(
      `/api/invitations/preview/${encodeURIComponent(rawToken)}`
    );
    expect(previewRes.status).toBe(200);
    expect(previewRes.body).toEqual({
      organizationName: "Org Alpha",
      role: "case_manager",
      roleName: "Case Manager",
      maskedEmail: "c***r@h***r.org",
      expiresAt: expect.any(String),
      status: "pending",
    });
    expect(previewRes.body).not.toHaveProperty("organization_id");
    expect(previewRes.body).not.toHaveProperty("email");
    expect(previewRes.body).not.toHaveProperty("token_hash");

    // Wrong email acceptance rejected with 403 INVITE_EMAIL_MISMATCH
    const mismatchRes = await request(app)
      .post("/api/invitations/accept")
      .set("Authorization", "Bearer tok-wrong-email")
      .send({ token: rawToken });
    expect(mismatchRes.status).toBe(403);
    expect(mismatchRes.body.code).toBe("INVITE_EMAIL_MISMATCH");

    // Matching email (case-insensitive) accepts invitation atomically
    const acceptRes = await request(app)
      .post("/api/invitations/accept")
      .set("Authorization", "Bearer tok-invited-staff")
      .send({ token: rawToken });
    expect(acceptRes.status).toBe(200);
    expect(acceptRes.body.organization_id).toBe(orgAId);
    expect(acceptRes.body.roles).toEqual(["case_manager"]);
    expect(acceptRes.body.facilities).toEqual([{ id: orgAFacilityId, name: "Alpha Site" }]);

    // Reuse of already-accepted token is rejected
    const reuseRes = await request(app)
      .post("/api/invitations/accept")
      .set("Authorization", "Bearer tok-invited-staff")
      .send({ token: rawToken });
    expect(reuseRes.status).toBe(409);
    expect(reuseRes.body.code).toBe("INVITE_ALREADY_ACCEPTED");

    // Case manager cannot create/list/revoke invitations (lacks users:write)
    const staffCreateInvite = await request(app)
      .post("/api/invitations")
      .set("Authorization", "Bearer tok-invited-staff")
      .send({ email: "another@hopeharbor.org", role: "outreach" });
    expect(staffCreateInvite.status).toBe(403);

    // Revoked invitation cannot be accepted
    const revocableRes = await request(app)
      .post("/api/invitations")
      .set("Authorization", "Bearer tok-founder-a")
      .send({ email: "someone.else@other.org", role: "outreach" });
    expect(revocableRes.status).toBe(201);
    const revocableId = revocableRes.body.invitation.id as string;
    const revocableToken = decodeURIComponent(
      (revocableRes.body.inviteUrl as string).split("/invite/")[1]
    );

    const deleteRes = await request(app)
      .delete(`/api/invitations/${revocableId}`)
      .set("Authorization", "Bearer tok-founder-a");
    expect(deleteRes.status).toBe(200);
    expect(deleteRes.body.status).toBe("revoked");

    const acceptRevokedRes = await request(app)
      .post("/api/invitations/accept")
      .set("Authorization", "Bearer tok-wrong-email")
      .send({ token: revocableToken });
    expect(acceptRevokedRes.status).toBe(410);
    expect(acceptRevokedRes.body.code).toBe("INVITE_REVOKED");

    // Expired invitation cannot be accepted and preview reports status: 'expired'
    const expiredInviteRes = await request(app)
      .post("/api/invitations")
      .set("Authorization", "Bearer tok-founder-a")
      .send({ email: "someone.else@other.org", role: "facilities" });
    expect(expiredInviteRes.status).toBe(201);
    const expiredInviteId = expiredInviteRes.body.invitation.id as string;
    const expiredToken = decodeURIComponent(
      (expiredInviteRes.body.inviteUrl as string).split("/invite/")[1]
    );

    db.prepare("UPDATE Organization_Invitations SET expires_at = ? WHERE id = ?").run(
      new Date(Date.now() - 60_000).toISOString(),
      expiredInviteId
    );

    const expiredPreview = await request(app).get(
      `/api/invitations/preview/${encodeURIComponent(expiredToken)}`
    );
    expect(expiredPreview.status).toBe(200);
    expect(expiredPreview.body.status).toBe("expired");

    const acceptExpired = await request(app)
      .post("/api/invitations/accept")
      .set("Authorization", "Bearer tok-wrong-email")
      .send({ token: expiredToken });
    expect(acceptExpired.status).toBe(410);
    expect(acceptExpired.body.code).toBe("INVITE_EXPIRED");
  });
});
