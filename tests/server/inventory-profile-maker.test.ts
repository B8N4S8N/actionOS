import type Database from "better-sqlite3";
import request from "supertest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../../server/app";
import { DEFAULT_ORG_ID } from "../../server/db/sqlite";
import type { VerifiedClerkIdentity } from "../../server/middleware/auth";
import { ensureInventoryProfileColumns } from "../../server/services/inventory";
import type { GenerativeAiClient } from "../../server/services/product-profile-agent";
import { createTokenAuthVerifier, seedUserWithAccess } from "../helpers/test-auth";

const ORG_A = DEFAULT_ORG_ID;
const ORG_B = "00000000-0000-4000-8000-000000000002";

const SAMPLE_IMAGE_DATA_URL = "data:image/jpeg;base64,/9j/4AAQSkZJRgABAQAAAQABAAD";

const IDENTITIES: Record<string, VerifiedClerkIdentity> = {
  "orgA-admin": {
    clerkUserId: "user_prof_orgA_admin",
    email: "admin.prof@orga.org",
    emailVerified: true,
    firstName: "Avery",
    lastName: "Admin",
  },
  "orgA-fac-loc1": {
    clerkUserId: "user_prof_orgA_fac1",
    email: "fac1.prof@orga.org",
    emailVerified: true,
    firstName: "Morgan",
    lastName: "Facilities",
  },
  "orgA-cm-loc1": {
    clerkUserId: "user_prof_orgA_cm1",
    email: "cm1.prof@orga.org",
    emailVerified: true,
    firstName: "Casey",
    lastName: "Reader",
  },
  "orgB-admin": {
    clerkUserId: "user_prof_orgB_admin",
    email: "admin.prof@orgb.org",
    emailVerified: true,
    firstName: "Taylor",
    lastName: "OrgB",
  },
};

describe("DEC-16 AI Agentic Camera Product Profile Maker (Server API & Service)", () => {
  const openDbs: Database.Database[] = [];
  let savedGeminiKey: string | undefined;

  beforeEach(() => {
    savedGeminiKey = process.env.GEMINI_API_KEY;
    delete process.env.GEMINI_API_KEY;
  });

  afterEach(() => {
    if (savedGeminiKey === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = savedGeminiKey;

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
      authVerifier: createTokenAuthVerifier(IDENTITIES),
    });
    const db = app.locals.db as Database.Database;
    openDbs.push(db);

    db.prepare(
      "INSERT OR IGNORE INTO Locations (id, organization_id, name, address, type) VALUES (?, ?, ?, ?, ?)"
    ).run("loc2", ORG_A, "North Annex", "200 Oak Ave", "Shelter");

    seedUserWithAccess(db, {
      id: IDENTITIES["orgA-admin"].clerkUserId,
      email: IDENTITIES["orgA-admin"].email!,
      firstName: "Avery",
      lastName: "Admin",
      organizationId: ORG_A,
      roleId: "admin",
      locationId: "loc1",
    });

    seedUserWithAccess(db, {
      id: IDENTITIES["orgA-fac-loc1"].clerkUserId,
      email: IDENTITIES["orgA-fac-loc1"].email!,
      firstName: "Morgan",
      lastName: "Facilities",
      organizationId: ORG_A,
      roleId: "facilities",
      locationId: "loc1",
    });

    seedUserWithAccess(db, {
      id: IDENTITIES["orgA-cm-loc1"].clerkUserId,
      email: IDENTITIES["orgA-cm-loc1"].email!,
      firstName: "Casey",
      lastName: "Reader",
      organizationId: ORG_A,
      roleId: "case_manager",
      locationId: "loc1",
    });

    seedUserWithAccess(db, {
      id: IDENTITIES["orgB-admin"].clerkUserId,
      email: IDENTITIES["orgB-admin"].email!,
      firstName: "Taylor",
      lastName: "OrgB",
      organizationId: ORG_B,
      roleId: "admin",
      locationId: "orgB_loc1",
    });

    return { app, db };
  }

  it("idempotently ensures profile metadata columns on the Inventory table", async () => {
    const { db } = await buildTestApp();
    ensureInventoryProfileColumns(db);
    ensureInventoryProfileColumns(db);

    const cols = db
      .prepare("PRAGMA table_info('Inventory')")
      .all() as Array<{ name: string }>;
    const names = new Set(cols.map((c) => c.name));
    expect(names.has("brand")).toBe(true);
    expect(names.has("sku_upc")).toBe(true);
    expect(names.has("unit_size")).toBe(true);
    expect(names.has("storage_notes")).toBe(true);
    expect(names.has("description")).toBe(true);
    expect(names.has("tags_json")).toBe(true);
    expect(names.has("profile_source")).toBe(true);
  });

  it("POST /api/inventory/profile/propose runs two-stage AI synthesis, detects existing catalog matches, and performs ZERO DB writes", async () => {
    const { app, db } = await buildTestApp();

    // Seed an existing item in Org A loc1 and an item in Org B to confirm tenant isolation
    const existingWaterRes = await request(app)
      .post("/api/inventory")
      .set("Authorization", "Bearer orgA-admin")
      .send({
        facility_id: "loc1",
        category: "Food",
        item_name: "Purified Drinking Water",
        quantity: 6,
        unit: "cases",
        low_stock_limit: 4,
        brand: "Kirkland Signature",
        sku_upc: "096619756803",
        unit_size: "40-pack / 16.9 oz bottles",
      });
    expect(existingWaterRes.status).toBe(200);
    const existingWaterId = existingWaterRes.body.id as string;

    const orgBItemRes = await request(app)
      .post("/api/inventory")
      .set("Authorization", "Bearer orgB-admin")
      .send({
        facility_id: "orgB_loc1",
        category: "Food",
        item_name: "Secret OrgB Ration",
        quantity: 10,
        unit: "boxes",
        sku_upc: "999999999999",
      });
    expect(orgBItemRes.status).toBe(200);
    const orgBItemId = orgBItemRes.body.id as string;

    // Mock a 2-stage Gemini AI client: Stage 1 Vision Extraction -> Stage 2 Profile Enrichment
    const generateContent = vi
      .fn()
      .mockResolvedValueOnce({
        text: JSON.stringify({
          scene_summary: "Two cases of Kirkland bottled water and three boxes of nitrile gloves.",
          products: [
            {
              raw_label_text: "Kirkland Signature Purified Water 40 x 16.9 fl oz UPC 096619756803",
              product_name_guess: "Purified Drinking Water",
              brand_guess: "Kirkland Signature",
              barcode_digits: "096619756803",
              pack_or_unit_size: "40-pack / 16.9 oz bottles",
              condition_or_expiry_cues: "Sealed cases, Best By 11/2028",
              visible_quantity: 2,
              visual_cues: "Two shrink-wrapped cases of bottled water",
              extraction_confidence: "high",
            },
            {
              raw_label_text: "Medline Nitrile Exam Gloves Powder-Free Large 100 Count",
              product_name_guess: "Nitrile Exam Gloves (Large)",
              brand_guess: "Medline",
              barcode_digits: "080196722344",
              pack_or_unit_size: "100-count box",
              condition_or_expiry_cues: "Unopened dispenser boxes",
              visible_quantity: 3,
              visual_cues: "Three blue cardboard glove boxes",
              extraction_confidence: "medium",
            },
          ],
        }),
      })
      .mockResolvedValueOnce({
        text: JSON.stringify({
          profiles: [
            {
              action: "restock_existing",
              matched_item_id: existingWaterId,
              match_reason: "Exact UPC match with existing Kirkland water entry",
              name: "Purified Drinking Water",
              brand: "Kirkland Signature",
              category: "Food",
              sku_upc: "096619756803",
              unit: "cases",
              unit_size: "40-pack / 16.9 oz bottles",
              suggested_min_threshold: 4,
              storage_notes: "Store off floor in cool, dry area",
              description: "Purified bottled drinking water for shelter hydration.",
              tags: ["hydration", "beverage", "shelf-stable"],
              estimated_quantity: 2,
              confidence: "high",
              agent_reasoning: "Matched UPC 096619756803 to existing catalog item and counted 2 sealed cases.",
            },
            {
              // Even if AI hallucinates an OrgB item ID, server reconciliation MUST ignore it!
              action: "restock_existing",
              matched_item_id: orgBItemId,
              name: "Nitrile Exam Gloves (Large)",
              brand: "Medline",
              category: "Medical",
              sku_upc: "080196722344",
              unit: "boxes",
              unit_size: "100-count box",
              suggested_min_threshold: 6,
              storage_notes: "Keep dry, ambient temp away from direct sunlight",
              description: "Powder-free large nitrile exam gloves for intake and clinic staff.",
              tags: ["ppe", "gloves", "hygiene"],
              estimated_quantity: 3,
              confidence: "medium",
              agent_reasoning: "Extracted Medline label and 100-count box size; no match in facility catalog.",
            },
          ],
        }),
      });

    const mockAiClient: GenerativeAiClient = {
      models: { generateContent },
    };
    app.locals.productProfileAiClient = mockAiClient;

    // Snapshot DB counts before propose
    const beforeItems = (
      db.prepare("SELECT COUNT(*) as c FROM Inventory").get() as { c: number }
    ).c;
    const beforeTxs = (
      db.prepare("SELECT COUNT(*) as c FROM Inventory_Transactions").get() as { c: number }
    ).c;
    const beforeAudits = (
      db.prepare("SELECT COUNT(*) as c FROM Audit_Logs").get() as { c: number }
    ).c;

    const proposeRes = await request(app)
      .post("/api/inventory/profile/propose")
      .set("Authorization", "Bearer orgA-fac-loc1")
      .send({
        imageBase64: SAMPLE_IMAGE_DATA_URL,
        mimeType: "image/jpeg",
        facilityId: "loc1",
        staffNotes: "Donation drop-off",
      });

    expect(proposeRes.status).toBe(200);
    expect(generateContent).toHaveBeenCalledTimes(2);
    expect(proposeRes.body.status).toBe("proposal");
    expect(proposeRes.body.requires_confirmation).toBe(true);
    expect(proposeRes.body.facility_id).toBe("loc1");
    expect(proposeRes.body.pipeline).toMatchObject({
      stages_completed: ["vision_extraction", "profile_enrichment_dedup"],
      detected_count: 2,
      matched_existing_count: 1,
      new_profile_count: 1,
    });

    expect(proposeRes.body.profiles).toHaveLength(2);
    expect(proposeRes.body.profiles[0]).toMatchObject({
      action: "restock_existing",
      match_status: "existing_restock",
      matched_item_id: existingWaterId,
      matched_current_quantity: 6,
      name: "Purified Drinking Water",
      brand: "Kirkland Signature",
      sku_upc: "096619756803",
      unit_size: "40-pack / 16.9 oz bottles",
      estimated_quantity: 2,
      confidence: "high",
    });

    // Cross-tenant hallucinated ID must be stripped and classified as new_product
    expect(proposeRes.body.profiles[1]).toMatchObject({
      action: "create_new",
      match_status: "new_product",
      matched_item_id: null,
      name: "Nitrile Exam Gloves (Large)",
      brand: "Medline",
      category: "Medical",
      sku_upc: "080196722344",
      unit_size: "100-count box",
      suggested_min_threshold: 6,
      storage_notes: "Keep dry, ambient temp away from direct sunlight",
      tags: ["ppe", "gloves", "hygiene"],
      estimated_quantity: 3,
      confidence: "medium",
    });

    // Strictly ZERO DB mutations during propose (DEC-08)
    const afterItems = (
      db.prepare("SELECT COUNT(*) as c FROM Inventory").get() as { c: number }
    ).c;
    const afterTxs = (
      db.prepare("SELECT COUNT(*) as c FROM Inventory_Transactions").get() as { c: number }
    ).c;
    const afterAudits = (
      db.prepare("SELECT COUNT(*) as c FROM Audit_Logs").get() as { c: number }
    ).c;
    expect(afterItems).toBe(beforeItems);
    expect(afterTxs).toBe(beforeTxs);
    expect(afterAudits).toBe(beforeAudits);
  });

  it("returns 503 AI_UNAVAILABLE with manualFallbackAllowed=true and pre-seeded/barcode-matched drafts when AI is missing or fails", async () => {
    const { app } = await buildTestApp();

    // Seed an existing item with SKU/UPC
    const seededRes = await request(app)
      .post("/api/inventory")
      .set("Authorization", "Bearer orgA-admin")
      .send({
        facility_id: "loc1",
        category: "Food",
        item_name: "Canned Black Beans",
        quantity: 14,
        unit: "cans",
        brand: "Goya",
        sku_upc: "041331024600",
        unit_size: "15.5 oz can",
      });
    expect(seededRes.status).toBe(200);

    // Case 1: GEMINI_API_KEY unset -> blank draft with barcode
    const missingKeyBlankRes = await request(app)
      .post("/api/inventory/profile/propose")
      .set("Authorization", "Bearer orgA-fac-loc1")
      .send({
        imageBase64: SAMPLE_IMAGE_DATA_URL,
        mimeType: "image/jpeg",
        facilityId: "loc1",
        barcode: "000111222333",
        staffNotes: "Unlabeled shelf box",
      });

    expect(missingKeyBlankRes.status).toBe(503);
    expect(missingKeyBlankRes.body).toMatchObject({
      code: "AI_UNAVAILABLE",
      manualFallbackAllowed: true,
      fallback: "manual",
      facility_id: "loc1",
    });
    expect(missingKeyBlankRes.body.draft_profiles).toHaveLength(1);
    expect(missingKeyBlankRes.body.draft_profiles[0]).toMatchObject({
      action: "create_new",
      match_status: "new_product",
      sku_upc: "000111222333",
      description: "Unlabeled shelf box",
    });

    // Case 2: GEMINI_API_KEY unset + barcode matches existing catalog item -> pre-seeded restock draft
    const barcodeMatchedRes = await request(app)
      .post("/api/inventory/profile/propose")
      .set("Authorization", "Bearer orgA-fac-loc1")
      .send({
        imageBase64: SAMPLE_IMAGE_DATA_URL,
        mimeType: "image/jpeg",
        facilityId: "loc1",
        barcode: "041331024600",
      });

    expect(barcodeMatchedRes.status).toBe(503);
    expect(barcodeMatchedRes.body.code).toBe("AI_UNAVAILABLE");
    expect(barcodeMatchedRes.body.manualFallbackAllowed).toBe(true);
    expect(barcodeMatchedRes.body.draft_profiles[0]).toMatchObject({
      action: "restock_existing",
      match_status: "existing_restock",
      matched_item_id: seededRes.body.id,
      name: "Canned Black Beans",
      brand: "Goya",
      sku_upc: "041331024600",
    });

    // Case 3: AI client throws transient error -> 503 AI_UNAVAILABLE with manualFallbackAllowed=true
    app.locals.productProfileAiClient = {
      models: {
        generateContent: vi.fn().mockRejectedValue(new Error("Gemini upstream timeout")),
      },
    } satisfies GenerativeAiClient;

    const failedCallRes = await request(app)
      .post("/api/inventory/profile/propose")
      .set("Authorization", "Bearer orgA-fac-loc1")
      .send({
        imageBase64: SAMPLE_IMAGE_DATA_URL,
        mimeType: "image/jpeg",
        facilityId: "loc1",
      });

    expect(failedCallRes.status).toBe(503);
    expect(failedCallRes.body.code).toBe("AI_UNAVAILABLE");
    expect(failedCallRes.body.manualFallbackAllowed).toBe(true);
    expect(failedCallRes.body.draft_profiles).toHaveLength(1);
  });

  it("POST /api/inventory/profile/commit atomically creates rich profiles and restocks matched items with audit logs and server-derived actors", async () => {
    const { app, db } = await buildTestApp();

    const existingItem = await request(app)
      .post("/api/inventory")
      .set("Authorization", "Bearer orgA-admin")
      .send({
        facility_id: "loc1",
        category: "Food",
        item_name: "Purified Drinking Water",
        quantity: 6,
        unit: "cases",
        low_stock_limit: 5,
      });
    expect(existingItem.status).toBe(200);
    const existingId = existingItem.body.id as string;

    // Commit 1 new rich profile + 1 matched restock with enrichment, attempting actor spoofing
    const commitRes = await request(app)
      .post("/api/inventory/profile/commit")
      .set("Authorization", "Bearer orgA-fac-loc1")
      .send({
        facility_id: "loc1",
        staff_id: "spoofed_staff_999",
        use_case: "Friday food bank delivery",
        brought_by: "Regional Food Bank",
        source: "ai_camera",
        profiles: [
          {
            action: "create_new",
            name: "Nitrile Exam Gloves (Large)",
            brand: "Medline",
            category: "Medical",
            sku_upc: "080196722344",
            unit: "boxes",
            unit_size: "100-count box",
            suggested_min_threshold: 6,
            storage_notes: "Keep dry, ambient temp",
            description: "Powder-free nitrile gloves",
            tags: ["ppe", "gloves"],
            quantity: 4,
            agent_reasoning: "Extracted from packaging photo.",
          },
          {
            action: "restock_existing",
            matched_item_id: existingId,
            enrich_existing: true,
            name: "Purified Drinking Water",
            brand: "Kirkland Signature",
            category: "Food",
            sku_upc: "096619756803",
            unit: "cases",
            unit_size: "40-pack / 16.9 oz bottles",
            suggested_min_threshold: 5,
            storage_notes: "Store off floor",
            tags: ["hydration"],
            quantity: 3,
          },
        ],
      });

    expect(commitRes.status).toBe(200);
    expect(commitRes.body).toMatchObject({
      success: true,
      facility_id: "loc1",
      created_count: 1,
      restocked_count: 1,
    });
    expect(commitRes.body.items).toHaveLength(2);

    const createdGloves = commitRes.body.items.find(
      (i: { item_name: string }) => i.item_name === "Nitrile Exam Gloves (Large)"
    );
    expect(createdGloves).toMatchObject({
      organization_id: ORG_A,
      location_id: "loc1",
      brand: "Medline",
      sku_upc: "080196722344",
      unit_size: "100-count box",
      storage_notes: "Keep dry, ambient temp",
      description: "Powder-free nitrile gloves",
      tags: ["ppe", "gloves"],
      quantity: 4,
      low_stock_limit: 6,
      profile_source: "ai_camera",
      updated_by: IDENTITIES["orgA-fac-loc1"].clerkUserId,
    });

    const restockedWater = commitRes.body.items.find(
      (i: { id: string }) => i.id === existingId
    );
    expect(restockedWater).toMatchObject({
      quantity: 9, // 6 + 3
      brand: "Kirkland Signature",
      sku_upc: "096619756803",
      unit_size: "40-pack / 16.9 oz bottles",
      storage_notes: "Store off floor",
      tags: ["hydration"],
      profile_source: "ai_enriched",
      updated_by: IDENTITIES["orgA-fac-loc1"].clerkUserId,
    });

    // Verify atomic Inventory_Transactions row derived staff_id and organization_id from authContext
    const txId = commitRes.body.transaction_id as string;
    const txRow = db
      .prepare("SELECT * FROM Inventory_Transactions WHERE id = ?")
      .get(txId) as {
      staff_id: string;
      organization_id: string;
      location_id: string;
      type: string;
      items_json: string;
    };
    expect(txRow.staff_id).toBe(IDENTITIES["orgA-fac-loc1"].clerkUserId);
    expect(txRow.organization_id).toBe(ORG_A);
    expect(txRow.location_id).toBe("loc1");
    expect(txRow.type).toBe("IN");
    const parsedLines = JSON.parse(txRow.items_json) as Array<{
      id: string;
      previous_quantity: number;
      new_quantity: number;
      delta: number;
    }>;
    expect(parsedLines).toHaveLength(2);
    expect(parsedLines.find((l) => l.id === existingId)).toMatchObject({
      previous_quantity: 6,
      new_quantity: 9,
      delta: 3,
    });

    // Verify append-only Audit_Logs entries
    const auditRows = db
      .prepare(
        "SELECT action, actor_id, organization_id, facility_id, resource_id FROM Audit_Logs WHERE organization_id = ?"
      )
      .all(ORG_A) as Array<{
      action: string;
      actor_id: string;
      organization_id: string;
      facility_id: string | null;
      resource_id: string | null;
    }>;

    expect(
      auditRows.some(
        (a) =>
          a.action === "INVENTORY_PROFILE_CREATED" &&
          a.resource_id === createdGloves.id &&
          a.actor_id === IDENTITIES["orgA-fac-loc1"].clerkUserId &&
          a.facility_id === "loc1"
      )
    ).toBe(true);
    expect(
      auditRows.some(
        (a) =>
          a.action === "INVENTORY_PROFILE_RESTOCKED" &&
          a.resource_id === existingId &&
          a.actor_id === IDENTITIES["orgA-fac-loc1"].clerkUserId
      )
    ).toBe(true);
    expect(
      auditRows.some(
        (a) =>
          a.action === "INVENTORY_IN" &&
          a.resource_id === txId &&
          a.actor_id === IDENTITIES["orgA-fac-loc1"].clerkUserId
      )
    ).toBe(true);
  });

  it("enforces tenant, facility, capability isolation, and atomic rollback on profile propose & commit", async () => {
    const { app, db } = await buildTestApp();

    // Seed Org B item & Org A loc2 item
    const orgBItem = await request(app)
      .post("/api/inventory")
      .set("Authorization", "Bearer orgB-admin")
      .send({ facility_id: "orgB_loc1", item_name: "OrgB Item", quantity: 5, unit: "pcs" });
    expect(orgBItem.status).toBe(200);

    const loc2Item = await request(app)
      .post("/api/inventory")
      .set("Authorization", "Bearer orgA-admin")
      .send({ facility_id: "loc2", item_name: "Annex Cots", quantity: 5, unit: "each" });
    expect(loc2Item.status).toBe(200);

    // Read-only case_manager cannot propose or commit (403 FORBIDDEN_CAPABILITY)
    const cmPropose = await request(app)
      .post("/api/inventory/profile/propose")
      .set("Authorization", "Bearer orgA-cm-loc1")
      .send({ imageBase64: SAMPLE_IMAGE_DATA_URL, facilityId: "loc1" });
    expect(cmPropose.status).toBe(403);
    expect(cmPropose.body.code).toBe("FORBIDDEN_CAPABILITY");

    const cmCommit = await request(app)
      .post("/api/inventory/profile/commit")
      .set("Authorization", "Bearer orgA-cm-loc1")
      .send({
        facility_id: "loc1",
        profiles: [{ action: "create_new", name: "Denied", quantity: 1 }],
      });
    expect(cmCommit.status).toBe(403);
    expect(cmCommit.body.code).toBe("FORBIDDEN_CAPABILITY");

    // loc1-only staff cannot propose or commit to loc2 (403 FORBIDDEN_FACILITY)
    const fac2Propose = await request(app)
      .post("/api/inventory/profile/propose")
      .set("Authorization", "Bearer orgA-fac-loc1")
      .send({ imageBase64: SAMPLE_IMAGE_DATA_URL, facilityId: "loc2" });
    expect(fac2Propose.status).toBe(403);
    expect(fac2Propose.body.code).toBe("FORBIDDEN_FACILITY");

    const fac2Commit = await request(app)
      .post("/api/inventory/profile/commit")
      .set("Authorization", "Bearer orgA-fac-loc1")
      .send({
        facility_id: "loc2",
        profiles: [{ action: "create_new", name: "Unauthorized Annex Item", quantity: 2 }],
      });
    expect(fac2Commit.status).toBe(403);
    expect(fac2Commit.body.code).toBe("FORBIDDEN_FACILITY");

    // Atomic rollback: batch contains 1 valid new item + 1 cross-tenant OrgB item -> 403 FORBIDDEN_TENANT and ZERO items created!
    const beforeCount = (
      db.prepare("SELECT COUNT(*) as c FROM Inventory WHERE organization_id = ?").get(ORG_A) as {
        c: number;
      }
    ).c;

    const crossTenantCommit = await request(app)
      .post("/api/inventory/profile/commit")
      .set("Authorization", "Bearer orgA-admin")
      .send({
        facility_id: "loc1",
        profiles: [
          { action: "create_new", name: "Should Roll Back Completely", quantity: 5 },
          {
            action: "restock_existing",
            matched_item_id: orgBItem.body.id,
            name: "OrgB Item",
            quantity: 2,
          },
        ],
      });
    expect(crossTenantCommit.status).toBe(403);
    expect(crossTenantCommit.body.code).toBe("FORBIDDEN_TENANT");

    const afterCount = (
      db.prepare("SELECT COUNT(*) as c FROM Inventory WHERE organization_id = ?").get(ORG_A) as {
        c: number;
      }
    ).c;
    expect(afterCount).toBe(beforeCount);

    // Cross-facility restock mismatch (loc2 item committed under loc1) -> 403 FORBIDDEN_FACILITY
    const crossFacilityCommit = await request(app)
      .post("/api/inventory/profile/commit")
      .set("Authorization", "Bearer orgA-admin")
      .send({
        facility_id: "loc1",
        profiles: [
          {
            action: "restock_existing",
            matched_item_id: loc2Item.body.id,
            name: "Annex Cots",
            quantity: 2,
          },
        ],
      });
    expect(crossFacilityCommit.status).toBe(403);
    expect(crossFacilityCommit.body.code).toBe("FORBIDDEN_FACILITY");

    // Spoofed organization_id in body -> 403 FORBIDDEN_TENANT
    const spoofOrgCommit = await request(app)
      .post("/api/inventory/profile/commit")
      .set("Authorization", "Bearer orgA-admin")
      .send({
        organization_id: ORG_B,
        facility_id: "loc1",
        profiles: [{ action: "create_new", name: "Spoof", quantity: 1 }],
      });
    expect(spoofOrgCommit.status).toBe(403);
    expect(spoofOrgCommit.body.code).toBe("FORBIDDEN_TENANT");
  });
});
