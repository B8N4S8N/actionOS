import crypto from "crypto";
import type Database from "better-sqlite3";
import {
  CORE_WORKSPACE_MODULE_KEYS,
  DEFAULT_ORG_ID,
  ensureSystemRoles,
} from "../db/sqlite.js";
import type { TenantStore } from "../db/tenant-store.js";

export const ORG_ADMIN_ROLE_IDS = ["org_admin", "admin", "super_admin"] as const;

export interface RepairOrphanedOrgAdminsOptions {
  /**
   * When true, scans and reports candidate repairs without mutating the database.
   */
  dryRun?: boolean;
  /**
   * Defaults to false so the legacy starter organization (`DEFAULT_ORG_ID`) is never
   * auto-promoted by the repair routine.
   */
  includeDefaultOrg?: boolean;
}

export interface RepairedOrgRecord {
  organizationId: string;
  organizationName: string;
  userId: string;
  email: string;
  facilityId: string;
  assignedRole: "org_admin";
  selectionReason: "created_by" | "earliest_non_invited_member";
  entitlementsRestored: number;
  applied: boolean;
}

export interface RepairOrphanedOrgAdminsResult {
  dryRun: boolean;
  scannedOrgs: number;
  skippedAlreadyHasAdmin: number;
  skippedNoEligibleOwner: number;
  repairedOrgs: RepairedOrgRecord[];
}

interface OrgRow {
  id: string;
  name: string;
  plan_tier: string;
  created_by: string | null;
}

interface CandidateUserRow {
  id: string;
  email: string;
  status: string | null;
}

/**
 * Safe, idempotent repair helper for organizations left without any admin membership
 * (for example, created when system roles were missing or an earlier onboarding write
 * failed to attach `org_admin`).
 *
 * Safety guarantees:
 * - Never touches `DEFAULT_ORG_ID` unless `includeDefaultOrg: true`.
 * - Never modifies an organization that already has an active `org_admin`, `admin`,
 *   or `super_admin` member with a valid role + facility assignment.
 * - Never promotes disabled users, residents (`resident`/`client`), or teammates who
 *   joined via an accepted invitation.
 */
export function repairOrphanedOrgAdmins(
  db: Database.Database,
  options: RepairOrphanedOrgAdminsOptions = {}
): RepairOrphanedOrgAdminsResult {
  const dryRun = options.dryRun ?? false;
  const includeDefaultOrg = options.includeDefaultOrg ?? false;

  if (!dryRun) {
    ensureSystemRoles(db);
  }

  const orgs = (
    includeDefaultOrg
      ? db
          .prepare(
            "SELECT id, name, plan_tier, created_by FROM Organizations WHERE COALESCE(status, 'active') != 'deleted' ORDER BY rowid ASC"
          )
          .all()
      : db
          .prepare(
            "SELECT id, name, plan_tier, created_by FROM Organizations WHERE id != ? AND COALESCE(status, 'active') != 'deleted' ORDER BY rowid ASC"
          )
          .all(DEFAULT_ORG_ID)
  ) as OrgRow[];

  const hasValidAdminStmt = db.prepare(`
    SELECT COUNT(*) as count
    FROM User_Access ua
    JOIN Users u ON ua.user_id = u.id
    JOIN Roles r ON ua.role_id = r.id
    JOIN Locations l ON ua.location_id = l.id
    WHERE COALESCE(l.organization_id, ua.organization_id) = ?
      AND COALESCE(u.status, 'Active') != 'Disabled'
      AND ua.role_id IN ('org_admin', 'admin', 'super_admin')
  `);

  const firstFacilityStmt = db.prepare(
    "SELECT id FROM Locations WHERE organization_id = ? ORDER BY rowid ASC LIMIT 1"
  );

  const activeOrgUsersStmt = db.prepare(`
    SELECT id, email, status
    FROM Users
    WHERE organization_id = ?
      AND COALESCE(status, 'Active') != 'Disabled'
    ORDER BY rowid ASC
  `);

  const hasResidentRoleStmt = db.prepare(`
    SELECT COUNT(*) as count
    FROM User_Access
    WHERE user_id = ?
      AND organization_id = ?
      AND role_id IN ('resident', 'client')
  `);

  const wasInvitedStmt = db.prepare(`
    SELECT COUNT(*) as count
    FROM Organization_Invitations
    WHERE organization_id = ?
      AND LOWER(email) = LOWER(?)
      AND status = 'accepted'
  `);

  const existingEntitlementsStmt = db.prepare(
    "SELECT module_key FROM Module_Entitlements WHERE organization_id = ? AND enabled = 1"
  );

  const insertAccessStmt = db.prepare(
    "INSERT OR IGNORE INTO User_Access (user_id, role_id, location_id, organization_id) VALUES (?, 'org_admin', ?, ?)"
  );

  const insertEntitlementStmt = db.prepare(`
    INSERT OR IGNORE INTO Module_Entitlements
      (id, organization_id, module_key, enabled, config_json, granted_by)
    VALUES (?, ?, ?, 1, '{}', 'system:org_admin_repair')
  `);

  const insertAuditStmt = db.prepare(`
    INSERT INTO Audit_Logs (
      id,
      actor_id,
      user_id,
      organization_id,
      facility_id,
      action,
      resource_type,
      resource,
      resource_id,
      metadata_json,
      timestamp
    ) VALUES (?, 'system', 'system', ?, ?, 'ORG_ADMIN_REPAIRED', 'organization_membership', 'organization_membership', ?, ?, ?)
  `);

  let skippedAlreadyHasAdmin = 0;
  let skippedNoEligibleOwner = 0;
  const repairedOrgs: RepairedOrgRecord[] = [];

  for (const org of orgs) {
    const adminCount = (hasValidAdminStmt.get(org.id) as { count: number }).count;
    if (adminCount > 0) {
      skippedAlreadyHasAdmin += 1;
      continue;
    }

    const facility = firstFacilityStmt.get(org.id) as { id: string } | undefined;
    if (!facility) {
      skippedNoEligibleOwner += 1;
      continue;
    }

    const activeUsers = activeOrgUsersStmt.all(org.id) as CandidateUserRow[];
    if (activeUsers.length === 0) {
      skippedNoEligibleOwner += 1;
      continue;
    }

    const isEligibleOwner = (candidate: CandidateUserRow): boolean => {
      const residentRows = (
        hasResidentRoleStmt.get(candidate.id, org.id) as { count: number }
      ).count;
      if (residentRows > 0) return false;

      const acceptedInvites = (
        wasInvitedStmt.get(org.id, candidate.email) as { count: number }
      ).count;
      if (acceptedInvites > 0) return false;

      return true;
    };

    let selected: CandidateUserRow | undefined;
    let selectionReason: "created_by" | "earliest_non_invited_member" =
      "earliest_non_invited_member";

    if (org.created_by) {
      const creatorMatch = activeUsers.find((u) => u.id === org.created_by);
      if (creatorMatch && isEligibleOwner(creatorMatch)) {
        selected = creatorMatch;
        selectionReason = "created_by";
      }
    }

    if (!selected) {
      selected = activeUsers.find(isEligibleOwner);
      selectionReason = "earliest_non_invited_member";
    }

    if (!selected) {
      skippedNoEligibleOwner += 1;
      continue;
    }

    const existingEntitlementKeys = new Set(
      (existingEntitlementsStmt.all(org.id) as Array<{ module_key: string }>).map(
        (row) => row.module_key
      )
    );
    const missingEntitlements =
      org.plan_tier === "free_full_access"
        ? CORE_WORKSPACE_MODULE_KEYS.filter((key) => !existingEntitlementKeys.has(key))
        : [];

    if (!dryRun) {
      const applyRepair = db.transaction(() => {
        // Remove any dangling User_Access rows for this user in this org whose role/location
        // no longer resolves cleanly before attaching canonical org_admin access.
        db.prepare(`
          DELETE FROM User_Access
          WHERE user_id = ?
            AND organization_id = ?
            AND (
              role_id NOT IN (SELECT id FROM Roles)
              OR location_id NOT IN (SELECT id FROM Locations)
            )
        `).run(selected!.id, org.id);

        const accessResult = insertAccessStmt.run(selected!.id, facility.id, org.id);
        if (accessResult.changes === 0) {
          throw new Error(
            `Failed to grant org_admin membership to user ${selected!.id} in org ${org.id}`
          );
        }

        for (const moduleKey of missingEntitlements) {
          insertEntitlementStmt.run(crypto.randomUUID(), org.id, moduleKey);
        }

        const metadata = {
          organizationName: org.name,
          repairedUserId: selected!.id,
          assignedRole: "org_admin",
          selectionReason,
          entitlementsRestored: missingEntitlements.length,
        };
        insertAuditStmt.run(
          crypto.randomUUID(),
          org.id,
          facility.id,
          selected!.id,
          JSON.stringify(metadata),
          new Date().toISOString()
        );
      });

      applyRepair();
    }

    repairedOrgs.push({
      organizationId: org.id,
      organizationName: org.name,
      userId: selected.id,
      email: selected.email,
      facilityId: facility.id,
      assignedRole: "org_admin",
      selectionReason,
      entitlementsRestored: missingEntitlements.length,
      applied: !dryRun,
    });
  }

  return {
    dryRun,
    scannedOrgs: orgs.length,
    skippedAlreadyHasAdmin,
    skippedNoEligibleOwner,
    repairedOrgs,
  };
}

/**
 * Storage-agnostic async wrapper that runs the safe, idempotent orphaned-org-admin
 * repair against either Postgres (via `TenantStore`) or SQLite.
 */
export async function repairOrphanedOrgAdminsWithStore(
  tenantStore: TenantStore,
  options: RepairOrphanedOrgAdminsOptions = {}
): Promise<RepairOrphanedOrgAdminsResult> {
  return tenantStore.repairOrphanedOrgAdmins(options);
}
