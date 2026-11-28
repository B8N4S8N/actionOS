import type Database from "better-sqlite3";
import request from "supertest";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../../server/app";
import { DEFAULT_ORG_ID } from "../../server/db/sqlite";
import type { VerifiedClerkIdentity } from "../../server/middleware/auth";
import { createTokenAuthVerifier, seedUserWithAccess } from "../helpers/test-auth";

const ORG_A = DEFAULT_ORG_ID;
const ORG_B = "00000000-0000-4000-8000-000000000002";

const IDENTITIES: Record<string, VerifiedClerkIdentity> = {
  "orgA-admin": {
    clerkUserId: "user_inv_orgA_admin",
    email: "admin.inv@orga.org",
    emailVerified: true,
    firstName: "Avery",
    lastName: "Admin",
  },
  "orgA-fac-loc1": {
    clerkUserId: "user_inv_orgA_fac1",
    email: "fac1.inv@orga.org",
    emailVerified: true,
    firstName: "Morgan",
    lastName: "Facilities",
  },
  "orgA-cm-loc1": {
    clerkUserId: "user_inv_orgA_cm1",
    email: "cm1.inv@orga.org",
    emailVerified: true,
    firstName: "Casey",
    lastName: "Reader",
  },
  "orgB-admin": {
    clerkUserId: "user_inv_orgB_admin",
    email: "admin.inv@orgb.org",
    emailVerified: true,
    firstName: "Taylor",
    lastName: "OrgB",
  },
};

describe("WS-2A Flagship Inventory Hardening (DATA-01 / DEC-07 / DEC-08)", () => {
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

  async function buildInventoryTestApp() {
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

  it("prevents negative stock under concurrent check-out requests with 409 INSUFFICIENT_STOCK and exact transaction + audit counts (DATA-01)", async () => {
    const { app, db } = await buildInventoryTestApp();

    const createRes = await request(app)
      .post("/api/inventory")
      .set("Authorization", "Bearer orgA-admin")
      .send({
        facility_id: "loc1",
        category: "Facility",
        item_name: "Winter Blankets",
        quantity: 5,
        unit: "each",
        low_stock_limit: 3,
      });

    expect(createRes.status).toBe(200);
    const itemId = createRes.body.id as string;

    // Fire 5 concurrent withdrawals of 2 units each against a stock of 5.
    // Exactly 2 must succeed (5 -> 3 -> 1) and 3 must fail with 409 INSUFFICIENT_STOCK.
    const results = await Promise.all(
      Array.from({ length: 5 }, (_, idx) =>
        request(app)
          .post("/api/inventory/transaction")
          .set("Authorization", "Bearer orgA-fac-loc1")
          .send({
            type: "OUT",
            use_case: `Concurrent checkout #${idx + 1}`,
            items: [{ id: itemId, quantity_change: 2 }],
          })
      )
    );

    const successes = results.filter((r) => r.status === 200);
    const conflicts = results.filter((r) => r.status === 409);

    expect(successes).toHaveLength(2);
    expect(conflicts).toHaveLength(3);

    for (const conflict of conflicts) {
      expect(conflict.body.code).toBe("INSUFFICIENT_STOCK");
      expect(conflict.body.details).toMatchObject({
        item_id: itemId,
        item_name: "Winter Blankets",
        requested: 2,
        available: 1,
      });
    }

    // Verify exact final stock is 1 (never negative)
    const row = db
      .prepare("SELECT quantity, updated_by FROM Inventory WHERE id = ?")
      .get(itemId) as { quantity: number; updated_by: string };
    expect(row.quantity).toBe(1);
    expect(row.updated_by).toBe(IDENTITIES["orgA-fac-loc1"].clerkUserId);

    // Verify Inventory_Transactions has 1 initial IN + 2 OUT = 3 rows (zero rows for the 3 rejected 409s)
    const txRows = db
      .prepare("SELECT type, staff_id FROM Inventory_Transactions WHERE organization_id = ?")
      .all(ORG_A) as Array<{ type: string; staff_id: string }>;
    expect(txRows).toHaveLength(3);
    expect(txRows.filter((t) => t.type === "OUT")).toHaveLength(2);
    expect(
      txRows
        .filter((t) => t.type === "OUT")
        .every((t) => t.staff_id === IDENTITIES["orgA-fac-loc1"].clerkUserId)
    ).toBe(true);

    // Verify append-only Audit_Logs has 1 INVENTORY_ITEM_CREATED + 2 INVENTORY_OUT
    const auditRows = db
      .prepare(
        "SELECT action, actor_id, organization_id, facility_id FROM Audit_Logs WHERE organization_id = ?"
      )
      .all(ORG_A) as Array<{
      action: string;
      actor_id: string;
      organization_id: string;
      facility_id: string | null;
    }>;

    const outAudits = auditRows.filter((a) => a.action === "INVENTORY_OUT");
    expect(outAudits).toHaveLength(2);
    for (const audit of outAudits) {
      expect(audit.actor_id).toBe(IDENTITIES["orgA-fac-loc1"].clerkUserId);
      expect(audit.facility_id).toBe("loc1");
    }
    expect(auditRows.filter((a) => a.action === "INVENTORY_ITEM_CREATED")).toHaveLength(1);
  });

  it("rolls back all items atomically if any item in a multi-item transaction has insufficient stock", async () => {
    const { app, db } = await buildInventoryTestApp();

    const itemA = await request(app)
      .post("/api/inventory")
      .set("Authorization", "Bearer orgA-admin")
      .send({ location_id: "loc1", item_name: "Socks", quantity: 10, unit: "pairs" });
    const itemB = await request(app)
      .post("/api/inventory")
      .set("Authorization", "Bearer orgA-admin")
      .send({ location_id: "loc1", item_name: "Coats", quantity: 2, unit: "each" });

    const beforeTxCount = (
      db.prepare("SELECT COUNT(*) as c FROM Inventory_Transactions").get() as { c: number }
    ).c;
    const beforeAuditCount = (
      db.prepare("SELECT COUNT(*) as c FROM Audit_Logs").get() as { c: number }
    ).c;

    const failedBatch = await request(app)
      .post("/api/inventory/transaction")
      .set("Authorization", "Bearer orgA-admin")
      .send({
        type: "OUT",
        use_case: "Winter kit distribution",
        items: [
          { id: itemA.body.id, quantity_change: 6 },
          { id: itemB.body.id, quantity_change: 5 }, // exceeds 2
        ],
      });

    expect(failedBatch.status).toBe(409);
    expect(failedBatch.body.code).toBe("INSUFFICIENT_STOCK");
    expect(failedBatch.body.details.item_id).toBe(itemB.body.id);

    // Item A must remain untouched at 10 (rolled back!)
    const qtyA = (
      db.prepare("SELECT quantity FROM Inventory WHERE id = ?").get(itemA.body.id) as {
        quantity: number;
      }
    ).quantity;
    const qtyB = (
      db.prepare("SELECT quantity FROM Inventory WHERE id = ?").get(itemB.body.id) as {
        quantity: number;
      }
    ).quantity;
    expect(qtyA).toBe(10);
    expect(qtyB).toBe(2);

    const afterTxCount = (
      db.prepare("SELECT COUNT(*) as c FROM Inventory_Transactions").get() as { c: number }
    ).c;
    const afterAuditCount = (
      db.prepare("SELECT COUNT(*) as c FROM Audit_Logs").get() as { c: number }
    ).c;
    expect(afterTxCount).toBe(beforeTxCount);
    expect(afterAuditCount).toBe(beforeAuditCount);
  });

  it("always derives staff_id and organization_id from verified authContext and ignores/rejects client spoofing", async () => {
    const { app, db } = await buildInventoryTestApp();

    // Attempt to spoof updated_by on item creation
    const createRes = await request(app)
      .post("/api/inventory")
      .set("Authorization", "Bearer orgA-fac-loc1")
      .send({
        location_id: "loc1",
        item_name: "Hygiene Kits",
        quantity: 12,
        unit: "kits",
        updated_by: "forged_admin_id",
        staff_id: "forged_staff_id",
      });

    expect(createRes.status).toBe(200);
    const createdRow = db
      .prepare("SELECT organization_id, updated_by FROM Inventory WHERE id = ?")
      .get(createRes.body.id) as { organization_id: string; updated_by: string };
    expect(createdRow.organization_id).toBe(ORG_A);
    expect(createdRow.updated_by).toBe(IDENTITIES["orgA-fac-loc1"].clerkUserId);

    // Attempt to spoof staff_id on transaction
    const txRes = await request(app)
      .post("/api/inventory/transaction")
      .set("Authorization", "Bearer orgA-fac-loc1")
      .send({
        staff_id: "spoofed_actor_999",
        type: "OUT",
        use_case: "Front desk kit",
        items: [{ id: createRes.body.id, quantity_change: 2 }],
      });

    expect(txRes.status).toBe(200);
    expect(txRes.body.transaction.staff_id).toBe(IDENTITIES["orgA-fac-loc1"].clerkUserId);
    expect(txRes.body.transaction.organization_id).toBe(ORG_A);

    const txRow = db
      .prepare("SELECT staff_id, organization_id FROM Inventory_Transactions WHERE id = ?")
      .get(txRes.body.id) as { staff_id: string; organization_id: string };
    expect(txRow.staff_id).toBe(IDENTITIES["orgA-fac-loc1"].clerkUserId);
    expect(txRow.organization_id).toBe(ORG_A);

    // Attempt to spoof organization_id in body for another tenant -> 403 FORBIDDEN_TENANT
    const spoofOrgRes = await request(app)
      .post("/api/inventory/transaction")
      .set("Authorization", "Bearer orgA-fac-loc1")
      .send({
        organization_id: ORG_B,
        type: "OUT",
        items: [{ id: createRes.body.id, quantity_change: 1 }],
      });
    expect(spoofOrgRes.status).toBe(403);
    expect(spoofOrgRes.body.code).toBe("FORBIDDEN_TENANT");
  });

  it("retires unsafe direct quantity overwrite on PUT /api/inventory/:id while supporting audited metadata edits and atomic /adjust", async () => {
    const { app, db } = await buildInventoryTestApp();

    const created = await request(app)
      .post("/api/inventory")
      .set("Authorization", "Bearer orgA-admin")
      .send({
        location_id: "loc1",
        item_name: "Paper Towels",
        quantity: 8,
        unit: "rolls",
        low_stock_limit: 5,
      });
    expect(created.status).toBe(200);
    const itemId = created.body.id as string;

    // Direct quantity overwrite is forbidden
    const overwriteRes = await request(app)
      .put(`/api/inventory/${itemId}`)
      .set("Authorization", "Bearer orgA-admin")
      .send({ quantity: 500 });
    expect(overwriteRes.status).toBe(400);
    expect(overwriteRes.body.code).toBe("DIRECT_QUANTITY_OVERWRITE_FORBIDDEN");

    // Quantity unchanged in DB
    const unchanged = db
      .prepare("SELECT quantity FROM Inventory WHERE id = ?")
      .get(itemId) as { quantity: number };
    expect(unchanged.quantity).toBe(8);

    // Metadata update (name, threshold, QR) succeeds and unifies low_stock_limit & min_threshold
    const metaRes = await request(app)
      .put(`/api/inventory/${itemId}`)
      .set("Authorization", "Bearer orgA-admin")
      .send({
        item_name: "Industrial Paper Towels",
        low_stock_limit: 12,
        qr_data: "QR-PT-001",
      });
    expect(metaRes.status).toBe(200);
    expect(metaRes.body.item).toMatchObject({
      item_name: "Industrial Paper Towels",
      low_stock_limit: 12,
      min_threshold: 12,
      is_low_stock: true,
      qr_data: "QR-PT-001",
      quantity: 8,
    });

    // Atomic single-item adjust (+4 -> 12, then -20 -> 409 INSUFFICIENT_STOCK)
    const restockRes = await request(app)
      .post(`/api/inventory/${itemId}/adjust`)
      .set("Authorization", "Bearer orgA-admin")
      .send({ delta: 4, use_case: "Weekly delivery" });
    expect(restockRes.status).toBe(200);
    expect(restockRes.body.transaction.items[0]).toMatchObject({
      previous_quantity: 8,
      new_quantity: 12,
    });

    const overWithdrawRes = await request(app)
      .post(`/api/inventory/${itemId}/adjust`)
      .set("Authorization", "Bearer orgA-admin")
      .send({ delta: -20, use_case: "Too many" });
    expect(overWithdrawRes.status).toBe(409);
    expect(overWithdrawRes.body.code).toBe("INSUFFICIENT_STOCK");

    const updatedAudit = db
      .prepare("SELECT action, actor_id FROM Audit_Logs WHERE resource_id = ?")
      .all(itemId) as Array<{ action: string; actor_id: string }>;
    expect(updatedAudit.map((a) => a.action)).toContain("INVENTORY_ITEM_UPDATED");
  });

  it("enforces cross-tenant and facility-level isolation (403/404) across all inventory endpoints", async () => {
    const { app } = await buildInventoryTestApp();

    // Seed an item in Org A loc2 and an item in Org B orgB_loc1
    const loc2Item = await request(app)
      .post("/api/inventory")
      .set("Authorization", "Bearer orgA-admin")
      .send({ location_id: "loc2", item_name: "Annex Cots", quantity: 10, unit: "each" });
    expect(loc2Item.status).toBe(200);

    const orgBItem = await request(app)
      .post("/api/inventory")
      .set("Authorization", "Bearer orgB-admin")
      .send({ location_id: "orgB_loc1", item_name: "OrgB Food", quantity: 15, unit: "boxes" });
    expect(orgBItem.status).toBe(200);

    // Facility-scoped staff (loc1 only) cannot list, create, edit, transact, or scan loc2
    const listLoc2 = await request(app)
      .get("/api/inventory?location_id=loc2")
      .set("Authorization", "Bearer orgA-fac-loc1");
    expect(listLoc2.status).toBe(403);
    expect(listLoc2.body.code).toBe("FORBIDDEN_FACILITY");

    const txListLoc2 = await request(app)
      .get("/api/inventory/transactions?facility_id=loc2")
      .set("Authorization", "Bearer orgA-fac-loc1");
    expect(txListLoc2.status).toBe(403);
    expect(txListLoc2.body.code).toBe("FORBIDDEN_FACILITY");

    const createLoc2 = await request(app)
      .post("/api/inventory")
      .set("Authorization", "Bearer orgA-fac-loc1")
      .send({ location_id: "loc2", item_name: "Unauthorized Item", quantity: 5 });
    expect(createLoc2.status).toBe(403);
    expect(createLoc2.body.code).toBe("FORBIDDEN_FACILITY");

    const editLoc2 = await request(app)
      .put(`/api/inventory/${loc2Item.body.id}`)
      .set("Authorization", "Bearer orgA-fac-loc1")
      .send({ item_name: "Tampered" });
    expect(editLoc2.status).toBe(403);
    expect(editLoc2.body.code).toBe("FORBIDDEN_FACILITY");

    const transactLoc2 = await request(app)
      .post("/api/inventory/transaction")
      .set("Authorization", "Bearer orgA-fac-loc1")
      .send({ type: "OUT", items: [{ id: loc2Item.body.id, quantity_change: 1 }] });
    expect(transactLoc2.status).toBe(403);
    expect(transactLoc2.body.code).toBe("FORBIDDEN_FACILITY");

    const visionLoc2 = await request(app)
      .post("/api/inventory/vision")
      .set("Authorization", "Bearer orgA-fac-loc1")
      .send({ image_base64: "data:image/jpeg;base64,abcdefghij1234", location_id: "loc2" });
    expect(visionLoc2.status).toBe(403);
    expect(visionLoc2.body.code).toBe("FORBIDDEN_FACILITY");

    // Cross-tenant access to Org B item -> 403 FORBIDDEN_TENANT
    const crossGet = await request(app)
      .get(`/api/inventory/${orgBItem.body.id}`)
      .set("Authorization", "Bearer orgA-admin");
    expect(crossGet.status).toBe(403);
    expect(crossGet.body.code).toBe("FORBIDDEN_TENANT");

    // Nonexistent item -> 404 NOT_FOUND
    const missingItem = await request(app)
      .get("/api/inventory/nonexistent-item-id")
      .set("Authorization", "Bearer orgA-admin");
    expect(missingItem.status).toBe(404);
    expect(missingItem.body.code).toBe("NOT_FOUND");

    // Read-only role (case_manager) can read loc1 inventory but cannot write
    const cmRead = await request(app)
      .get("/api/inventory?location_id=loc1")
      .set("Authorization", "Bearer orgA-cm-loc1");
    expect(cmRead.status).toBe(200);

    const cmWrite = await request(app)
      .post("/api/inventory")
      .set("Authorization", "Bearer orgA-cm-loc1")
      .send({ location_id: "loc1", item_name: "Denied", quantity: 1 });
    expect(cmWrite.status).toBe(403);
    expect(cmWrite.body.code).toBe("FORBIDDEN_CAPABILITY");
  });

  it("rejects negative quantities, zero deltas, and malformed payloads with 400 VALIDATION_ERROR", async () => {
    const { app } = await buildInventoryTestApp();

    const item = await request(app)
      .post("/api/inventory")
      .set("Authorization", "Bearer orgA-admin")
      .send({ location_id: "loc1", item_name: "Water Cases", quantity: 10, unit: "cases" });
    expect(item.status).toBe(200);

    // Negative quantity_change on OUT (historical DATA-01 inflation bug) -> 400 VALIDATION_ERROR
    const negativeOut = await request(app)
      .post("/api/inventory/transaction")
      .set("Authorization", "Bearer orgA-admin")
      .send({
        type: "OUT",
        items: [{ id: item.body.id, quantity_change: -5 }],
      });
    expect(negativeOut.status).toBe(400);
    expect(negativeOut.body.code).toBe("VALIDATION_ERROR");

    // Zero quantity_change -> 400 VALIDATION_ERROR
    const zeroOut = await request(app)
      .post("/api/inventory/transaction")
      .set("Authorization", "Bearer orgA-admin")
      .send({
        type: "IN",
        items: [{ id: item.body.id, quantity_change: 0 }],
      });
    expect(zeroOut.status).toBe(400);
    expect(zeroOut.body.code).toBe("VALIDATION_ERROR");

    // Negative initial quantity -> 400 VALIDATION_ERROR
    const negCreate = await request(app)
      .post("/api/inventory")
      .set("Authorization", "Bearer orgA-admin")
      .send({ location_id: "loc1", item_name: "Invalid", quantity: -3 });
    expect(negCreate.status).toBe(400);
    expect(negCreate.body.code).toBe("VALIDATION_ERROR");

    // Mismatched location_id & facility_id -> 400 VALIDATION_ERROR
    const mismatchFac = await request(app)
      .get("/api/inventory?location_id=loc1&facility_id=loc2")
      .set("Authorization", "Bearer orgA-admin");
    expect(mismatchFac.status).toBe(400);
    expect(mismatchFac.body.code).toBe("VALIDATION_ERROR");
  });

  it("supports facility-scoped low-stock queries, enriched transaction history, and truthful 503 Vision AI fallback", async () => {
    const { app } = await buildInventoryTestApp();

    const lowItem = await request(app)
      .post("/api/inventory")
      .set("Authorization", "Bearer orgA-admin")
      .send({
        facility_id: "loc1",
        item_name: "Toothbrushes",
        quantity: 4,
        unit: "pcs",
        low_stock_limit: 10,
      });
    const healthyItem = await request(app)
      .post("/api/inventory")
      .set("Authorization", "Bearer orgA-admin")
      .send({
        facility_id: "loc1",
        item_name: "Shampoo",
        quantity: 30,
        unit: "bottles",
        low_stock_limit: 5,
      });
    expect(lowItem.status).toBe(200);
    expect(healthyItem.status).toBe(200);

    const lowStockRes = await request(app)
      .get("/api/inventory/low-stock?facility_id=loc1")
      .set("Authorization", "Bearer orgA-admin");
    expect(lowStockRes.status).toBe(200);
    expect(lowStockRes.body).toHaveLength(1);
    expect(lowStockRes.body[0]).toMatchObject({
      id: lowItem.body.id,
      item_name: "Toothbrushes",
      is_low_stock: true,
    });

    // Transaction history scoped by facility and item_id includes enriched staff_name & location_name
    const txHistoryRes = await request(app)
      .get(`/api/inventory/transactions?facility_id=loc1&item_id=${lowItem.body.id}`)
      .set("Authorization", "Bearer orgA-admin");
    expect(txHistoryRes.status).toBe(200);
    expect(txHistoryRes.body).toHaveLength(1);
    expect(txHistoryRes.body[0]).toMatchObject({
      location_id: "loc1",
      staff_name: "Avery Admin",
      type: "IN",
    });

    // Vision endpoint without GEMINI_API_KEY returns 503 AI_UNAVAILABLE with manual fallback indicator
    const visionRes = await request(app)
      .post("/api/inventory/vision")
      .set("Authorization", "Bearer orgA-admin")
      .send({
        image_base64: "data:image/jpeg;base64,/9j/4AAQSkZJRgABAQAAAQABAAD",
        facility_id: "loc1",
      });
    expect(visionRes.status).toBe(503);
    expect(visionRes.body.code).toBe("AI_UNAVAILABLE");
    expect(visionRes.body.fallback).toBe("manual");
  });
});
