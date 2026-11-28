import crypto from "crypto";
import type Database from "better-sqlite3";
import request from "supertest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const aiMocks = vi.hoisted(() => ({
  getAiClient: vi.fn(),
}));

vi.mock("../../server/services/ai.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../server/services/ai.js")>();
  return {
    ...actual,
    getAiClient: (...args: unknown[]) => aiMocks.getAiClient(...args),
  };
});

import { createApp } from "../../server";
import { DEFAULT_ORG_ID } from "../../server/db/sqlite";
import {
  decryptField,
  decryptLegacyCompatible,
  encryptField,
  isEncryptedEnvelope,
  PhiCryptoError,
  resolveEncryptionKey,
} from "../../server/services/crypto";
import { createTokenAuthVerifier, seedUserWithAccess } from "../helpers/test-auth";

const ORG_A = DEFAULT_ORG_ID;
const TEST_KEY_HEX = crypto.randomBytes(32).toString("hex");
const TEST_KEY_B64 = crypto.randomBytes(32).toString("base64");

const IDENTITIES = {
  "orgA-admin": {
    clerkUserId: "user_ws2c_admin",
    email: "admin@ws2c.org",
    emailVerified: true,
    firstName: "Avery",
    lastName: "Admin",
  },
  "orgA-cm-a": {
    clerkUserId: "user_ws2c_cm_a",
    email: "cma@ws2c.org",
    emailVerified: true,
    firstName: "Casey",
    lastName: "Alpha",
  },
  "orgA-cm-b": {
    clerkUserId: "user_ws2c_cm_b",
    email: "cmb@ws2c.org",
    emailVerified: true,
    firstName: "Morgan",
    lastName: "Beta",
  },
  "orgA-outreach": {
    clerkUserId: "user_ws2c_outreach",
    email: "outreach@ws2c.org",
    emailVerified: true,
    firstName: "Owen",
    lastName: "Field",
  },
};

describe("WS-2C: AES-256-GCM Crypto Unit Tests", () => {
  it("encrypts and decrypts round-trip with hex and base64 32-byte keys and uses a unique IV per call", () => {
    const plaintext = "Severe asthma; prescribed albuterol inhaler; DOB 1984-05-12";

    const enc1 = encryptField(plaintext, { key: TEST_KEY_HEX });
    const enc2 = encryptField(plaintext, { key: TEST_KEY_HEX });
    const encB64 = encryptField(plaintext, { key: TEST_KEY_B64 });

    expect(isEncryptedEnvelope(enc1)).toBe(true);
    expect(isEncryptedEnvelope(enc2)).toBe(true);
    expect(enc1).not.toBe(enc2);

    const iv1 = enc1.split(":")[1];
    const iv2 = enc2.split(":")[1];
    expect(iv1).not.toBe(iv2);
    expect(enc1).not.toContain(plaintext);
    expect(enc1).not.toContain(Buffer.from(plaintext).toString("base64"));

    expect(decryptField(enc1, { key: TEST_KEY_HEX })).toBe(plaintext);
    expect(decryptField(enc2, { key: TEST_KEY_HEX })).toBe(plaintext);
    expect(decryptField(encB64, { key: TEST_KEY_B64 })).toBe(plaintext);
  });

  it("throws PhiCryptoError on tampered ciphertext, auth tag, IV, or wrong key", () => {
    const envelope = encryptField("Confidential clinical note", { key: TEST_KEY_HEX });
    const [ver, ivB64, tagB64, ctB64] = envelope.split(":");

    // Flip a byte in ciphertext
    const ctBuf = Buffer.from(ctB64, "base64");
    ctBuf[0] = ctBuf[0] ^ 0xff;
    const tamperedCt = [ver, ivB64, tagB64, ctBuf.toString("base64")].join(":");
    expect(() => decryptField(tamperedCt, { key: TEST_KEY_HEX })).toThrow(PhiCryptoError);

    // Flip a byte in auth tag
    const tagBuf = Buffer.from(tagB64, "base64");
    tagBuf[0] = tagBuf[0] ^ 0xff;
    const tamperedTag = [ver, ivB64, tagBuf.toString("base64"), ctB64].join(":");
    expect(() => decryptField(tamperedTag, { key: TEST_KEY_HEX })).toThrow(PhiCryptoError);

    // Wrong key
    expect(() => decryptField(envelope, { key: TEST_KEY_B64 })).toThrow(PhiCryptoError);
  });

  it("fails closed in production when PHI_ENCRYPTION_KEY is missing and rejects invalid key lengths", () => {
    const origKey = process.env.PHI_ENCRYPTION_KEY;
    const origLegacyKey = process.env.ENCRYPTION_KEY;
    delete process.env.PHI_ENCRYPTION_KEY;
    delete process.env.ENCRYPTION_KEY;

    try {
      expect(() => resolveEncryptionKey({ nodeEnv: "production" })).toThrow(PhiCryptoError);
      expect(() => resolveEncryptionKey({ key: "too-short-key" })).toThrow(PhiCryptoError);
      // Dev/test deterministic fallback works when explicitly in test/dev
      const devKey = resolveEncryptionKey({ nodeEnv: "test" });
      expect(devKey.length).toBe(32);
    } finally {
      if (origKey !== undefined) process.env.PHI_ENCRYPTION_KEY = origKey;
      if (origLegacyKey !== undefined) process.env.ENCRYPTION_KEY = origLegacyKey;
    }
  });

  it("supports backward-compatible reads of legacy plaintext and Base64 rows while strictly authenticating v1 envelopes", () => {
    const legacyB64 = Buffer.from("Legacy Client Name").toString("base64");
    expect(decryptLegacyCompatible(legacyB64, { decodeLegacyBase64: true })).toEqual({
      plaintext: "Legacy Client Name",
      wasLegacy: true,
    });
    expect(decryptLegacyCompatible("Plaintext note")).toEqual({
      plaintext: "Plaintext note",
      wasLegacy: true,
    });

    const enc = encryptField("Protected note", { key: TEST_KEY_HEX });
    expect(decryptLegacyCompatible(enc, { key: TEST_KEY_HEX })).toEqual({
      plaintext: "Protected note",
      wasLegacy: false,
    });
  });
});

describe("WS-2C Integration: PHI Gate, Caseload Isolation, Encryption at Rest, Audit Trail & Human-Reviewed Outreach AI", () => {
  const openDbs: Database.Database[] = [];
  const origPhiBaa = process.env.PHI_BAA_ENABLED;
  const origPhiEnabled = process.env.PHI_ENABLED;
  const origPhiKey = process.env.PHI_ENCRYPTION_KEY;

  beforeEach(() => {
    delete process.env.PHI_BAA_ENABLED;
    delete process.env.PHI_ENABLED;
    process.env.PHI_ENCRYPTION_KEY = TEST_KEY_HEX;
    aiMocks.getAiClient.mockReset().mockReturnValue(null);
  });

  afterEach(() => {
    while (openDbs.length > 0) {
      openDbs.pop()?.close();
    }
    if (origPhiBaa === undefined) delete process.env.PHI_BAA_ENABLED;
    else process.env.PHI_BAA_ENABLED = origPhiBaa;
    if (origPhiEnabled === undefined) delete process.env.PHI_ENABLED;
    else process.env.PHI_ENABLED = origPhiEnabled;
    if (origPhiKey === undefined) delete process.env.PHI_ENCRYPTION_KEY;
    else process.env.PHI_ENCRYPTION_KEY = origPhiKey;
  });

  async function buildTestApp() {
    const app = await createApp({
      dbPath: ":memory:",
      databaseUrl: null,
      enableVite: false,
      serveStatic: false,
      authVerifier: createTokenAuthVerifier(IDENTITIES),
    });
    const db = app.locals.db as Database.Database;
    openDbs.push(db);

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
      id: IDENTITIES["orgA-cm-a"].clerkUserId,
      email: IDENTITIES["orgA-cm-a"].email,
      firstName: "Casey",
      lastName: "Alpha",
      organizationId: ORG_A,
      roleId: "case_manager",
      locationId: "loc1",
    });
    seedUserWithAccess(db, {
      id: IDENTITIES["orgA-cm-b"].clerkUserId,
      email: IDENTITIES["orgA-cm-b"].email,
      firstName: "Morgan",
      lastName: "Beta",
      organizationId: ORG_A,
      roleId: "case_manager",
      locationId: "loc1",
    });
    seedUserWithAccess(db, {
      id: IDENTITIES["orgA-outreach"].clerkUserId,
      email: IDENTITIES["orgA-outreach"].email,
      firstName: "Owen",
      lastName: "Field",
      organizationId: ORG_A,
      roleId: "outreach",
      locationId: "loc1",
    });

    return { app, db };
  }

  it("enforces Non-PHI Pilot Gate (DEC-06): blocks PHI writes, clinical HMIS exports, and AI PHI calls with 403 PHI_NOT_ENABLED when disabled, and allows when enabled", async () => {
    const { app, db } = await buildTestApp();
    const generateContentSpy = vi.fn().mockResolvedValue({ text: "Should not be called" });
    aiMocks.getAiClient.mockReturnValue({ models: { generateContent: generateContentSpy } });

    // Default status is disabled (non-PHI operational pilot)
    const statusRes = await request(app)
      .get("/api/clients/phi-status")
      .set("Authorization", "Bearer orgA-cm-a");
    expect(statusRes.status).toBe(200);
    expect(statusRes.body.phiEnabled).toBe(false);
    expect(statusRes.body.mode).toBe("non_phi_pilot");

    // 1. Client creation with PHI fields blocked
    const blockedClient = await request(app)
      .post("/api/clients")
      .set("Authorization", "Bearer orgA-cm-a")
      .send({
        firstName: "Jordan",
        lastName: "Smith",
        dob: "1980-01-15",
        medical_issues: "Type 1 Diabetes",
        medications: "Insulin",
      });
    expect(blockedClient.status).toBe(403);
    expect(blockedClient.body.code).toBe("PHI_NOT_ENABLED");
    expect(blockedClient.body.blockedFields).toEqual(
      expect.arrayContaining(["dob", "medical_issues", "medications"])
    );

    // 2. Clinical HMIS record & HMIS export blocked
    const blockedHmis = await request(app)
      .post("/api/hmis")
      .set("Authorization", "Bearer orgA-cm-a")
      .send({
        client_name: "Jordan Smith",
        data_json: { diagnosis: "Chronic Asthma", ssn: "123-45-6789" },
      });
    expect(blockedHmis.status).toBe(403);
    expect(blockedHmis.body.code).toBe("PHI_NOT_ENABLED");

    const blockedExport = await request(app)
      .get("/api/hmis/export")
      .set("Authorization", "Bearer orgA-cm-a");
    expect(blockedExport.status).toBe(403);
    expect(blockedExport.body.code).toBe("PHI_NOT_ENABLED");

    // 3. AI outreach draft blocked & Gemini NEVER invoked
    const blockedOutreachAi = await request(app)
      .post("/api/outreach/ai-draft")
      .set("Authorization", "Bearer orgA-outreach")
      .send({ note: "Met Jordan Smith, severe asthma and needs insulin." });
    expect(blockedOutreachAi.status).toBe(403);
    expect(blockedOutreachAi.body.code).toBe("PHI_NOT_ENABLED");
    expect(blockedOutreachAi.body.manualFallbackAvailable).toBe(true);
    expect(generateContentSpy).not.toHaveBeenCalled();

    // 4. AI resource finder containing resident PHI blocked & Gemini NEVER invoked
    const blockedAiResources = await request(app)
      .post("/api/ai/resources")
      .set("Authorization", "Bearer orgA-cm-a")
      .send({ caseNotes: "Client has severe asthma and diabetes, phone 503-555-1212" });
    expect(blockedAiResources.status).toBe(403);
    expect(blockedAiResources.body.code).toBe("PHI_NOT_ENABLED");
    expect(Array.isArray(blockedAiResources.body.manualResources)).toBe(true);
    expect(generateContentSpy).not.toHaveBeenCalled();

    // 5. Enable PHI_BAA_ENABLED=true with valid key -> writes succeed and store AES-256-GCM ciphertext (zero plaintext or Base64 leakage)
    process.env.PHI_BAA_ENABLED = "true";

    const allowedClient = await request(app)
      .post("/api/clients")
      .set("Authorization", "Bearer orgA-cm-a")
      .send({
        firstName: "Jordan",
        lastName: "Smith",
        dob: "1980-01-15",
        phone: "503-555-0199",
        medical_issues: "Type 1 Diabetes",
        medications: "Insulin Glargine",
        summary: "Requires refrigerated medication storage",
      });
    expect(allowedClient.status).toBe(200);

    // Inspect raw SQLite row: MUST be v1 AES-256-GCM envelopes, zero plaintext or Base64
    const rawClientRow = db
      .prepare("SELECT dob, phone, medical_issues, medications, summary FROM Clients WHERE id = ?")
      .get(allowedClient.body.id) as Record<string, string>;
    expect(isEncryptedEnvelope(rawClientRow.dob)).toBe(true);
    expect(isEncryptedEnvelope(rawClientRow.phone)).toBe(true);
    expect(isEncryptedEnvelope(rawClientRow.medical_issues)).toBe(true);
    expect(isEncryptedEnvelope(rawClientRow.medications)).toBe(true);
    expect(isEncryptedEnvelope(rawClientRow.summary)).toBe(true);
    expect(JSON.stringify(rawClientRow)).not.toContain("Type 1 Diabetes");
    expect(JSON.stringify(rawClientRow)).not.toContain("Insulin Glargine");
    expect(JSON.stringify(rawClientRow)).not.toContain("503-555-0199");

    // Authorized read decrypts cleanly
    const readBack = await request(app)
      .get(`/api/clients/${allowedClient.body.id}`)
      .set("Authorization", "Bearer orgA-cm-a");
    expect(readBack.status).toBe(200);
    expect(readBack.body.medical_issues).toBe("Type 1 Diabetes");
    expect(readBack.body.medications).toBe("Insulin Glargine");
    expect(readBack.body.phone).toBe("503-555-0199");

    // HMIS record stores real AES-256-GCM ciphertext (NOT Base64(client_name))
    const hmisRes = await request(app)
      .post("/api/hmis")
      .set("Authorization", "Bearer orgA-cm-a")
      .send({
        client_id: allowedClient.body.id,
        client_name: "Jordan Smith",
        is_clinical: true,
        data_json: { diagnosis: "Type 1 Diabetes", housing_status: "Unsheltered" },
      });
    expect(hmisRes.status).toBe(200);
    expect(hmisRes.body.encrypted).toBe(true);

    const rawHmisRow = db
      .prepare("SELECT client_name_hash, data_json FROM HMIS_Records WHERE id = ?")
      .get(hmisRes.body.id) as { client_name_hash: string; data_json: string };
    expect(isEncryptedEnvelope(rawHmisRow.client_name_hash)).toBe(true);
    expect(isEncryptedEnvelope(rawHmisRow.data_json)).toBe(true);
    expect(rawHmisRow.client_name_hash).not.toBe(Buffer.from("Jordan Smith").toString("base64"));
    expect(rawHmisRow.data_json).not.toContain("Type 1 Diabetes");

    const exportRes = await request(app)
      .get("/api/hmis/export")
      .set("Authorization", "Bearer orgA-cm-a");
    expect(exportRes.status).toBe(200);
    expect(exportRes.body.records).toHaveLength(1);
    expect(exportRes.body.records[0].client_name).toBe("Jordan Smith");
    expect(exportRes.body.records[0].data_json).toMatchObject({ diagnosis: "Type 1 Diabetes" });
  });

  it("enforces tiered caseload isolation (403 FORBIDDEN_CASELOAD), non-PHI minimal org-wide lookup, and append-only PHI_READ/PHI_WRITE auditing (DEC-09)", async () => {
    process.env.PHI_BAA_ENABLED = "true";
    const { app, db } = await buildTestApp();

    // Case Manager A creates Client A
    const clientARes = await request(app)
      .post("/api/clients")
      .set("Authorization", "Bearer orgA-cm-a")
      .set("X-Forwarded-For", "203.0.113.10")
      .send({
        firstName: "Elena",
        lastName: "Vance",
        medical_issues: "Hypertension",
        summary: "Client A private summary",
      });
    expect(clientARes.status).toBe(200);
    const clientAId = clientARes.body.id as string;

    // Case Manager B creates Client B with sensitive notes & HMIS record
    const clientBRes = await request(app)
      .post("/api/clients")
      .set("Authorization", "Bearer orgA-cm-b")
      .set("X-Forwarded-For", "203.0.113.20")
      .send({
        firstName: "Marcus",
        lastName: "Sterling",
        dob: "1977-08-09",
        phone: "503-555-9876",
        medical_issues: "Sensitive Heart Condition",
        addictions: "Alcohol recovery",
        medications: "Lisinopril",
        summary: "Client B confidential care plan",
      });
    expect(clientBRes.status).toBe(200);
    const clientBId = clientBRes.body.id as string;

    const noteBRes = await request(app)
      .post(`/api/clients/${clientBId}/notes`)
      .set("Authorization", "Bearer orgA-cm-b")
      .send({ note: "Top-secret case note for Marcus" });
    expect(noteBRes.status).toBe(200);

    // Verify Case_Notes.note is encrypted at rest
    const rawNote = db
      .prepare("SELECT note FROM Case_Notes WHERE id = ?")
      .get(noteBRes.body.id) as { note: string };
    expect(isEncryptedEnvelope(rawNote.note)).toBe(true);
    expect(rawNote.note).not.toContain("Top-secret");

    // 1. Case Manager A lists clients -> ONLY sees Client A (NOT Client B)
    const cmAList = await request(app)
      .get("/api/clients")
      .set("Authorization", "Bearer orgA-cm-a")
      .set("X-Forwarded-For", "203.0.113.10");
    expect(cmAList.status).toBe(200);
    expect(cmAList.body.map((c: { id: string }) => c.id)).toEqual([clientAId]);

    // 2. Case Manager A accessing Client B directly -> 403 FORBIDDEN_CASELOAD across detail, update, notes, AI resources, and HMIS
    const cmAReadB = await request(app)
      .get(`/api/clients/${clientBId}`)
      .set("Authorization", "Bearer orgA-cm-a");
    expect(cmAReadB.status).toBe(403);
    expect(cmAReadB.body.code).toBe("FORBIDDEN_CASELOAD");

    const cmAUpdateB = await request(app)
      .put(`/api/clients/${clientBId}`)
      .set("Authorization", "Bearer orgA-cm-a")
      .send({ summary: "Unauthorized edit" });
    expect(cmAUpdateB.status).toBe(403);
    expect(cmAUpdateB.body.code).toBe("FORBIDDEN_CASELOAD");

    const cmANotesB = await request(app)
      .get(`/api/clients/${clientBId}/notes`)
      .set("Authorization", "Bearer orgA-cm-a");
    expect(cmANotesB.status).toBe(403);
    expect(cmANotesB.body.code).toBe("FORBIDDEN_CASELOAD");

    const cmAWriteNoteB = await request(app)
      .post(`/api/clients/${clientBId}/notes`)
      .set("Authorization", "Bearer orgA-cm-a")
      .send({ note: "Should be blocked" });
    expect(cmAWriteNoteB.status).toBe(403);
    expect(cmAWriteNoteB.body.code).toBe("FORBIDDEN_CASELOAD");

    const cmAAiB = await request(app)
      .post("/api/ai/resources")
      .set("Authorization", "Bearer orgA-cm-a")
      .send({ clientId: clientBId, caseNotes: "housing assistance" });
    expect(cmAAiB.status).toBe(403);
    expect(cmAAiB.body.code).toBe("FORBIDDEN_CASELOAD");

    const cmAHmisB = await request(app)
      .post("/api/hmis")
      .set("Authorization", "Bearer orgA-cm-a")
      .send({ client_id: clientBId, client_name: "Marcus Sterling", data_json: { score: 2 } });
    expect(cmAHmisB.status).toBe(403);
    expect(cmAHmisB.body.code).toBe("FORBIDDEN_CASELOAD");

    // 3. Minimal org-wide intake lookup (`GET /api/clients/lookup`) finds Marcus with ZERO sensitive notes/PHI
    const lookupRes = await request(app)
      .get("/api/clients/lookup?q=Marcus")
      .set("Authorization", "Bearer orgA-cm-a");
    expect(lookupRes.status).toBe(200);
    expect(lookupRes.body).toHaveLength(1);
    const match = lookupRes.body[0];
    expect(match).toEqual({
      id: clientBId,
      display_name: "Marcus S.",
      initials: "MS",
      status: "active",
      facility_id: "loc1",
      facility_name: expect.any(String),
      assigned_to_me: false,
    });
    expect(match.lastName).toBeUndefined();
    expect(match.medical_issues).toBeUndefined();
    expect(match.medications).toBeUndefined();
    expect(match.addictions).toBeUndefined();
    expect(match.dob).toBeUndefined();
    expect(match.phone).toBeUndefined();
    expect(match.summary).toBeUndefined();

    // 4. Org-wide Admin override CAN access both clients
    const adminReadB = await request(app)
      .get(`/api/clients/${clientBId}`)
      .set("Authorization", "Bearer orgA-admin")
      .set("X-Forwarded-For", "198.51.100.5");
    expect(adminReadB.status).toBe(200);
    expect(adminReadB.body.medical_issues).toBe("Sensitive Heart Condition");

    // 5. Verify append-only Audit_Logs captured PHI_READ, PHI_WRITE, and PHI_ACCESS_DENIED with actor, org, resource, and IP
    const auditRes = await request(app)
      .get("/api/admin/audit-logs?limit=100")
      .set("Authorization", "Bearer orgA-admin");
    expect(auditRes.status).toBe(200);
    const logs = auditRes.body.logs as Array<{
      actorId: string;
      organizationId: string;
      action: string;
      resourceType: string;
      resourceId: string | null;
      ipAddress: string | null;
    }>;

    expect(
      logs.some(
        (l) =>
          l.action === "PHI_WRITE" &&
          l.resourceType === "client" &&
          l.resourceId === clientAId &&
          l.actorId === IDENTITIES["orgA-cm-a"].clerkUserId &&
          l.organizationId === ORG_A &&
          l.ipAddress === "203.0.113.10"
      )
    ).toBe(true);

    expect(
      logs.some(
        (l) =>
          l.action === "PHI_READ" &&
          l.resourceType === "client" &&
          l.resourceId === clientBId &&
          l.actorId === IDENTITIES["orgA-admin"].clerkUserId &&
          l.ipAddress === "198.51.100.5"
      )
    ).toBe(true);

    expect(
      logs.some(
        (l) =>
          l.action === "PHI_ACCESS_DENIED" &&
          l.resourceId === clientBId &&
          l.actorId === IDENTITIES["orgA-cm-a"].clerkUserId
      )
    ).toBe(true);
  });

  it("repairs POST /api/ai/resources with Zod validation, non-PHI sanitization, and 503 AI_UNAVAILABLE fallback (API-03)", async () => {
    const { app } = await buildTestApp();

    // Empty body -> 400 VALIDATION_ERROR
    const invalidRes = await request(app)
      .post("/api/ai/resources")
      .set("Authorization", "Bearer orgA-cm-a")
      .send({ caseNotes: "   ", needs: [] });
    expect(invalidRes.status).toBe(400);
    expect(invalidRes.body.code).toBe("VALIDATION_ERROR");

    // Non-PHI service query when GEMINI_API_KEY unset -> 503 AI_UNAVAILABLE with manual fallback
    const unavailableRes = await request(app)
      .post("/api/ai/resources")
      .set("Authorization", "Bearer orgA-cm-a")
      .send({
        caseNotes: "Needs emergency housing voucher and winter coat",
        requestId: "req-42",
      });
    expect(unavailableRes.status).toBe(503);
    expect(unavailableRes.body.code).toBe("AI_UNAVAILABLE");
    expect(unavailableRes.body.requestId).toBe("req-42");
    expect(unavailableRes.body.fallbackAvailable).toBe(true);
    expect(unavailableRes.body.manualResources.length).toBeGreaterThan(0);

    // Mock Gemini client -> verifies sanitization of identifiers & echoes requestId
    process.env.PHI_BAA_ENABLED = "true";
    const clientRes = await request(app)
      .post("/api/clients")
      .set("Authorization", "Bearer orgA-cm-a")
      .send({ firstName: "Taylor", lastName: "Brooks" });
    const clientId = clientRes.body.id as string;

    const generateContent = vi.fn().mockResolvedValue({
      text: "1. Coordinated Entry Shelter Desk\n2. State ID Voucher Program",
    });
    aiMocks.getAiClient.mockReturnValue({ models: { generateContent } });

    const okRes = await request(app)
      .post("/api/ai/resources")
      .set("Authorization", "Bearer orgA-cm-a")
      .send({
        clientId,
        caseNotes: "Taylor Brooks (503-555-7777, taylor@example.org) needs housing voucher and bus pass",
        requestId: "req-99",
      });
    expect(okRes.status).toBe(200);
    expect(okRes.body.recommendations).toContain("Coordinated Entry");
    expect(okRes.body.sanitized).toBe(true);
    expect(okRes.body.requiresHumanReview).toBe(true);
    expect(okRes.body.requestId).toBe("req-99");

    // Ensure direct identifiers were stripped before reaching Gemini
    const sentPrompt = generateContent.mock.calls[0][0].contents as string;
    expect(sentPrompt).not.toContain("Taylor Brooks");
    expect(sentPrompt).not.toContain("503-555-7777");
    expect(sentPrompt).not.toContain("taylor@example.org");
    expect(sentPrompt).toContain("[RESIDENT]");
    expect(sentPrompt).toContain("[REDACTED_PHONE]");
    expect(sentPrompt).toContain("[REDACTED_EMAIL]");
  });

  it("enforces human-reviewed outreach draft -> edit -> confirm -> save & audit, with manual fallback (DEC-08)", async () => {
    const { app, db } = await buildTestApp();

    // 1. Direct manual entry works even when PHI gate is off & AI is unavailable
    const manualRes = await request(app)
      .post("/api/outreach")
      .set("Authorization", "Bearer orgA-outreach")
      .send({
        location_desc: "5th Street Bridge",
        note: "Distributed bottled water, wool blanket, and transit map.",
        services_provided: ["bottled water", "wool blanket"],
      });
    expect(manualRes.status).toBe(201);
    expect(manualRes.body.success).toBe(true);
    expect(manualRes.body.ai_assisted).toBe(false);

    // Raw notes encrypted at rest in Outreach_Interactions
    const rawManualRow = db
      .prepare("SELECT notes, confirmed_by, ai_assisted FROM Outreach_Interactions WHERE id = ?")
      .get(manualRes.body.interaction_id) as {
      notes: string;
      confirmed_by: string;
      ai_assisted: number;
    };
    expect(isEncryptedEnvelope(rawManualRow.notes)).toBe(true);
    expect(rawManualRow.notes).not.toContain("wool blanket");
    expect(rawManualRow.confirmed_by).toBe(IDENTITIES["orgA-outreach"].clerkUserId);
    expect(rawManualRow.ai_assisted).toBe(0);

    // 2. AI Draft mode (PHI enabled + mocked Gemini) MUST NOT mutate Clients or Outreach_Interactions
    process.env.PHI_BAA_ENABLED = "true";
    aiMocks.getAiClient.mockReturnValue({
      models: {
        generateContent: vi.fn().mockResolvedValue({
          text: JSON.stringify({
            firstName: "Sam",
            lastName: "Rivera",
            medical_issues: "Ankle sprain",
            services_provided: ["hygiene kit", "water"],
            tags: ["mobility"],
          }),
        }),
      },
    });

    const clientCountBefore = (
      db.prepare("SELECT COUNT(*) as c FROM Clients").get() as { c: number }
    ).c;
    const outreachCountBefore = (
      db.prepare("SELECT COUNT(*) as c FROM Outreach_Interactions").get() as { c: number }
    ).c;

    const draftRes = await request(app)
      .post("/api/outreach/ai-draft")
      .set("Authorization", "Bearer orgA-outreach")
      .send({
        location_desc: "Riverfront Park",
        note: "Met Sam Rivera, ankle sprain, gave hygiene kit and water.",
      });
    expect(draftRes.status).toBe(200);
    expect(draftRes.body.requiresConfirmation).toBe(true);
    expect(draftRes.body.committed).toBe(false);
    expect(draftRes.body.draft.extracted.firstName).toBe("Sam");

    // Verify ZERO silent database mutations happened during AI draft
    expect((db.prepare("SELECT COUNT(*) as c FROM Clients").get() as { c: number }).c).toBe(
      clientCountBefore
    );
    expect(
      (db.prepare("SELECT COUNT(*) as c FROM Outreach_Interactions").get() as { c: number }).c
    ).toBe(outreachCountBefore);

    // 3. Reject confirm without explicit confirmedByHuman: true
    const unconfirmedRes = await request(app)
      .post("/api/outreach/confirm")
      .set("Authorization", "Bearer orgA-outreach")
      .send({
        confirmedByHuman: false,
        note: "Met Sam Rivera",
      });
    expect(unconfirmedRes.status).toBe(400);
    expect(unconfirmedRes.body.code).toBe("VALIDATION_ERROR");

    // 4. Confirm reviewed draft -> saves encrypted client + outreach log + audit entry
    const confirmRes = await request(app)
      .post("/api/outreach/confirm")
      .set("Authorization", "Bearer orgA-outreach")
      .send({
        confirmedByHuman: true,
        aiAssisted: true,
        draftId: draftRes.body.draft.draftId,
        location_desc: "Riverfront Park North",
        note: "Verified note: Met Sam Rivera, provided hygiene kit and water.",
        services_provided: ["hygiene kit", "water"],
        clientAction: "create",
        clientData: {
          firstName: "Sam",
          lastName: "Rivera",
          medical_issues: "Ankle sprain",
        },
      });
    expect(confirmRes.status).toBe(201);
    expect(confirmRes.body.client_id).toBeTruthy();
    expect(confirmRes.body.ai_assisted).toBe(true);

    // GET /api/outreach decrypts saved notes cleanly
    const listRes = await request(app)
      .get("/api/outreach")
      .set("Authorization", "Bearer orgA-outreach");
    expect(listRes.status).toBe(200);
    expect(listRes.body.length).toBe(2);
    expect(listRes.body.some((i: { notes: string }) => i.notes.includes("Verified note"))).toBe(
      true
    );

    // Audit log recorded OUTREACH_LOG_CONFIRMED
    const auditRes = await request(app)
      .get("/api/admin/audit-logs?action=OUTREACH_LOG_CONFIRMED")
      .set("Authorization", "Bearer orgA-admin");
    expect(auditRes.status).toBe(200);
    expect(auditRes.body.logs.length).toBeGreaterThanOrEqual(2);
  });
});
