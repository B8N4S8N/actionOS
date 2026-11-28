import type Database from "better-sqlite3";
import { afterEach, describe, expect, it, vi } from "vitest";
import { initDatabase } from "../../server/db/sqlite";
import { isValidUuid, type PostgresDb } from "../../server/db/postgres";
import { createAuditService, normalizeAuditEvent } from "../../server/services/audit";

describe("Append-only AuditService (DATA-02)", () => {
  const openDbs: Database.Database[] = [];

  afterEach(() => {
    while (openDbs.length > 0) {
      openDbs.pop()?.close();
    }
  });

  it("never crashes on missing, partial, or circular metadata fields", async () => {
    const db = initDatabase({ dbPath: ":memory:", seedDefaults: true });
    openDbs.push(db);
    const audit = createAuditService({ sqliteDb: db });

    // Minimal event with missing optional fields
    const minimal = await audit.record({ action: "USER_VIEWED" });
    expect(isValidUuid(minimal.id)).toBe(true);
    expect(minimal.actorId).toBe("system");
    expect(minimal.resourceType).toBe("unknown");
    expect(minimal.organizationId).toBeNull();
    expect(minimal.metadata).toEqual({});

    // Completely empty payload
    const empty = await audit.record({});
    expect(empty.action).toBe("UNSPECIFIED_ACTION");
    expect(empty.actorId).toBe("system");

    // Circular metadata object
    const circular: Record<string, unknown> = { label: "loop" };
    circular.self = circular;
    const circularRecord = await audit.record({
      action: "CIRCULAR_META_TEST",
      metadata: circular,
    });
    expect(circularRecord.metadata._serializationError).toBe(true);

    // String metadata gets wrapped cleanly
    const normalizedStr = normalizeAuditEvent({ action: "NOTE", metadata: "plain text details" });
    expect(normalizedStr.metadata).toEqual({ message: "plain text details" });

    const stored = await audit.list();
    expect(stored.length).toBe(3);
  });

  it("captures full structured audit fields and exposes append-only operations only", async () => {
    const db = initDatabase({ dbPath: ":memory:", seedDefaults: true });
    openDbs.push(db);
    const audit = createAuditService({ sqliteDb: db });

    expect("update" in audit).toBe(false);
    expect("delete" in audit).toBe(false);

    const orgId = "11111111-1111-4111-8111-111111111111";
    const facilityId = "22222222-2222-4222-8222-222222222222";

    const recorded = await audit.record({
      actorId: "user_abc",
      organizationId: orgId,
      facilityId,
      resourceType: "inventory_item",
      resourceId: "item_42",
      action: "INVENTORY_ADJUSTED",
      ipAddress: "203.0.113.10",
      userAgent: "VitestAgent/1.0",
      metadata: { delta: -3, reason: "resident_kit" },
    });

    const rows = await audit.list({ organizationId: orgId, resourceType: "inventory_item" });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      id: recorded.id,
      actorId: "user_abc",
      organizationId: orgId,
      facilityId,
      resourceType: "inventory_item",
      resourceId: "item_42",
      action: "INVENTORY_ADJUSTED",
      ipAddress: "203.0.113.10",
      userAgent: "VitestAgent/1.0",
      metadata: { delta: -3, reason: "resident_kit" },
    });
  });

  it("enforces append-only immutability at the database layer (blocks UPDATE and DELETE)", async () => {
    const db = initDatabase({ dbPath: ":memory:", seedDefaults: true });
    openDbs.push(db);
    const audit = createAuditService({ sqliteDb: db });

    const entry = await audit.record({
      actorId: "admin_1",
      resourceType: "facility",
      resourceId: "loc1",
      action: "LOCATION_CREATED",
      metadata: { name: "Test Facility" },
    });

    expect(() => {
      db.prepare("UPDATE Audit_Logs SET action = 'TAMPERED' WHERE id = ?").run(entry.id);
    }).toThrow(/append-only/i);

    expect(() => {
      db.prepare("DELETE FROM Audit_Logs WHERE id = ?").run(entry.id);
    }).toThrow(/append-only/i);

    const rows = await audit.list();
    expect(rows).toHaveLength(1);
    expect(rows[0].action).toBe("LOCATION_CREATED");
  });

  it("writes to PostgreSQL inside withTenantContext when organizationId is a valid UUID", async () => {
    const orgId = "33333333-3333-4333-8333-333333333333";
    const insertedPayloads: Array<Record<string, unknown>> = [];
    const executeSpy = vi.fn(async () => ({ rows: [] }));

    const mockTx = {
      execute: executeSpy,
      insert: vi.fn(() => ({
        values: vi.fn(async (payload: Record<string, unknown>) => {
          insertedPayloads.push(payload);
        }),
      })),
    };

    const directInsertSpy = vi.fn(() => ({
      values: vi.fn(async (payload: Record<string, unknown>) => {
        insertedPayloads.push(payload);
      }),
    }));

    const mockPgDb = {
      transaction: vi.fn(async (cb: (tx: typeof mockTx) => Promise<unknown>) => cb(mockTx)),
      insert: directInsertSpy,
    } as unknown as PostgresDb;

    const audit = createAuditService({ postgresDb: mockPgDb });

    await audit.record({
      actorId: "clerk_user_1",
      organizationId: orgId,
      facilityId: "legacy_loc1",
      resourceType: "user",
      resourceId: "u_99",
      action: "USER_CREATED_BY_ADMIN",
      ipAddress: "198.51.100.7",
      userAgent: "ActionOS-Test",
      metadata: { role: "admin" },
    });

    expect(mockPgDb.transaction).toHaveBeenCalledTimes(1);
    expect(executeSpy).toHaveBeenCalledTimes(1);
    expect(directInsertSpy).not.toHaveBeenCalled();
    expect(insertedPayloads).toHaveLength(1);
    expect(insertedPayloads[0]).toMatchObject({
      organizationId: orgId,
      facilityId: null,
      actorId: "clerk_user_1",
      resourceType: "user",
      resourceId: "u_99",
      action: "USER_CREATED_BY_ADMIN",
      ipAddress: "198.51.100.7",
      userAgent: "ActionOS-Test",
      metadata: { role: "admin", _rawFacilityId: "legacy_loc1" },
    });
  });
});
