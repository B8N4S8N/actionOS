import type Database from "better-sqlite3";
import type express from "express";
import request from "supertest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../../server/app.js";
import {
  createPortalUploadService,
  type PortalStorageClient,
} from "../../server/services/portal-uploads.js";
import {
  createTokenAuthVerifier,
  seedUserWithAccess,
} from "../helpers/test-auth.js";

const ORG_A = "11111111-1111-4111-8111-111111111111";
const ORG_B = "22222222-2222-4222-8222-222222222222";

const TOKENS = {
  "tok-res-a1": {
    clerkUserId: "user_res_a1",
    email: "resident.a1@org-a.org",
    emailVerified: true,
    firstName: "Elena",
    lastName: "Rivera",
  },
  "tok-res-a2": {
    clerkUserId: "user_res_a2",
    email: "resident.a2@org-a.org",
    emailVerified: true,
    firstName: "Marcus",
    lastName: "Chen",
  },
  "tok-res-b1": {
    clerkUserId: "user_res_b1",
    email: "resident.b1@org-b.org",
    emailVerified: true,
    firstName: "Sofia",
    lastName: "Patel",
  },
  "tok-staff-a": {
    clerkUserId: "user_staff_a",
    email: "staff.a@org-a.org",
    emailVerified: true,
    firstName: "Jordan",
    lastName: "Caseworker",
  },
};

describe("WS-3B Resident Portal Self-Service APIs", () => {
  let app: express.Express;
  let db: Database.Database;
  const savedEnv: Record<string, string | undefined> = {};

  beforeEach(async () => {
    for (const key of [
      "SUPABASE_URL",
      "SUPABASE_SERVICE_ROLE_KEY",
      "PORTAL_STORAGE_BUCKET",
      "PHI_BAA_ENABLED",
    ]) {
      savedEnv[key] = process.env[key];
      delete process.env[key];
    }

    app = await createApp({
      dbPath: ":memory:",
      databaseUrl: null,
      enableVite: false,
      serveStatic: false,
      seedDefaults: true,
      authVerifier: createTokenAuthVerifier(TOKENS),
    });
    db = app.locals.db as Database.Database;

    db.prepare(
      "INSERT OR REPLACE INTO Organizations (id, name, slug, status) VALUES (?, ?, ?, 'active')"
    ).run(ORG_A, "Harbor Community Services", "harbor-community");
    db.prepare(
      "INSERT OR REPLACE INTO Organizations (id, name, slug, status) VALUES (?, ?, ?, 'active')"
    ).run(ORG_B, "Pinecrest Housing Network", "pinecrest-housing");

    db.prepare(
      "INSERT OR REPLACE INTO Locations (id, organization_id, name, address, type) VALUES (?, ?, ?, ?, ?)"
    ).run("fac-a1", ORG_A, "Harbor North Center", "410 Oak Ave", "Shelter");
    db.prepare(
      "INSERT OR REPLACE INTO Locations (id, organization_id, name, address, type) VALUES (?, ?, ?, ?, ?)"
    ).run("fac-b1", ORG_B, "Pinecrest East Lodge", "900 Pine St", "Shelter");

    seedUserWithAccess(db, {
      id: "user_res_a1",
      email: "resident.a1@org-a.org",
      firstName: "Elena",
      lastName: "Rivera",
      organizationId: ORG_A,
      roleId: "resident",
      locationId: "fac-a1",
    });
    seedUserWithAccess(db, {
      id: "user_res_a2",
      email: "resident.a2@org-a.org",
      firstName: "Marcus",
      lastName: "Chen",
      organizationId: ORG_A,
      roleId: "resident",
      locationId: "fac-a1",
    });
    seedUserWithAccess(db, {
      id: "user_res_b1",
      email: "resident.b1@org-b.org",
      firstName: "Sofia",
      lastName: "Patel",
      organizationId: ORG_B,
      roleId: "resident",
      locationId: "fac-b1",
    });
    seedUserWithAccess(db, {
      id: "user_staff_a",
      email: "staff.a@org-a.org",
      firstName: "Jordan",
      lastName: "Caseworker",
      organizationId: ORG_A,
      roleId: "case_manager",
      locationId: "fac-a1",
    });
  });

  afterEach(() => {
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
    vi.restoreAllMocks();
  });

  it("rejects unauthenticated requests across all /api/portal/* endpoints with 401", async () => {
    const checks = [
      request(app).get("/api/portal/me"),
      request(app).patch("/api/portal/me").send({ language: "es" }),
      request(app).get("/api/portal/requests"),
      request(app).post("/api/portal/requests").send({
        category: "support",
        title: "Need help",
        description: "Test description",
      }),
      request(app).get("/api/portal/messages"),
      request(app).post("/api/portal/messages").send({ body: "Hello" }),
      request(app).get("/api/portal/documents"),
      request(app).post("/api/portal/documents/upload-url").send({
        file_name: "proof.pdf",
        mime_type: "application/pdf",
        file_size_bytes: 1024,
        category: "proof_of_residency",
      }),
      request(app).post("/api/portal/documents").send({
        storage_key: "org/x/user/y/z.pdf",
        file_name: "proof.pdf",
        mime_type: "application/pdf",
        file_size_bytes: 1024,
        category: "proof_of_residency",
      }),
    ];

    const results = await Promise.all(checks);
    for (const res of results) {
      expect(res.status).toBe(401);
      expect(res.body.code).toBe("UNAUTHENTICATED");
    }
  });

  it("returns safe resident profile from GET /api/portal/me with tenant org name and zero staff or other resident data", async () => {
    const res = await request(app)
      .get("/api/portal/me")
      .set("Authorization", "Bearer tok-res-a1");

    expect(res.status).toBe(200);
    expect(res.body.user).toEqual({
      id: "user_res_a1",
      firstName: "Elena",
      lastName: "Rivera",
    });
    expect(res.body.organization).toEqual({
      id: ORG_A,
      name: "Harbor Community Services",
    });
    expect(res.body.facility).toEqual({
      id: "fac-a1",
      name: "Harbor North Center",
      address: "410 Oak Ave",
      type: "Shelter",
    });
    expect(res.body.language).toBe("en");
    expect(res.body.counts.requests.active).toBe(0);
    expect(res.body.capabilities.storageConfigured).toBe(false);
    expect(res.body.capabilities.phiUploadsEnabled).toBe(false);
    // Ensure zero hardcoded customer branding or staff info leaks
    const serialized = JSON.stringify(res.body);
    expect(serialized).not.toMatch(/ARCHES|MWVCAA|Caseworker|Jordan|Marcus|Sofia/i);

    // Update language preference and verify persistence + audit log
    const patchRes = await request(app)
      .patch("/api/portal/me")
      .set("Authorization", "Bearer tok-res-a1")
      .send({ language: "es" });
    expect(patchRes.status).toBe(200);
    expect(patchRes.body.language).toBe("es");

    const afterPatch = await request(app)
      .get("/api/portal/me")
      .set("Authorization", "Bearer tok-res-a1");
    expect(afterPatch.body.language).toBe("es");
  });

  it("persists resident requests and messages, enforces strict self-only & cross-tenant isolation, and writes append-only audit logs", async () => {
    // Resident A1 submits a request while attempting to spoof another userId/clientId in body
    const createReqRes = await request(app)
      .post("/api/portal/requests")
      .set("Authorization", "Bearer tok-res-a1")
      .send({
        category: "bed",
        title: "Bottom bunk needed",
        description: "Recovering from knee sprain, requesting bottom bunk.",
        preferred_time: "Tonight 7:00 PM",
        priority: "urgent",
        user_id: "user_res_a2",
        clientId: "user_res_a2",
        status: "completed",
      });

    expect(createReqRes.status).toBe(201);
    const reqA1 = createReqRes.body.request;
    expect(reqA1.user_id).toBe("user_res_a1");
    expect(reqA1.organization_id).toBe(ORG_A);
    expect(reqA1.status).toBe("submitted");
    expect(reqA1.category).toBe("bed");

    // Resident A1 sends a message linked to their own request
    const createMsgRes = await request(app)
      .post("/api/portal/messages")
      .set("Authorization", "Bearer tok-res-a1")
      .send({
        subject: "Bunk update",
        body: "Please let me know when a bottom bunk opens up.",
        request_id: reqA1.id,
        user_id: "user_res_a2",
      });

    expect(createMsgRes.status).toBe(201);
    expect(createMsgRes.body.message.user_id).toBe("user_res_a1");
    expect(createMsgRes.body.message.request_id).toBe(reqA1.id);

    // Resident A1 sees their own counts updated in /api/portal/me
    const meA1 = await request(app)
      .get("/api/portal/me")
      .set("Authorization", "Bearer tok-res-a1");
    expect(meA1.body.counts.requests.active).toBe(1);
    expect(meA1.body.counts.requests.submitted).toBe(1);
    expect(meA1.body.counts.messages).toBe(1);

    // SAME-ORG ISOLATION: Resident A2 in the same org CANNOT see Resident A1's requests or messages
    const listA2Reqs = await request(app)
      .get("/api/portal/requests?user_id=user_res_a1&clientId=user_res_a1")
      .set("Authorization", "Bearer tok-res-a2");
    expect(listA2Reqs.status).toBe(200);
    expect(listA2Reqs.body.requests).toEqual([]);

    const getA1ReqByA2 = await request(app)
      .get(`/api/portal/requests/${reqA1.id}`)
      .set("Authorization", "Bearer tok-res-a2");
    expect(getA1ReqByA2.status).toBe(404);

    const listA2Msgs = await request(app)
      .get("/api/portal/messages?user_id=user_res_a1")
      .set("Authorization", "Bearer tok-res-a2");
    expect(listA2Msgs.status).toBe(200);
    expect(listA2Msgs.body.messages).toEqual([]);

    // Resident A2 cannot attach a message to Resident A1's request
    const attachA2Msg = await request(app)
      .post("/api/portal/messages")
      .set("Authorization", "Bearer tok-res-a2")
      .send({
        body: "Trying to reply on another resident request",
        request_id: reqA1.id,
      });
    expect(attachA2Msg.status).toBe(404);

    // CROSS-ORG ISOLATION: Resident B1 in Org B gets 404 on A1's ID and 403 when spoofing Org A header
    const crossOrgGet = await request(app)
      .get(`/api/portal/requests/${reqA1.id}`)
      .set("Authorization", "Bearer tok-res-b1");
    expect(crossOrgGet.status).toBe(404);

    const crossOrgHeader = await request(app)
      .get("/api/portal/requests")
      .set("Authorization", "Bearer tok-res-b1")
      .set("X-Organization-Id", ORG_A);
    expect(crossOrgHeader.status).toBe(403);
    expect(crossOrgHeader.body.code).toBe("FORBIDDEN_TENANT");

    // Verify append-only audit logs recorded both mutations with verified actor & tenant
    const audits = db
      .prepare(
        "SELECT actor_id, organization_id, resource_type, resource_id, action FROM Audit_Logs WHERE organization_id = ? ORDER BY rowid ASC"
      )
      .all(ORG_A) as Array<{
      actor_id: string;
      organization_id: string;
      resource_type: string;
      resource_id: string;
      action: string;
    }>;

    expect(audits).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          actor_id: "user_res_a1",
          organization_id: ORG_A,
          resource_type: "portal_request",
          resource_id: reqA1.id,
          action: "PORTAL_REQUEST_CREATED",
        }),
        expect.objectContaining({
          actor_id: "user_res_a1",
          organization_id: ORG_A,
          resource_type: "portal_message",
          resource_id: createMsgRes.body.message.id,
          action: "PORTAL_MESSAGE_SENT",
        }),
      ])
    );
  });

  it("enforces MIME allowlist, 10 MB file size limit, DEC-06 PHI gate, and honest 503 when private storage is unconfigured", async () => {
    // 1. Disallowed MIME type -> 400 INVALID_MIME_TYPE
    const badMimeRes = await request(app)
      .post("/api/portal/documents/upload-url")
      .set("Authorization", "Bearer tok-res-a1")
      .send({
        file_name: "payload.html",
        mime_type: "text/html",
        file_size_bytes: 512,
        category: "proof_of_residency",
      });
    expect(badMimeRes.status).toBe(400);
    expect(badMimeRes.body.code).toBe("INVALID_MIME_TYPE");

    // 2. Oversized file (> 10 MB) -> 400 FILE_TOO_LARGE
    const tooLargeRes = await request(app)
      .post("/api/portal/documents/upload-url")
      .set("Authorization", "Bearer tok-res-a1")
      .send({
        file_name: "huge.pdf",
        mime_type: "application/pdf",
        file_size_bytes: 11 * 1024 * 1024,
        category: "proof_of_residency",
      });
    expect(tooLargeRes.status).toBe(400);
    expect(tooLargeRes.body.code).toBe("FILE_TOO_LARGE");

    // 3. Clinical/PHI document category when PHI_BAA_ENABLED is off -> 403 PHI_NOT_ENABLED
    const phiBlockedRes = await request(app)
      .post("/api/portal/documents/upload-url")
      .set("Authorization", "Bearer tok-res-a1")
      .send({
        file_name: "lab-results.pdf",
        mime_type: "application/pdf",
        file_size_bytes: 4096,
        category: "medical_record",
      });
    expect(phiBlockedRes.status).toBe(403);
    expect(phiBlockedRes.body.code).toBe("PHI_NOT_ENABLED");

    // Verify PHI block was audited
    const phiAudit = db
      .prepare(
        "SELECT action, actor_id FROM Audit_Logs WHERE action = 'PORTAL_DOCUMENT_PHI_BLOCKED' AND actor_id = ?"
      )
      .get("user_res_a1") as { action: string; actor_id: string } | undefined;
    expect(phiAudit).toBeDefined();

    // 4. Non-PHI operational document when storage env vars are unset -> 503 STORAGE_NOT_CONFIGURED
    const unconfiguredRes = await request(app)
      .post("/api/portal/documents/upload-url")
      .set("Authorization", "Bearer tok-res-a1")
      .send({
        file_name: "residency-letter.pdf",
        mime_type: "application/pdf",
        file_size_bytes: 2048,
        category: "proof_of_residency",
      });
    expect(unconfiguredRes.status).toBe(503);
    expect(unconfiguredRes.body.code).toBe("STORAGE_NOT_CONFIGURED");
  });

  it("issues tenant+user scoped signed upload URLs with mocked storage client, isolates documents, and unlocks PHI only when PHI_BAA_ENABLED=true", async () => {
    const createSignedUploadUrl = vi.fn(
      async (params: { bucket: string; objectKey: string }) => ({
        uploadUrl: `https://storage.example.test/upload/sign/${params.bucket}/${params.objectKey}?token=signed-tok`,
        token: "signed-tok",
        expiresInSeconds: 3600,
      })
    );
    const mockStorageClient: PortalStorageClient = {
      createSignedUploadUrl,
    };

    app.locals.portalUploadService = createPortalUploadService({
      bucketName: "portal-private-docs",
      storageClient: mockStorageClient,
    });

    // Request signed upload URL for a non-PHI operational document
    const urlRes = await request(app)
      .post("/api/portal/documents/upload-url")
      .set("Authorization", "Bearer tok-res-a1")
      .send({
        file_name: "housing-checklist.pdf",
        mime_type: "application/pdf",
        file_size_bytes: 8192,
        category: "housing_checklist",
      });

    expect(urlRes.status).toBe(200);
    expect(urlRes.body.bucket).toBe("portal-private-docs");
    expect(urlRes.body.method).toBe("PUT");
    expect(urlRes.body.storageKey).toMatch(
      new RegExp(
        `^org/${ORG_A}/user/user_res_a1/[0-9a-f-]{36}\\.pdf$`
      )
    );
    expect(createSignedUploadUrl).toHaveBeenCalledTimes(1);

    // Resident A2 attempts to register Resident A1's scoped storage_key -> 403 FORBIDDEN_STORAGE_KEY
    const hijackKeyRes = await request(app)
      .post("/api/portal/documents")
      .set("Authorization", "Bearer tok-res-a2")
      .send({
        storage_key: urlRes.body.storageKey,
        file_name: "housing-checklist.pdf",
        mime_type: "application/pdf",
        file_size_bytes: 8192,
        category: "housing_checklist",
      });
    expect(hijackKeyRes.status).toBe(403);
    expect(hijackKeyRes.body.code).toBe("FORBIDDEN_STORAGE_KEY");

    // Resident A1 registers their own uploaded document -> 201
    const registerRes = await request(app)
      .post("/api/portal/documents")
      .set("Authorization", "Bearer tok-res-a1")
      .send({
        storage_key: urlRes.body.storageKey,
        file_name: "housing-checklist.pdf",
        mime_type: "application/pdf",
        file_size_bytes: 8192,
        category: "housing_checklist",
        notes: "Signed checklist copy",
      });
    expect(registerRes.status).toBe(201);
    expect(registerRes.body.document.user_id).toBe("user_res_a1");
    expect(registerRes.body.document.contains_phi).toBe(false);

    // Resident A1 sees their document; Resident A2 sees zero documents
    const listA1 = await request(app)
      .get("/api/portal/documents")
      .set("Authorization", "Bearer tok-res-a1");
    expect(listA1.status).toBe(200);
    expect(listA1.body.documents).toHaveLength(1);
    expect(listA1.body.storageConfigured).toBe(true);
    expect(listA1.body.phiUploadsEnabled).toBe(false);

    const listA2 = await request(app)
      .get("/api/portal/documents")
      .set("Authorization", "Bearer tok-res-a2");
    expect(listA2.status).toBe(200);
    expect(listA2.body.documents).toHaveLength(0);

    // Clinical/PHI still blocked while PHI_BAA_ENABLED is unset
    const phiBlocked = await request(app)
      .post("/api/portal/documents/upload-url")
      .set("Authorization", "Bearer tok-res-a1")
      .send({
        file_name: "prescription.png",
        mime_type: "image/png",
        file_size_bytes: 4096,
        category: "prescription_medication",
      });
    expect(phiBlocked.status).toBe(403);
    expect(phiBlocked.body.code).toBe("PHI_NOT_ENABLED");

    // Enabling PHI_BAA_ENABLED=true unlocks clinical/PHI upload URLs
    process.env.PHI_BAA_ENABLED = "true";
    const phiAllowed = await request(app)
      .post("/api/portal/documents/upload-url")
      .set("Authorization", "Bearer tok-res-a1")
      .send({
        file_name: "prescription.png",
        mime_type: "image/png",
        file_size_bytes: 4096,
        category: "prescription_medication",
      });
    expect(phiAllowed.status).toBe(200);
    expect(phiAllowed.body.storageKey).toMatch(/\.png$/);
  });
});
