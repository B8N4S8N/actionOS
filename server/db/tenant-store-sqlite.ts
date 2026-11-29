import crypto from "crypto";
import type Database from "better-sqlite3";
import {
  isDashboardModuleKey,
  MODULE_CATALOG_BY_KEY,
  type DashboardLayoutItem,
  type DashboardTemplateSummary,
  type UserModuleOverrideItem,
} from "../../shared/modules.js";
import { getServerConfig } from "../config/env.js";
import {
  deriveCapabilitiesForRoles,
  ORG_WIDE_ROLES,
  type UserAccessRecord,
  type VerifiedClerkIdentity,
} from "../middleware/auth.js";
import { repairOrphanedOrgAdmins as repairSqliteOrphanedOrgAdmins } from "../services/org-admin-repair.js";
import {
  CORE_WORKSPACE_MODULE_KEYS,
  DEFAULT_ORG_ID,
  ensureSystemRoles,
} from "./sqlite.js";
import {
  isLinkedToDifferentClerkUser,
  isUserDisabled,
  normalizeUserStatus,
  parseLayoutItems,
  slugifyOrgName,
  TenantStoreDomainError,
  type AdminUserListItem,
  type CreateCustomTemplateParams,
  type CreateInvitationParams,
  type CreateOnboardedOrgParams,
  type CreateOnboardedOrgResult,
  type OrgMemberWithRoles,
  type PreparedOnboardedInvite,
  type RepairOrgAdminOptions,
  type RepairOrgAdminResult,
  type SyncUserResult,
  type TenantBootstrapAdminProvisionResult,
  type TenantFacilityRecord,
  type TenantHydratedUserProfile,
  type TenantInvitationRecord,
  type TenantOrganizationSummary,
  type TenantRoleRecord,
  type TenantStore,
  type TenantUserRecord,
  type UpdateCustomTemplateParams,
} from "./tenant-store.js";

interface SqliteUserRow {
  id: string;
  organization_id: string | null;
  email: string;
  firstName: string | null;
  lastName: string | null;
  status: string;
}

interface SqliteInvitationRow {
  id: string;
  organization_id: string;
  email: string;
  role: string;
  role_name?: string | null;
  facility_ids: string;
  invited_by: string | null;
  status: "pending" | "accepted" | "revoked" | "expired";
  expires_at: string;
  accepted_at: string | null;
  created_at: string;
  organization_name?: string | null;
}

interface SqliteTemplateRow {
  id: string;
  organization_id: string;
  name: string;
  description: string | null;
  role_id: string | null;
  facility_id: string | null;
  layout_json: string;
  is_default: number;
  created_at: string | null;
  updated_at: string | null;
}

function mapSqliteUser(row: SqliteUserRow): TenantUserRecord {
  return {
    id: row.id,
    clerkUserId: row.id,
    organizationId: row.organization_id,
    email: row.email,
    firstName: row.firstName,
    lastName: row.lastName,
    status: normalizeUserStatus(row.status),
  };
}

function parseFacilityIdsJson(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed)
      ? parsed.filter((id): id is string => typeof id === "string" && id.trim().length > 0)
      : [];
  } catch {
    return [];
  }
}

function mapSqliteInvitation(row: SqliteInvitationRow): TenantInvitationRecord {
  return {
    id: row.id,
    organization_id: row.organization_id,
    email: row.email,
    role: row.role,
    role_name: row.role_name ?? null,
    facility_ids: parseFacilityIdsJson(row.facility_ids),
    invited_by: row.invited_by,
    status: row.status,
    expires_at: row.expires_at,
    accepted_at: row.accepted_at,
    created_at: row.created_at,
    organization_name: row.organization_name ?? null,
  };
}

function mapSqliteTemplate(row: SqliteTemplateRow): DashboardTemplateSummary {
  return {
    id: row.id,
    organizationId: row.organization_id,
    name: row.name,
    description: row.description ?? "",
    roleId: row.role_id ?? null,
    facilityId: row.facility_id ?? null,
    isDefault: row.is_default === 1,
    isBuiltIn: false,
    layout: parseLayoutItems(row.layout_json),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function ensureSqliteDashboardTables(db: Database.Database): void {
  db.exec(`
  CREATE TABLE IF NOT EXISTS Module_Entitlements (
    id TEXT PRIMARY KEY,
    organization_id TEXT NOT NULL,
    module_key TEXT NOT NULL,
    enabled INTEGER NOT NULL DEFAULT 1,
    config_json TEXT NOT NULL DEFAULT '{}',
    granted_by TEXT,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    UNIQUE(organization_id, module_key),
    FOREIGN KEY (organization_id) REFERENCES Organizations(id) ON DELETE CASCADE
  );

  CREATE TABLE IF NOT EXISTS Dashboard_Templates (
    id TEXT PRIMARY KEY,
    organization_id TEXT NOT NULL,
    name TEXT NOT NULL,
    description TEXT,
    role_id TEXT,
    facility_id TEXT,
    layout_json TEXT NOT NULL DEFAULT '[]',
    is_default INTEGER NOT NULL DEFAULT 0,
    created_by TEXT,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (organization_id) REFERENCES Organizations(id) ON DELETE CASCADE
  );

  CREATE TABLE IF NOT EXISTS User_Dashboard_Layouts (
    id TEXT PRIMARY KEY,
    organization_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    facility_id TEXT,
    template_id TEXT,
    layout_json TEXT NOT NULL DEFAULT '[]',
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    UNIQUE(organization_id, user_id),
    FOREIGN KEY (organization_id) REFERENCES Organizations(id) ON DELETE CASCADE,
    FOREIGN KEY (user_id) REFERENCES Users(id) ON DELETE CASCADE
  );

  CREATE TABLE IF NOT EXISTS User_Module_Overrides (
    id TEXT PRIMARY KEY,
    organization_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    module_key TEXT NOT NULL,
    effect TEXT NOT NULL CHECK (effect IN ('grant', 'revoke')),
    granted_by TEXT,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    UNIQUE(organization_id, user_id, module_key),
    FOREIGN KEY (organization_id) REFERENCES Organizations(id) ON DELETE CASCADE,
    FOREIGN KEY (user_id) REFERENCES Users(id) ON DELETE CASCADE
  );

  CREATE INDEX IF NOT EXISTS idx_dashboard_templates_org
    ON Dashboard_Templates(organization_id);
  CREATE INDEX IF NOT EXISTS idx_user_dashboard_layouts_org_user
    ON User_Dashboard_Layouts(organization_id, user_id);
  CREATE INDEX IF NOT EXISTS idx_user_module_overrides_org_user
    ON User_Module_Overrides(organization_id, user_id);
  `);
}

function generateUniqueSqliteSlug(db: Database.Database, organizationName: string): string {
  const base = slugifyOrgName(organizationName);
  const existing = db
    .prepare("SELECT id FROM Organizations WHERE slug = ?")
    .get(base) as { id: string } | undefined;
  if (!existing) return base;
  const suffix = crypto.randomBytes(3).toString("hex");
  return `${base}-${suffix}`;
}

export function createSqliteTenantStore(db: Database.Database): TenantStore {
  ensureSqliteDashboardTables(db);

  function hydrateUserProfileSync(
    user: TenantUserRecord,
    clerkId: string,
    preferredOrgId?: string | null
  ): { profile: TenantHydratedUserProfile; access: UserAccessRecord[] } {
    const fallbackOrgId = preferredOrgId ?? user.organizationId ?? DEFAULT_ORG_ID;
    const access = db
      .prepare(
        `
        SELECT
          r.id as role_id,
          r.name as role_name,
          l.id as location_id,
          l.name as location_name,
          COALESCE(l.organization_id, ua.organization_id, ?) as organization_id
        FROM User_Access ua
        JOIN Roles r ON ua.role_id = r.id
        JOIN Locations l ON ua.location_id = l.id
        WHERE ua.user_id = ?
      `
      )
      .all(fallbackOrgId, user.id) as UserAccessRecord[];

    const resolvedOrgId = access[0]?.organization_id ?? fallbackOrgId;
    const roles = Array.from(new Set(access.map((a) => a.role_id)));
    const capabilities = deriveCapabilitiesForRoles(roles);
    const isOrgWide = roles.some((roleId) => ORG_WIDE_ROLES.has(roleId));

    const facilities = isOrgWide
      ? (db
          .prepare("SELECT id, name, type, address FROM Locations WHERE organization_id = ?")
          .all(resolvedOrgId) as Array<{
          id: string;
          name: string;
          type: string | null;
          address: string | null;
        }>)
      : Array.from(
          new Map(
            access.map((a) => [a.location_id, { id: a.location_id, name: a.location_name }])
          ).values()
        );

    const organization =
      (db
        .prepare(
          `
          SELECT
            id,
            name,
            slug,
            COALESCE(plan_tier, 'free_full_access') as plan_tier,
            COALESCE(subscription_status, 'active') as subscription_status,
            organization_type,
            COALESCE(timezone, 'UTC') as timezone
          FROM Organizations
          WHERE id = ?
        `
        )
        .get(resolvedOrgId) as TenantOrganizationSummary | undefined) ?? null;

    const entitlements = (
      db
        .prepare(
          "SELECT module_key FROM Module_Entitlements WHERE organization_id = ? AND enabled = 1 ORDER BY module_key ASC"
        )
        .all(resolvedOrgId) as Array<{ module_key: string }>
    ).map((row) => row.module_key);

    return {
      access,
      profile: {
        id: user.id,
        clerk_user_id: clerkId,
        organization_id: resolvedOrgId,
        email: user.email,
        firstName: user.firstName,
        lastName: user.lastName,
        status: user.status,
        needsOnboarding: false,
        roles,
        capabilities,
        facilities,
        access,
        organization,
        entitlements,
      },
    };
  }

  function ensureBootstrapAdminProvisionedSync(
    identity: VerifiedClerkIdentity
  ): TenantBootstrapAdminProvisionResult | null {
    const normalizedClerkId = identity.clerkUserId.trim();
    const normalizedEmail = identity.email?.trim().toLowerCase() ?? "";
    const bootstrapAdmins = getServerConfig().bootstrapAdminEmails;

    if (
      !normalizedClerkId ||
      !normalizedEmail ||
      !identity.emailVerified ||
      !bootstrapAdmins.includes(normalizedEmail)
    ) {
      return null;
    }

    return db.transaction((): TenantBootstrapAdminProvisionResult | null => {
      ensureSystemRoles(db);

      let existing = db
        .prepare(
          "SELECT id, organization_id, email, firstName, lastName, status FROM Users WHERE id = ?"
        )
        .get(normalizedClerkId) as SqliteUserRow | undefined;

      if (!existing) {
        const emailMatch = db
          .prepare(
            "SELECT id, organization_id, email, firstName, lastName, status FROM Users WHERE LOWER(email) = ?"
          )
          .get(normalizedEmail) as SqliteUserRow | undefined;

        if (emailMatch) {
          if (isLinkedToDifferentClerkUser(emailMatch.id, normalizedClerkId)) {
            return null;
          }
          existing = emailMatch;
        }
      }

      if (existing && isUserDisabled(existing.status)) {
        return { user: mapSqliteUser(existing), bootstrapped: false, accessAdded: false };
      }

      if (!existing) {
        db.prepare(
          "INSERT OR IGNORE INTO Organizations (id, name, slug, status, plan_tier, subscription_status) VALUES (?, ?, ?, ?, ?, ?)"
        ).run(
          DEFAULT_ORG_ID,
          "Default Organization",
          "default",
          "active",
          "free_full_access",
          "active"
        );

        const insertEntitlement = db.prepare(
          "INSERT OR IGNORE INTO Module_Entitlements (id, organization_id, module_key, enabled, config_json) VALUES (?, ?, ?, 1, '{}')"
        );
        for (const moduleKey of CORE_WORKSPACE_MODULE_KEYS) {
          insertEntitlement.run(`ent-${DEFAULT_ORG_ID}-${moduleKey}`, DEFAULT_ORG_ID, moduleKey);
        }

        let defaultLoc = db
          .prepare(
            "SELECT id, organization_id FROM Locations WHERE organization_id = ? ORDER BY rowid ASC LIMIT 1"
          )
          .get(DEFAULT_ORG_ID) as { id: string; organization_id: string } | undefined;

        if (!defaultLoc) {
          db.prepare(
            "INSERT OR IGNORE INTO Locations (id, organization_id, name, address, type) VALUES (?, ?, ?, ?, ?)"
          ).run("loc1", DEFAULT_ORG_ID, "Primary Facility", null, "Facility");
          defaultLoc = db
            .prepare(
              "SELECT id, organization_id FROM Locations WHERE organization_id = ? ORDER BY rowid ASC LIMIT 1"
            )
            .get(DEFAULT_ORG_ID) as { id: string; organization_id: string } | undefined;
        }

        const targetOrgId = defaultLoc?.organization_id ?? DEFAULT_ORG_ID;
        const targetLocId = defaultLoc?.id ?? "loc1";

        const insertUserResult = db
          .prepare(
            "INSERT OR IGNORE INTO Users (id, organization_id, email, firstName, lastName, status) VALUES (?, ?, ?, ?, ?, ?)"
          )
          .run(
            normalizedClerkId,
            targetOrgId,
            normalizedEmail,
            identity.firstName ?? null,
            identity.lastName ?? null,
            "Active"
          );

        const insertAccessResult = db
          .prepare(
            "INSERT OR IGNORE INTO User_Access (user_id, role_id, location_id, organization_id) VALUES (?, ?, ?, ?)"
          )
          .run(normalizedClerkId, "admin", targetLocId, targetOrgId);

        const createdUser =
          (db
            .prepare(
              "SELECT id, organization_id, email, firstName, lastName, status FROM Users WHERE id = ?"
            )
            .get(normalizedClerkId) as SqliteUserRow | undefined) ?? {
            id: normalizedClerkId,
            organization_id: targetOrgId,
            email: normalizedEmail,
            firstName: identity.firstName ?? null,
            lastName: identity.lastName ?? null,
            status: "Active",
          };

        return {
          user: mapSqliteUser(createdUser),
          bootstrapped: insertUserResult.changes > 0,
          accessAdded: insertAccessResult.changes > 0,
        };
      }

      const orgId = existing.organization_id ?? DEFAULT_ORG_ID;
      const existingEntCount = db
        .prepare("SELECT COUNT(*) as count FROM Module_Entitlements WHERE organization_id = ?")
        .get(orgId) as { count: number };
      if (existingEntCount.count === 0) {
        const insertEntitlement = db.prepare(
          "INSERT OR IGNORE INTO Module_Entitlements (id, organization_id, module_key, enabled, config_json) VALUES (?, ?, ?, 1, '{}')"
        );
        for (const moduleKey of CORE_WORKSPACE_MODULE_KEYS) {
          insertEntitlement.run(`ent-${orgId}-${moduleKey}`, orgId, moduleKey);
        }
      }

      const hasValidAdmin = db
        .prepare(
          `
          SELECT COUNT(*) as count
          FROM User_Access ua
          JOIN Roles r ON ua.role_id = r.id
          JOIN Locations l ON ua.location_id = l.id
          WHERE ua.user_id = ?
            AND ua.role_id IN ('admin', 'org_admin', 'super_admin')
        `
        )
        .get(existing.id) as { count: number };

      let accessAdded = false;
      if (hasValidAdmin.count === 0) {
        let defaultLoc = db
          .prepare("SELECT id FROM Locations WHERE organization_id = ? ORDER BY rowid ASC LIMIT 1")
          .get(orgId) as { id: string } | undefined;

        if (!defaultLoc) {
          const fallbackLocId = orgId === DEFAULT_ORG_ID ? "loc1" : `loc-${orgId.slice(0, 8)}`;
          db.prepare(
            "INSERT OR IGNORE INTO Locations (id, organization_id, name, address, type) VALUES (?, ?, ?, ?, ?)"
          ).run(fallbackLocId, orgId, "Primary Facility", null, "Facility");
          defaultLoc = db
            .prepare("SELECT id FROM Locations WHERE organization_id = ? ORDER BY rowid ASC LIMIT 1")
            .get(orgId) as { id: string } | undefined;
        }

        if (defaultLoc) {
          const insertRes = db
            .prepare(
              "INSERT OR IGNORE INTO User_Access (user_id, role_id, location_id, organization_id) VALUES (?, ?, ?, ?)"
            )
            .run(existing.id, "admin", defaultLoc.id, orgId);
          accessAdded = insertRes.changes > 0;
        }
      }

      return { user: mapSqliteUser(existing), bootstrapped: false, accessAdded };
    })();
  }

  return {
    backend: "sqlite",

    async checkHealth(): Promise<void> {
      db.prepare("SELECT 1").get();
    },

    async findUserByIdentity(
      clerkUserId: string,
      verifiedEmail?: string | null
    ): Promise<TenantUserRecord | null> {
      const normalizedClerkId = clerkUserId.trim();
      let row = db
        .prepare(
          "SELECT id, organization_id, email, firstName, lastName, status FROM Users WHERE id = ?"
        )
        .get(normalizedClerkId) as SqliteUserRow | undefined;

      if (!row && verifiedEmail) {
        row = db
          .prepare(
            "SELECT id, organization_id, email, firstName, lastName, status FROM Users WHERE LOWER(email) = ?"
          )
          .get(verifiedEmail.trim().toLowerCase()) as SqliteUserRow | undefined;
      }

      return row ? mapSqliteUser(row) : null;
    },

    async hasUnlinkedPlaceholderUsers(): Promise<boolean> {
      const row = db
        .prepare(
          "SELECT 1 as found FROM Users WHERE id NOT LIKE 'user_%' OR id LIKE '%placeholder%' LIMIT 1"
        )
        .get() as { found: number } | undefined;
      return Boolean(row?.found);
    },

    async ensureBootstrapAdminProvisioned(
      identity: VerifiedClerkIdentity
    ): Promise<TenantBootstrapAdminProvisionResult | null> {
      return ensureBootstrapAdminProvisionedSync(identity);
    },

    async getUserById(userId: string): Promise<TenantUserRecord | null> {
      const row = db
        .prepare(
          "SELECT id, organization_id, email, firstName, lastName, status FROM Users WHERE id = ?"
        )
        .get(userId) as SqliteUserRow | undefined;
      return row ? mapSqliteUser(row) : null;
    },

    async listUserAccess(
      userId: string,
      fallbackOrgId?: string | null
    ): Promise<UserAccessRecord[]> {
      return db
        .prepare(
          `
          SELECT
            ua.role_id,
            r.name as role_name,
            ua.location_id,
            l.name as location_name,
            COALESCE(l.organization_id, ua.organization_id, ?) as organization_id
          FROM User_Access ua
          JOIN Roles r ON ua.role_id = r.id
          JOIN Locations l ON ua.location_id = l.id
          WHERE ua.user_id = ?
        `
        )
        .all(fallbackOrgId ?? DEFAULT_ORG_ID, userId) as UserAccessRecord[];
    },

    async listOrgFacilities(
      organizationId: string,
      restrictFacilityIds?: string[]
    ): Promise<TenantFacilityRecord[]> {
      if (restrictFacilityIds !== undefined) {
        if (restrictFacilityIds.length === 0) return [];
        const placeholders = restrictFacilityIds.map(() => "?").join(", ");
        return db
          .prepare(
            `SELECT id, organization_id, name, address, type FROM Locations WHERE organization_id = ? AND id IN (${placeholders}) ORDER BY id ASC`
          )
          .all(organizationId, ...restrictFacilityIds) as TenantFacilityRecord[];
      }
      return db
        .prepare(
          "SELECT id, organization_id, name, address, type FROM Locations WHERE organization_id = ? ORDER BY id ASC"
        )
        .all(organizationId) as TenantFacilityRecord[];
    },

    async getFacilityAccessInfo(facilityId: string, organizationId: string) {
      const row = db
        .prepare(
          "SELECT id, organization_id, name, address, type FROM Locations WHERE id = ?"
        )
        .get(facilityId) as TenantFacilityRecord | undefined;

      if (!row) {
        return { exists: false, inOrganization: false, facility: null };
      }
      const inOrganization = row.organization_id === organizationId;
      return {
        exists: true,
        inOrganization,
        facility: inOrganization ? row : null,
      };
    },

    async hydrateUserProfile(user, clerkId, preferredOrgId) {
      return hydrateUserProfileSync(user, clerkId, preferredOrgId);
    },

    async syncAuthenticatedUser({ identity, isBootstrapAdmin }): Promise<SyncUserResult> {
      const clerkId = identity.clerkUserId.trim();
      const normalizedEmail = identity.email ? identity.email.trim().toLowerCase() : "";
      const firstName = identity.firstName ?? null;
      const lastName = identity.lastName ?? null;

      let userRow = db
        .prepare(
          "SELECT id, organization_id, email, firstName, lastName, status FROM Users WHERE id = ?"
        )
        .get(clerkId) as SqliteUserRow | undefined;

      if (!userRow && identity.emailVerified) {
        userRow = db
          .prepare(
            "SELECT id, organization_id, email, firstName, lastName, status FROM Users WHERE LOWER(email) = ?"
          )
          .get(normalizedEmail) as SqliteUserRow | undefined;
      }

      let bootstrapped = false;
      let resolvedUser: TenantUserRecord;

      if (!userRow) {
        if (isBootstrapAdmin) {
          const bootstrapResult = ensureBootstrapAdminProvisionedSync(identity);
          if (!bootstrapResult) {
            return {
              status: "not_provisioned",
              needsOnboarding: true,
              error:
                "Your account is not authorized for this workspace yet. Please contact an administrator to request access, or sign out to try a different account.",
            };
          }
          if (isUserDisabled(bootstrapResult.user.status)) {
            return {
              status: "disabled",
              error: "This account has been disabled. Please contact your administrator.",
            };
          }
          resolvedUser = bootstrapResult.user;
          bootstrapped = bootstrapResult.bootstrapped;
        } else {
          return {
            status: "not_provisioned",
            needsOnboarding: true,
            error:
              "Your account is not authorized for this workspace yet. Please contact an administrator to request access, or sign out to try a different account.",
          };
        }
      } else {
        if (isUserDisabled(userRow.status)) {
          return {
            status: "disabled",
            error: "This account has been disabled. Please contact your administrator.",
          };
        }

        if (userRow.id !== clerkId) {
          if (isLinkedToDifferentClerkUser(userRow.id, clerkId) || !identity.emailVerified) {
            return {
              status: "not_provisioned",
              needsOnboarding: false,
              error:
                "This email is already linked to another identity. Please contact an administrator.",
            };
          }

          const orgId = userRow.organization_id ?? DEFAULT_ORG_ID;
          const oldId = userRow.id;
          const oldFirstName = userRow.firstName;
          const oldLastName = userRow.lastName;

          db.transaction(() => {
            const existingAccess = db
              .prepare(
                "SELECT role_id, location_id, organization_id FROM User_Access WHERE user_id = ?"
              )
              .all(oldId) as Array<{
              role_id: string;
              location_id: string;
              organization_id: string | null;
            }>;

            db.prepare("DELETE FROM User_Access WHERE user_id = ?").run(oldId);
            db.prepare("DELETE FROM Users WHERE id = ?").run(oldId);
            db.prepare(
              "INSERT OR IGNORE INTO Users (id, organization_id, email, firstName, lastName, status) VALUES (?, ?, ?, ?, ?, ?)"
            ).run(
              clerkId,
              orgId,
              normalizedEmail,
              firstName ?? oldFirstName,
              lastName ?? oldLastName,
              "Active"
            );

            const insertAccess = db.prepare(
              "INSERT OR IGNORE INTO User_Access (user_id, role_id, location_id, organization_id) VALUES (?, ?, ?, ?)"
            );
            if (existingAccess.length > 0) {
              for (const row of existingAccess) {
                insertAccess.run(clerkId, row.role_id, row.location_id, row.organization_id ?? orgId);
              }
            } else if (isBootstrapAdmin) {
              insertAccess.run(clerkId, "admin", "loc1", orgId);
            }
          })();

          userRow = {
            id: clerkId,
            organization_id: orgId,
            email: normalizedEmail,
            firstName: firstName ?? oldFirstName,
            lastName: lastName ?? oldLastName,
            status: "Active",
          };
        }

        resolvedUser = mapSqliteUser(userRow);

        if (isBootstrapAdmin) {
          const repaired = ensureBootstrapAdminProvisionedSync(identity);
          if (repaired) {
            resolvedUser = repaired.user;
          }
        }
      }

      const mappedUser = resolvedUser;
      const { profile, access } = hydrateUserProfileSync(mappedUser, clerkId);

      if (access.length === 0 && !isBootstrapAdmin) {
        return {
          status: "not_provisioned",
          needsOnboarding: true,
          error:
            "Your account has no active workspace role assignments. Please contact an administrator.",
        };
      }

      return {
        status: "ok",
        user: mappedUser,
        profile,
        access,
        bootstrapped,
      };
    },

    async hasActiveOrganizationMembership(clerkUserId: string, normalizedEmail: string) {
      const existingRow = db
        .prepare(
          "SELECT id, organization_id, email, firstName, lastName, status FROM Users WHERE id = ? OR LOWER(email) = ? LIMIT 1"
        )
        .get(clerkUserId, normalizedEmail) as SqliteUserRow | undefined;

      if (!existingRow) {
        return { hasOrg: false, existingUser: null };
      }

      const existingAccess = db
        .prepare(
          `
          SELECT COUNT(*) as count
          FROM User_Access ua
          JOIN Roles r ON ua.role_id = r.id
          JOIN Locations l ON ua.location_id = l.id
          WHERE ua.user_id = ?
        `
        )
        .get(existingRow.id) as { count: number };

      return {
        hasOrg: Boolean(existingRow.organization_id) && existingAccess.count > 0,
        existingUser: mapSqliteUser(existingRow),
      };
    },

    async createOnboardedOrganization(
      params: CreateOnboardedOrgParams
    ): Promise<CreateOnboardedOrgResult> {
      const clerkId = params.identity.clerkUserId.trim();
      const normalizedEmail = (params.identity.email ?? "").trim().toLowerCase();
      const slug = generateUniqueSqliteSlug(db, params.organizationName);
      const preparedInvites: PreparedOnboardedInvite[] = [];

      const createdUserRow = db.transaction(() => {
        ensureSystemRoles(db);

        db.prepare(
          `
          INSERT INTO Organizations
            (id, name, slug, status, plan_tier, subscription_status, organization_type, timezone, settings_json, created_by)
          VALUES (?, ?, ?, 'active', 'free_full_access', 'active', ?, ?, ?, ?)
        `
        ).run(
          params.organizationId,
          params.organizationName,
          slug,
          params.organizationType,
          params.timezone,
          JSON.stringify(params.settingsJson),
          clerkId
        );

        db.prepare(
          `
          INSERT INTO Locations (id, organization_id, name, address, type)
          VALUES (?, ?, ?, ?, ?)
        `
        ).run(
          params.facility.id,
          params.organizationId,
          params.facility.name,
          params.facility.address,
          params.facility.type
        );

        const insertEntitlement = db.prepare(
          `
          INSERT INTO Module_Entitlements
            (id, organization_id, module_key, enabled, config_json, granted_by)
          VALUES (?, ?, ?, 1, ?, ?)
        `
        );
        for (const moduleKey of CORE_WORKSPACE_MODULE_KEYS) {
          insertEntitlement.run(
            crypto.randomUUID(),
            params.organizationId,
            moduleKey,
            JSON.stringify({
              highlightedInOnboarding: params.highlightedModules.has(moduleKey),
            }),
            clerkId
          );
        }

        const existingUser = params.existingUser;
        if (existingUser && existingUser.id !== clerkId) {
          const isLinkedToAnotherClerkUser =
            existingUser.id.startsWith("user_") &&
            !existingUser.id.includes("placeholder");
          if (isLinkedToAnotherClerkUser) {
            throw new TenantStoreDomainError(
              409,
              "EMAIL_ALREADY_LINKED",
              "This email is already linked to another identity."
            );
          }
          db.prepare("DELETE FROM User_Access WHERE user_id = ?").run(existingUser.id);
          db.prepare("DELETE FROM Users WHERE id = ?").run(existingUser.id);
        }

        if (existingUser && existingUser.id === clerkId) {
          db.prepare("DELETE FROM User_Access WHERE user_id = ?").run(clerkId);
          db.prepare(
            `
            UPDATE Users
            SET organization_id = ?,
                email = ?,
                firstName = COALESCE(?, firstName),
                lastName = COALESCE(?, lastName),
                status = 'Active'
            WHERE id = ?
          `
          ).run(
            params.organizationId,
            normalizedEmail,
            params.identity.firstName ?? null,
            params.identity.lastName ?? null,
            clerkId
          );
        } else {
          db.prepare(
            "INSERT INTO Users (id, organization_id, email, firstName, lastName, status) VALUES (?, ?, ?, ?, ?, 'Active')"
          ).run(
            clerkId,
            params.organizationId,
            normalizedEmail,
            params.identity.firstName ?? null,
            params.identity.lastName ?? null
          );
        }

        const creatorAccessResult = db
          .prepare(
            "INSERT INTO User_Access (user_id, role_id, location_id, organization_id) VALUES (?, 'org_admin', ?, ?)"
          )
          .run(clerkId, params.facility.id, params.organizationId);
        if (creatorAccessResult.changes !== 1) {
          throw new Error("Failed to persist org_admin membership for organization creator.");
        }

        const insertInvite = db.prepare(
          `
          INSERT INTO Organization_Invitations
            (id, organization_id, email, role, facility_ids, token_hash, invited_by, status, expires_at, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)
        `
        );
        const getRole = db.prepare("SELECT id, name FROM Roles WHERE id = ?");

        for (const item of params.initialInvites) {
          const roleRow = getRole.get(item.role) as { id: string; name: string } | undefined;
          if (!roleRow) continue;

          insertInvite.run(
            item.inviteId,
            params.organizationId,
            item.email,
            roleRow.id,
            JSON.stringify([params.facility.id]),
            item.tokenHash,
            clerkId,
            params.expiresAt,
            params.createdAt
          );

          preparedInvites.push({
            id: item.inviteId,
            email: item.email,
            role: roleRow.id,
            roleName: roleRow.name,
            rawToken: item.rawToken,
            expiresAt: params.expiresAt,
            createdAt: params.createdAt,
          });
        }

        return db
          .prepare(
            "SELECT id, organization_id, email, firstName, lastName, status FROM Users WHERE id = ?"
          )
          .get(clerkId) as SqliteUserRow;
      })();

      return {
        organizationId: params.organizationId,
        slug,
        facility: {
          id: params.facility.id,
          organization_id: params.organizationId,
          name: params.facility.name,
          address: params.facility.address,
          type: params.facility.type,
        },
        user: mapSqliteUser(createdUserRow),
        preparedInvites,
      };
    },

    async getInvitationByTokenHash(tokenHash: string): Promise<TenantInvitationRecord | null> {
      const row = db
        .prepare(
          `
          SELECT
            oi.id,
            oi.organization_id,
            oi.email,
            oi.role,
            oi.facility_ids,
            oi.invited_by,
            oi.status,
            oi.expires_at,
            oi.accepted_at,
            oi.created_at,
            o.name as organization_name,
            r.name as role_name
          FROM Organization_Invitations oi
          JOIN Organizations o ON oi.organization_id = o.id
          LEFT JOIN Roles r ON oi.role = r.id
          WHERE oi.token_hash = ?
        `
        )
        .get(tokenHash) as SqliteInvitationRow | undefined;

      return row ? mapSqliteInvitation(row) : null;
    },

    async expireInvitationIfPending(inviteId: string): Promise<void> {
      db.prepare(
        "UPDATE Organization_Invitations SET status = 'expired' WHERE id = ? AND status = 'pending'"
      ).run(inviteId);
    },

    async acceptInvitation({ invite, identity, targetFacilityIds }) {
      const clerkId = identity.clerkUserId.trim();
      const normalizedEmail = (identity.email ?? "").trim().toLowerCase();

      const existingById = db
        .prepare(
          "SELECT id, organization_id, email, firstName, lastName, status FROM Users WHERE id = ?"
        )
        .get(clerkId) as SqliteUserRow | undefined;

      if (
        existingById &&
        existingById.organization_id &&
        existingById.organization_id !== invite.organization_id
      ) {
        const otherOrgAccess = db
          .prepare("SELECT COUNT(*) as count FROM User_Access WHERE user_id = ?")
          .get(existingById.id) as { count: number };
        if (otherOrgAccess.count > 0) {
          throw new TenantStoreDomainError(
            409,
            "ALREADY_HAS_ORGANIZATION",
            "This account already belongs to another organization. Sign out and use a separate account to accept this invitation."
          );
        }
      }

      const acceptedUser = db.transaction(() => {
        const updateResult = db
          .prepare(
            "UPDATE Organization_Invitations SET status = 'accepted', accepted_at = CURRENT_TIMESTAMP WHERE id = ? AND status = 'pending'"
          )
          .run(invite.id);

        if (updateResult.changes !== 1) {
          throw new TenantStoreDomainError(
            409,
            "INVITE_ALREADY_ACCEPTED",
            "Invitation is no longer pending."
          );
        }

        const existingByEmail = db
          .prepare(
            "SELECT id, organization_id, email, firstName, lastName, status FROM Users WHERE LOWER(email) = ?"
          )
          .get(normalizedEmail) as SqliteUserRow | undefined;

        if (existingByEmail && existingByEmail.id !== clerkId) {
          const isLinkedToAnotherClerkUser =
            existingByEmail.id.startsWith("user_") &&
            !existingByEmail.id.includes("placeholder");
          if (isLinkedToAnotherClerkUser) {
            throw new TenantStoreDomainError(
              409,
              "EMAIL_ALREADY_LINKED",
              "This email is already linked to another identity."
            );
          }
          db.prepare("DELETE FROM User_Access WHERE user_id = ?").run(existingByEmail.id);
          db.prepare("DELETE FROM Users WHERE id = ?").run(existingByEmail.id);
        }

        if (existingById) {
          db.prepare(
            `
            UPDATE Users
            SET organization_id = ?,
                email = ?,
                firstName = COALESCE(?, firstName),
                lastName = COALESCE(?, lastName),
                status = 'Active'
            WHERE id = ?
          `
          ).run(
            invite.organization_id,
            normalizedEmail,
            identity.firstName ?? null,
            identity.lastName ?? null,
            clerkId
          );
        } else {
          db.prepare(
            "INSERT INTO Users (id, organization_id, email, firstName, lastName, status) VALUES (?, ?, ?, ?, ?, 'Active')"
          ).run(
            clerkId,
            invite.organization_id,
            normalizedEmail,
            identity.firstName ?? null,
            identity.lastName ?? null
          );
        }

        const insertAccess = db.prepare(
          "INSERT OR IGNORE INTO User_Access (user_id, role_id, location_id, organization_id) VALUES (?, ?, ?, ?)"
        );
        for (const facilityId of targetFacilityIds) {
          insertAccess.run(clerkId, invite.role, facilityId, invite.organization_id);
        }

        return db
          .prepare(
            "SELECT id, organization_id, email, firstName, lastName, status FROM Users WHERE id = ?"
          )
          .get(clerkId) as SqliteUserRow;
      })();

      return { user: mapSqliteUser(acceptedUser) };
    },

    async listOrgInvitations(
      organizationId: string,
      nowIso: string
    ): Promise<TenantInvitationRecord[]> {
      db.prepare(
        "UPDATE Organization_Invitations SET status = 'expired' WHERE organization_id = ? AND status = 'pending' AND expires_at <= ?"
      ).run(organizationId, nowIso);

      const rows = db
        .prepare(
          `
          SELECT
            oi.id,
            oi.organization_id,
            oi.email,
            oi.role,
            r.name as role_name,
            oi.facility_ids,
            oi.invited_by,
            oi.status,
            oi.expires_at,
            oi.accepted_at,
            oi.created_at
          FROM Organization_Invitations oi
          LEFT JOIN Roles r ON oi.role = r.id
          WHERE oi.organization_id = ?
          ORDER BY oi.created_at DESC
        `
        )
        .all(organizationId) as SqliteInvitationRow[];

      return rows.map(mapSqliteInvitation);
    },

    async getRoleByKey(roleKey: string): Promise<TenantRoleRecord | null> {
      const row = db
        .prepare("SELECT id, name FROM Roles WHERE id = ?")
        .get(roleKey) as TenantRoleRecord | undefined;
      return row ?? null;
    },

    async getOrganizationSummary(
      organizationId: string
    ): Promise<TenantOrganizationSummary | null> {
      const row = db
        .prepare(
          `
          SELECT
            id,
            name,
            slug,
            COALESCE(plan_tier, 'free_full_access') as plan_tier,
            COALESCE(subscription_status, 'active') as subscription_status,
            organization_type,
            COALESCE(timezone, 'UTC') as timezone
          FROM Organizations
          WHERE id = ?
        `
        )
        .get(organizationId) as TenantOrganizationSummary | undefined;
      return row ?? null;
    },

    async isEmailMemberOfOrg(
      organizationId: string,
      normalizedEmail: string
    ): Promise<boolean> {
      const row = db
        .prepare(
          `
          SELECT u.id
          FROM Users u
          JOIN User_Access ua ON ua.user_id = u.id
          WHERE LOWER(u.email) = ? AND u.organization_id = ?
          LIMIT 1
        `
        )
        .get(normalizedEmail, organizationId) as { id: string } | undefined;
      return Boolean(row);
    },

    async createInvitation(params: CreateInvitationParams): Promise<void> {
      db.transaction(() => {
        db.prepare(
          "UPDATE Organization_Invitations SET status = 'revoked' WHERE organization_id = ? AND LOWER(email) = ? AND status = 'pending'"
        ).run(params.organizationId, params.email);

        db.prepare(
          `
          INSERT INTO Organization_Invitations
            (id, organization_id, email, role, facility_ids, token_hash, invited_by, status, expires_at, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)
        `
        ).run(
          params.id,
          params.organizationId,
          params.email,
          params.role,
          JSON.stringify(params.facilityIds),
          params.tokenHash,
          params.invitedBy,
          params.expiresAt,
          params.createdAt
        );
      })();
    },

    async revokeInvitation(organizationId: string, inviteId: string) {
      const existing = db
        .prepare(
          "SELECT id, organization_id, email, role, status FROM Organization_Invitations WHERE id = ? AND organization_id = ?"
        )
        .get(inviteId, organizationId) as
        | { id: string; organization_id: string; email: string; role: string; status: string }
        | undefined;

      if (!existing) {
        return { status: "not_found" as const };
      }
      if (existing.status !== "pending") {
        return { status: "not_revocable" as const, currentStatus: existing.status };
      }

      db.prepare(
        "UPDATE Organization_Invitations SET status = 'revoked' WHERE id = ? AND organization_id = ?"
      ).run(inviteId, organizationId);

      return {
        status: "revoked" as const,
        invitation: { id: existing.id, email: existing.email, role: existing.role },
      };
    },

    async getOrgEntitlementRows(organizationId: string) {
      const rows = db
        .prepare("SELECT module_key, enabled FROM Module_Entitlements WHERE organization_id = ?")
        .all(organizationId) as Array<{ module_key: string; enabled: number }>;
      return rows.map((row) => ({
        moduleKey: row.module_key,
        enabled: row.enabled === 1,
      }));
    },

    async upsertOrgEntitlements(organizationId, actorUserId, updates, now) {
      db.transaction(() => {
        const upsertStmt = db.prepare(`
          INSERT INTO Module_Entitlements
            (id, organization_id, module_key, enabled, config_json, granted_by, created_at, updated_at)
          VALUES (?, ?, ?, ?, '{}', ?, ?, ?)
          ON CONFLICT(organization_id, module_key)
          DO UPDATE SET enabled = excluded.enabled, granted_by = excluded.granted_by, updated_at = excluded.updated_at
        `);

        for (const update of updates) {
          const mod = MODULE_CATALOG_BY_KEY[update.moduleKey];
          const enabledInt = update.enabled ? 1 : 0;

          upsertStmt.run(
            crypto.randomUUID(),
            organizationId,
            mod.entitlementKey,
            enabledInt,
            actorUserId,
            now,
            now
          );

          if (mod.key !== mod.entitlementKey) {
            const aliasExists = db
              .prepare(
                "SELECT id FROM Module_Entitlements WHERE organization_id = ? AND module_key = ?"
              )
              .get(organizationId, mod.key) as { id: string } | undefined;
            if (aliasExists) {
              upsertStmt.run(
                crypto.randomUUID(),
                organizationId,
                mod.key,
                enabledInt,
                actorUserId,
                now,
                now
              );
            }
          }
        }
      })();
    },

    async getUserModuleOverrides(
      organizationId: string,
      userId: string
    ): Promise<UserModuleOverrideItem[]> {
      const rows = db
        .prepare(
          `
          SELECT module_key, effect, granted_by, updated_at
          FROM User_Module_Overrides
          WHERE organization_id = ? AND user_id = ?
          ORDER BY module_key ASC
        `
        )
        .all(organizationId, userId) as Array<{
        module_key: string;
        effect: string;
        granted_by: string | null;
        updated_at: string | null;
      }>;

      const result: UserModuleOverrideItem[] = [];
      for (const row of rows) {
        if (
          isDashboardModuleKey(row.module_key) &&
          (row.effect === "grant" || row.effect === "revoke")
        ) {
          result.push({
            moduleKey: row.module_key,
            effect: row.effect,
            grantedBy: row.granted_by,
            updatedAt: row.updated_at,
          });
        }
      }
      return result;
    },

    async updateUserModuleOverrides(organizationId, actorUserId, targetUserId, overrides, now) {
      db.transaction(() => {
        const upsertStmt = db.prepare(`
          INSERT INTO User_Module_Overrides
            (id, organization_id, user_id, module_key, effect, granted_by, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(organization_id, user_id, module_key)
          DO UPDATE SET effect = excluded.effect, granted_by = excluded.granted_by, updated_at = excluded.updated_at
        `);
        const deleteStmt = db.prepare(`
          DELETE FROM User_Module_Overrides
          WHERE organization_id = ? AND user_id = ? AND module_key = ?
        `);

        for (const item of overrides) {
          if (item.effect === "inherit") {
            deleteStmt.run(organizationId, targetUserId, item.moduleKey);
          } else {
            upsertStmt.run(
              crypto.randomUUID(),
              organizationId,
              targetUserId,
              item.moduleKey,
              item.effect,
              actorUserId,
              now,
              now
            );
          }
        }
      })();
    },

    async listCustomTemplates(organizationId: string): Promise<DashboardTemplateSummary[]> {
      const rows = db
        .prepare(
          `
          SELECT id, organization_id, name, description, role_id, facility_id,
                 layout_json, is_default, created_at, updated_at
          FROM Dashboard_Templates
          WHERE organization_id = ?
          ORDER BY is_default DESC, updated_at DESC, name ASC
        `
        )
        .all(organizationId) as SqliteTemplateRow[];
      return rows.map(mapSqliteTemplate);
    },

    async getCustomTemplateById(organizationId: string, templateId: string) {
      const existing = db
        .prepare("SELECT * FROM Dashboard_Templates WHERE id = ?")
        .get(templateId) as SqliteTemplateRow | undefined;
      if (!existing) {
        return { status: "not_found" as const };
      }
      if (existing.organization_id !== organizationId) {
        return { status: "forbidden_tenant" as const };
      }
      return { status: "found" as const, template: mapSqliteTemplate(existing) };
    },

    async createCustomTemplate(
      params: CreateCustomTemplateParams
    ): Promise<DashboardTemplateSummary> {
      db.transaction(() => {
        if (params.isDefault) {
          if (params.roleId) {
            db.prepare(
              "UPDATE Dashboard_Templates SET is_default = 0, updated_at = ? WHERE organization_id = ? AND role_id = ?"
            ).run(params.now, params.organizationId, params.roleId);
          } else {
            db.prepare(
              "UPDATE Dashboard_Templates SET is_default = 0, updated_at = ? WHERE organization_id = ? AND role_id IS NULL"
            ).run(params.now, params.organizationId);
          }
        }

        db.prepare(
          `
          INSERT INTO Dashboard_Templates
            (id, organization_id, name, description, role_id, facility_id, layout_json, is_default, created_by, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `
        ).run(
          params.id,
          params.organizationId,
          params.name,
          params.description,
          params.roleId,
          params.facilityId,
          JSON.stringify(params.layout),
          params.isDefault ? 1 : 0,
          params.createdBy,
          params.now,
          params.now
        );
      })();

      const created = db
        .prepare("SELECT * FROM Dashboard_Templates WHERE id = ?")
        .get(params.id) as SqliteTemplateRow;
      return mapSqliteTemplate(created);
    },

    async updateCustomTemplate(
      params: UpdateCustomTemplateParams
    ): Promise<DashboardTemplateSummary> {
      db.transaction(() => {
        if (params.isDefault) {
          if (params.roleId) {
            db.prepare(
              "UPDATE Dashboard_Templates SET is_default = 0, updated_at = ? WHERE organization_id = ? AND role_id = ? AND id != ?"
            ).run(params.now, params.organizationId, params.roleId, params.templateId);
          } else {
            db.prepare(
              "UPDATE Dashboard_Templates SET is_default = 0, updated_at = ? WHERE organization_id = ? AND role_id IS NULL AND id != ?"
            ).run(params.now, params.organizationId, params.templateId);
          }
        }

        db.prepare(
          `
          UPDATE Dashboard_Templates
          SET name = ?, description = ?, role_id = ?, facility_id = ?,
              layout_json = ?, is_default = ?, updated_at = ?
          WHERE id = ? AND organization_id = ?
        `
        ).run(
          params.name,
          params.description,
          params.roleId,
          params.facilityId,
          JSON.stringify(params.layout),
          params.isDefault ? 1 : 0,
          params.now,
          params.templateId,
          params.organizationId
        );
      })();

      const updated = db
        .prepare("SELECT * FROM Dashboard_Templates WHERE id = ?")
        .get(params.templateId) as SqliteTemplateRow;
      return mapSqliteTemplate(updated);
    },

    async getUserDashboardLayout(
      organizationId: string,
      userId: string
    ): Promise<DashboardLayoutItem[] | null> {
      const savedRow = db
        .prepare(
          "SELECT layout_json FROM User_Dashboard_Layouts WHERE organization_id = ? AND user_id = ?"
        )
        .get(organizationId, userId) as { layout_json: string } | undefined;
      if (!savedRow) return null;
      return parseLayoutItems(savedRow.layout_json);
    },

    async saveUserDashboardLayout(organizationId, userId, facilityId, layout, now) {
      const serialized = JSON.stringify(layout);
      const existing = db
        .prepare(
          "SELECT id FROM User_Dashboard_Layouts WHERE organization_id = ? AND user_id = ?"
        )
        .get(organizationId, userId) as { id: string } | undefined;

      if (existing) {
        db.prepare(
          `
          UPDATE User_Dashboard_Layouts
          SET layout_json = ?, facility_id = ?, updated_at = ?
          WHERE id = ? AND organization_id = ?
        `
        ).run(serialized, facilityId, now, existing.id, organizationId);
      } else {
        db.prepare(
          `
          INSERT INTO User_Dashboard_Layouts
            (id, organization_id, user_id, facility_id, layout_json, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?)
        `
        ).run(
          crypto.randomUUID(),
          organizationId,
          userId,
          facilityId,
          serialized,
          now,
          now
        );
      }
    },

    async deleteUserDashboardLayout(organizationId: string, userId: string): Promise<void> {
      db.prepare(
        "DELETE FROM User_Dashboard_Layouts WHERE organization_id = ? AND user_id = ?"
      ).run(organizationId, userId);
    },

    async listOrgMembersWithRoles(organizationId: string): Promise<OrgMemberWithRoles[]> {
      const userRows = db
        .prepare(
          `
          SELECT id, email, firstName, lastName, status
          FROM Users
          WHERE organization_id = ?
          ORDER BY LOWER(email) ASC
        `
        )
        .all(organizationId) as Array<{
        id: string;
        email: string;
        firstName: string | null;
        lastName: string | null;
        status: string;
      }>;

      const accessRows = db
        .prepare(
          `
          SELECT ua.user_id, ua.role_id, r.name as role_name
          FROM User_Access ua
          JOIN Roles r ON ua.role_id = r.id
          WHERE ua.organization_id = ?
        `
        )
        .all(organizationId) as Array<{
        user_id: string;
        role_id: string;
        role_name: string;
      }>;

      const rolesByUser = new Map<string, { ids: Set<string>; names: Set<string> }>();
      for (const row of accessRows) {
        let bucket = rolesByUser.get(row.user_id);
        if (!bucket) {
          bucket = { ids: new Set(), names: new Set() };
          rolesByUser.set(row.user_id, bucket);
        }
        bucket.ids.add(row.role_id);
        bucket.names.add(row.role_name);
      }

      return userRows.map((u) => {
        const bucket = rolesByUser.get(u.id);
        return {
          userId: u.id,
          clerkUserId: u.id,
          email: u.email,
          firstName: u.firstName,
          lastName: u.lastName,
          status: normalizeUserStatus(u.status),
          roles: bucket ? Array.from(bucket.ids) : [],
          roleNames: bucket ? Array.from(bucket.names) : [],
        };
      });
    },

    async getOrgMemberWithRoles(organizationId: string, targetUserIdOrClerkId: string) {
      const targetUser = db
        .prepare(
          "SELECT id, organization_id, email, firstName, lastName, status FROM Users WHERE id = ?"
        )
        .get(targetUserIdOrClerkId) as SqliteUserRow | undefined;

      if (!targetUser) {
        return { status: "not_found" as const };
      }
      if (targetUser.organization_id !== organizationId) {
        return { status: "forbidden_tenant" as const };
      }

      const accessRows = db
        .prepare(
          `
          SELECT ua.role_id, r.name as role_name
          FROM User_Access ua
          JOIN Roles r ON ua.role_id = r.id
          WHERE ua.user_id = ? AND ua.organization_id = ?
        `
        )
        .all(targetUser.id, organizationId) as Array<{
        role_id: string;
        role_name: string;
      }>;

      return {
        status: "found" as const,
        member: {
          userId: targetUser.id,
          clerkUserId: targetUser.id,
          email: targetUser.email,
          firstName: targetUser.firstName,
          lastName: targetUser.lastName,
          status: normalizeUserStatus(targetUser.status),
          roles: Array.from(new Set(accessRows.map((r) => r.role_id))),
          roleNames: Array.from(new Set(accessRows.map((r) => r.role_name))),
        },
      };
    },

    async listAdminUsers(organizationId: string): Promise<AdminUserListItem[]> {
      return db
        .prepare(
          `
          SELECT u.*, ua.role_id, ua.location_id, r.name as role_name, l.name as location_name
          FROM Users u
          LEFT JOIN User_Access ua ON u.id = ua.user_id AND ua.organization_id = ?
          LEFT JOIN Roles r ON ua.role_id = r.id
          LEFT JOIN Locations l ON ua.location_id = l.id AND l.organization_id = ?
          WHERE u.organization_id = ?
        `
        )
        .all(organizationId, organizationId, organizationId) as AdminUserListItem[];
    },

    async updateAdminUser({ organizationId, targetUserIdOrClerkId, roleId, locationId, status }) {
      const targetUser = db
        .prepare("SELECT id, organization_id FROM Users WHERE id = ?")
        .get(targetUserIdOrClerkId) as { id: string; organization_id: string } | undefined;

      if (!targetUser) {
        return { ok: false as const, status: 404 as const, code: "NOT_FOUND", error: "User not found" };
      }
      if (targetUser.organization_id !== organizationId) {
        return {
          ok: false as const,
          status: 403 as const,
          code: "FORBIDDEN_TENANT",
          error: "Access denied: user belongs to a different organization.",
        };
      }

      db.transaction(() => {
        if (status) {
          db.prepare("UPDATE Users SET status = ? WHERE id = ? AND organization_id = ?").run(
            status,
            targetUser.id,
            organizationId
          );
        }
        if (roleId && locationId) {
          const hasAccess = db
            .prepare(
              "SELECT COUNT(*) as count FROM User_Access WHERE user_id = ? AND organization_id = ?"
            )
            .get(targetUser.id, organizationId) as { count: number };
          if (hasAccess.count > 0) {
            db.prepare(
              "UPDATE User_Access SET role_id = ?, location_id = ? WHERE user_id = ? AND organization_id = ?"
            ).run(roleId, locationId, targetUser.id, organizationId);
          } else {
            db.prepare(
              "INSERT INTO User_Access (user_id, role_id, location_id, organization_id) VALUES (?, ?, ?, ?)"
            ).run(targetUser.id, roleId, locationId, organizationId);
          }
        }
      })();

      return { ok: true as const, resolvedUserId: targetUser.id };
    },

    async createAdminUser({ id, organizationId, email, firstName, lastName, roleId, locationId }) {
      const normalizedEmail = email.trim().toLowerCase();
      db.transaction(() => {
        db.prepare(
          "INSERT INTO Users (id, organization_id, email, firstName, lastName, status) VALUES (?, ?, ?, ?, ?, ?)"
        ).run(id, organizationId, normalizedEmail, firstName, lastName, "Active");

        if (roleId && locationId) {
          db.prepare(
            "INSERT INTO User_Access (user_id, role_id, location_id, organization_id) VALUES (?, ?, ?, ?)"
          ).run(id, roleId, locationId, organizationId);
        }
      })();
      return { id };
    },

    async createFacility({ id, organizationId, name, address, type }) {
      db.prepare(
        "INSERT INTO Locations (id, organization_id, name, address, type) VALUES (?, ?, ?, ?, ?)"
      ).run(id, organizationId, name, address, type);
      return { id };
    },

    async repairOrphanedOrgAdmins(
      options?: RepairOrgAdminOptions
    ): Promise<RepairOrgAdminResult> {
      return repairSqliteOrphanedOrgAdmins(db, options);
    },
  };
}
