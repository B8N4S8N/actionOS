import crypto from "crypto";
import path from "path";
import { fileURLToPath } from "url";
import { getServerConfig } from "../config/env.js";
import { closePostgresPool, getPostgresDb, withTenantContext } from "./postgres.js";
import {
  facilities,
  inventoryItems,
  moduleEntitlements,
  organizationMemberships,
  organizations,
  permissions,
  roleDefinitions,
  rolePermissions,
  users,
} from "./schema.js";
import { initDatabase } from "./sqlite.js";

const __filename = fileURLToPath(import.meta.url);

const SYSTEM_ROLES = [
  { key: "admin", name: "Super Admin", description: "Full organization administration", isMeta: true },
  { key: "director", name: "Director", description: "Operations and program leadership", isMeta: true },
  { key: "case_manager", name: "Case Manager", description: "Client casework and care coordination", isMeta: false },
  { key: "facilities", name: "Facilities Manager", description: "Facilities, rooms, maintenance, and inventory", isMeta: false },
  { key: "hr", name: "HR Manager", description: "Staff directory and HR compliance", isMeta: false },
  { key: "outreach", name: "Outreach Worker", description: "Field outreach and intake logging", isMeta: false },
] as const;

const CORE_PERMISSIONS = [
  { key: "org:manage", resource: "organization", action: "manage", description: "Manage organization settings and memberships" },
  { key: "facility:read", resource: "facility", action: "read", description: "View facilities and occupancy" },
  { key: "facility:write", resource: "facility", action: "write", description: "Create and update facilities and rooms" },
  { key: "inventory:read", resource: "inventory", action: "read", description: "View inventory stock and transactions" },
  { key: "inventory:write", resource: "inventory", action: "write", description: "Record inventory stock adjustments" },
  { key: "client:read", resource: "client", action: "read", description: "View assigned client profiles" },
  { key: "client:write", resource: "client", action: "write", description: "Create and update client records" },
  { key: "audit:read", resource: "audit", action: "read", description: "View append-only audit logs" },
] as const;

export async function seedPostgresDemo(): Promise<void> {
  const db = getPostgresDb();
  if (!db) {
    throw new Error("DATABASE_URL must be set to run PostgreSQL demo seed.");
  }

  const demoOrgId = crypto.randomUUID();
  const demoFacilityId = crypto.randomUUID();
  const demoAdminUserId = crypto.randomUUID();

  await db
    .insert(organizations)
    .values({
      id: demoOrgId,
      name: "Demo Nonprofit Operations",
      slug: `demo-org-${demoOrgId.slice(0, 8)}`,
      status: "active",
      planTier: "core_ops",
    })
    .onConflictDoNothing();

  const permissionIds: string[] = [];
  for (const perm of CORE_PERMISSIONS) {
    const id = crypto.randomUUID();
    permissionIds.push(id);
    await db
      .insert(permissions)
      .values({ id, ...perm })
      .onConflictDoNothing();
  }

  const adminRoleId = crypto.randomUUID();
  for (const role of SYSTEM_ROLES) {
    const roleId = role.key === "admin" ? adminRoleId : crypto.randomUUID();
    await db
      .insert(roleDefinitions)
      .values({
        id: roleId,
        organizationId: null,
        key: role.key,
        name: role.name,
        description: role.description,
        isSystem: true,
        isMeta: role.isMeta,
      })
      .onConflictDoNothing();
  }

  for (const permId of permissionIds) {
    await db
      .insert(rolePermissions)
      .values({ roleId: adminRoleId, permissionId: permId })
      .onConflictDoNothing();
  }

  await db
    .insert(users)
    .values({
      id: demoAdminUserId,
      email: "demo-admin@example.org",
      firstName: "Demo",
      lastName: "Administrator",
      status: "active",
    })
    .onConflictDoNothing();

  await withTenantContext(demoOrgId, async (tx) => {
    await tx.insert(facilities).values([
      {
        id: demoFacilityId,
        organizationId: demoOrgId,
        name: "Central Shelter Campus",
        address: "100 Main St",
        facilityType: "shelter",
        capacity: 60,
      },
      {
        organizationId: demoOrgId,
        name: "Community Navigation Hub",
        address: "250 Oak Ave",
        facilityType: "service_center",
        capacity: 25,
      },
      {
        organizationId: demoOrgId,
        name: "Mobile Outreach Unit 1",
        facilityType: "mobile",
        capacity: 0,
      },
    ]);

    await tx
      .insert(organizationMemberships)
      .values({
        organizationId: demoOrgId,
        userId: demoAdminUserId,
        roleId: adminRoleId,
        status: "active",
      })
      .onConflictDoNothing();

    await tx.insert(moduleEntitlements).values([
      { organizationId: demoOrgId, moduleKey: "inventory", enabled: true },
      { organizationId: demoOrgId, moduleKey: "facilities", enabled: true },
      { organizationId: demoOrgId, moduleKey: "maintenance", enabled: true },
      { organizationId: demoOrgId, moduleKey: "audit", enabled: true },
    ]);

    await tx.insert(inventoryItems).values([
      {
        organizationId: demoOrgId,
        facilityId: demoFacilityId,
        category: "Facility",
        itemName: "Hygiene Kits",
        quantity: "48",
        unit: "kits",
        lowStockLimit: 15,
      },
      {
        organizationId: demoOrgId,
        facilityId: demoFacilityId,
        category: "Food",
        itemName: "Bottled Water (Case)",
        quantity: "24",
        unit: "cases",
        lowStockLimit: 10,
      },
    ]);
  });

  await closePostgresPool();
}

export function seedSqliteDemo(dbPath?: string): void {
  const db = initDatabase({ dbPath, seedDefaults: true });

  const demoLocations = [
    { id: "loc1", name: "Central Shelter Campus", address: "100 Main St", type: "Shelter" },
    { id: "loc2", name: "Community Navigation Hub", address: "250 Oak Ave", type: "Service Center" },
    { id: "loc3", name: "Mobile Outreach Unit 1", address: null, type: "Mobile" },
  ];

  const upsertLocation = db.prepare(
    "INSERT OR REPLACE INTO Locations (id, name, address, type) VALUES (?, ?, ?, ?)"
  );
  for (const loc of demoLocations) {
    upsertLocation.run(loc.id, loc.name, loc.address, loc.type);
  }

  db.prepare(
    "INSERT OR IGNORE INTO Users (id, email, firstName, lastName, status) VALUES (?, ?, ?, ?, ?)"
  ).run("demo_admin_user", "demo-admin@example.org", "Demo", "Administrator", "Active");

  db.prepare(
    "INSERT OR IGNORE INTO User_Access (user_id, role_id, location_id) VALUES (?, ?, ?)"
  ).run("demo_admin_user", "admin", "loc1");

  db.close();
}

async function main(): Promise<void> {
  const config = getServerConfig();
  if (config.databaseUrl) {
    await seedPostgresDemo();
    console.log("Seeded PostgreSQL demo data successfully.");
  } else {
    seedSqliteDemo(config.sqliteDbPath);
    console.log(`Seeded local SQLite demo data at ${config.sqliteDbPath}.`);
  }
}

const isDirectRun = (() => {
  const entry = process.argv[1];
  if (!entry) return false;
  return path.resolve(entry) === path.resolve(__filename);
})();

if (isDirectRun) {
  main().catch((error) => {
    console.error("Demo seed failed:", error);
    process.exit(1);
  });
}
