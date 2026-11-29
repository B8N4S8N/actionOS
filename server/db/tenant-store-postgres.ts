import crypto from "crypto";
import { and, asc, desc, eq, inArray, isNull, lte, ne, or, sql } from "drizzle-orm";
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
import {
  isValidUuid,
  verifyPostgresConnection,
  withInviteTokenContext,
  withTenantContext,
  withUserLookupContext,
  type PostgresDb,
  type TenantCapableDb,
  type TenantTransactionLike,
} from "./postgres.js";
import {
  auditLogs,
  dashboardTemplates,
  dashboardWidgetGrants,
  facilities,
  facilityAssignments,
  membershipRoles,
  moduleEntitlements,
  organizationInvitations,
  organizationMemberships,
  organizations,
  roleDefinitions,
  userDashboardLayouts,
  users,
} from "./schema.js";
import { CORE_WORKSPACE_MODULE_KEYS, DEFAULT_ORG_ID } from "./sqlite.js";
import {
  CANONICAL_SYSTEM_ROLES,
  DEFAULT_POSTGRES_FACILITY_ID,
  DEFAULT_POSTGRES_ORG_ID,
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
  type RepairedOrgAdminRecord,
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

const ORG_ADMIN_ROLE_KEYS = new Set(["org_admin", "admin", "super_admin"]);
const RESIDENT_ROLE_KEYS = new Set(["resident", "client"]);

type PgExecutor = Pick<
  PostgresDb,
  "select" | "insert" | "update" | "delete" | "execute"
>;

function asTenantCapable(pgDb: PostgresDb): TenantCapableDb<TenantTransactionLike> {
  return pgDb as unknown as TenantCapableDb<TenantTransactionLike>;
}

function asPgTx(tx: TenantTransactionLike): PgExecutor {
  return tx as unknown as PgExecutor;
}

function toIsoString(value: Date | string | null | undefined): string | null {
  if (value == null) return null;
  if (value instanceof Date) return value.toISOString();
  return String(value);
}

function isUniqueConstraintError(error: unknown, constraintHint?: string): boolean {
  if (!error || typeof error !== "object") return false;
  const err = error as { code?: unknown; constraint?: unknown; message?: unknown; cause?: unknown };
  if (err.code === "23505") {
    if (!constraintHint) return true;
    const constraint = typeof err.constraint === "string" ? err.constraint : "";
    const message = typeof err.message === "string" ? err.message : "";
    return constraint.includes(constraintHint) || message.includes(constraintHint);
  }
  if (err.cause && err.cause !== error) {
    return isUniqueConstraintError(err.cause, constraintHint);
  }
  return false;
}

function mapPgUser(
  row: {
    id: string;
    clerkUserId: string | null;
    email: string;
    firstName: string | null;
    lastName: string | null;
    status: string;
  },
  organizationId: string | null = null
): TenantUserRecord {
  return {
    id: row.id,
    clerkUserId: row.clerkUserId,
    organizationId,
    email: row.email,
    firstName: row.firstName,
    lastName: row.lastName,
    status: normalizeUserStatus(row.status),
  };
}

function normalizeOverrideEffect(effect: string): "grant" | "revoke" | null {
  const lower = effect.trim().toLowerCase();
  if (lower === "grant" || lower === "allow") return "grant";
  if (lower === "revoke" || lower === "deny") return "revoke";
  return null;
}

export function createPostgresTenantStore(pgDb: PostgresDb): TenantStore {
  async function findSystemOrOrgRole(
    executor: PgExecutor,
    roleKey: string,
    organizationId?: string | null
  ): Promise<{ id: string; key: string; name: string } | null> {
    const normalizedKey = roleKey.trim();
    const rows = await executor
      .select({
        id: roleDefinitions.id,
        key: roleDefinitions.key,
        name: roleDefinitions.name,
        organizationId: roleDefinitions.organizationId,
      })
      .from(roleDefinitions)
      .where(
        organizationId && isValidUuid(organizationId)
          ? and(
              eq(roleDefinitions.key, normalizedKey),
              or(
                isNull(roleDefinitions.organizationId),
                eq(roleDefinitions.organizationId, organizationId)
              )
            )
          : and(eq(roleDefinitions.key, normalizedKey), isNull(roleDefinitions.organizationId))
      );

    // Prefer system role if present, otherwise org-specific role
    const systemMatch = rows.find((r) => r.organizationId === null);
    const match = systemMatch ?? rows[0];
    if (match) {
      return { id: match.id, key: match.key, name: match.name };
    }

    // Best-effort seed fallback for canonical system roles when DB has not been seeded
    const canonical = CANONICAL_SYSTEM_ROLES.find((r) => r.key === normalizedKey);
    if (canonical) {
      try {
        const inserted = await executor
          .insert(roleDefinitions)
          .values({
            organizationId: null,
            key: canonical.key,
            name: canonical.name,
            description: canonical.description,
            isSystem: true,
            isMeta: canonical.isMeta,
          })
          .onConflictDoNothing()
          .returning({
            id: roleDefinitions.id,
            key: roleDefinitions.key,
            name: roleDefinitions.name,
          });
        if (inserted[0]) {
          return inserted[0];
        }
      } catch {
        // Under strict non-owner RLS roles, system role inserts may be denied if migration wasn't run.
      }
    }

    return null;
  }

  async function ensureRoleUuid(
    executor: PgExecutor,
    roleKey: string,
    organizationId?: string | null
  ): Promise<{ id: string; key: string; name: string }> {
    const found = await findSystemOrOrgRole(executor, roleKey, organizationId);
    if (!found) {
      throw new Error(
        `System role "${roleKey}" is missing in PostgreSQL role_definitions. Run database migrations (npm run db:migrate).`
      );
    }
    return found;
  }

  async function findRawUserByIdentity(
    clerkUserId: string,
    verifiedEmail?: string | null
  ): Promise<{
    id: string;
    clerkUserId: string | null;
    email: string;
    firstName: string | null;
    lastName: string | null;
    status: string;
  } | null> {
    const normalizedClerkId = clerkUserId.trim();
    const byClerk = await pgDb
      .select({
        id: users.id,
        clerkUserId: users.clerkUserId,
        email: users.email,
        firstName: users.firstName,
        lastName: users.lastName,
        status: users.status,
      })
      .from(users)
      .where(
        isValidUuid(normalizedClerkId)
          ? or(eq(users.clerkUserId, normalizedClerkId), eq(users.id, normalizedClerkId))
          : eq(users.clerkUserId, normalizedClerkId)
      )
      .limit(1);

    if (byClerk[0]) {
      return byClerk[0];
    }

    if (verifiedEmail) {
      const normalizedEmail = verifiedEmail.trim().toLowerCase();
      const byEmail = await pgDb
        .select({
          id: users.id,
          clerkUserId: users.clerkUserId,
          email: users.email,
          firstName: users.firstName,
          lastName: users.lastName,
          status: users.status,
        })
        .from(users)
        .where(sql`LOWER(${users.email}) = ${normalizedEmail}`)
        .limit(1);

      if (byEmail[0]) {
        return byEmail[0];
      }
    }

    return null;
  }

  async function findRawUserByIdOrClerkId(target: string): Promise<{
    id: string;
    clerkUserId: string | null;
    email: string;
    firstName: string | null;
    lastName: string | null;
    status: string;
  } | null> {
    const normalized = target.trim();
    if (!normalized) return null;

    const rows = await pgDb
      .select({
        id: users.id,
        clerkUserId: users.clerkUserId,
        email: users.email,
        firstName: users.firstName,
        lastName: users.lastName,
        status: users.status,
      })
      .from(users)
      .where(
        isValidUuid(normalized)
          ? or(eq(users.id, normalized), eq(users.clerkUserId, normalized))
          : eq(users.clerkUserId, normalized)
      )
      .limit(1);

    return rows[0] ?? null;
  }

  async function listActiveMembershipsForUser(userId: string): Promise<
    Array<{
      id: string;
      organizationId: string;
      roleId: string;
      status: string;
    }>
  > {
    if (!isValidUuid(userId)) return [];
    const rows = await withUserLookupContext(
      userId,
      async (tx) => {
        const exec = asPgTx(tx);
        return exec
          .select({
            id: organizationMemberships.id,
            organizationId: organizationMemberships.organizationId,
            roleId: organizationMemberships.roleId,
            status: organizationMemberships.status,
          })
          .from(organizationMemberships)
          .where(eq(organizationMemberships.userId, userId))
          .orderBy(asc(organizationMemberships.createdAt));
      },
      asTenantCapable(pgDb)
    );

    return rows.filter((row) => !isUserDisabled(row.status));
  }

  async function loadAccessRecordsForMembership(
    orgId: string,
    membership: { id: string; organizationId: string; roleId: string }
  ): Promise<UserAccessRecord[]> {
    return withTenantContext(
      orgId,
      async (tx) => {
        const exec = asPgTx(tx);

        const [orgFacilities, assignments, extraRoles, primaryRoleRows] = await Promise.all([
          exec
            .select({
              id: facilities.id,
              name: facilities.name,
            })
            .from(facilities)
            .where(eq(facilities.organizationId, orgId))
            .orderBy(asc(facilities.createdAt)),
          exec
            .select({
              facilityId: facilityAssignments.facilityId,
              facilityName: facilities.name,
              roleKey: roleDefinitions.key,
              roleName: roleDefinitions.name,
            })
            .from(facilityAssignments)
            .innerJoin(facilities, eq(facilityAssignments.facilityId, facilities.id))
            .leftJoin(roleDefinitions, eq(facilityAssignments.roleId, roleDefinitions.id))
            .where(
              and(
                eq(facilityAssignments.organizationId, orgId),
                eq(facilityAssignments.membershipId, membership.id)
              )
            ),
          exec
            .select({
              roleKey: roleDefinitions.key,
              roleName: roleDefinitions.name,
            })
            .from(membershipRoles)
            .innerJoin(roleDefinitions, eq(membershipRoles.roleId, roleDefinitions.id))
            .where(
              and(
                eq(membershipRoles.organizationId, orgId),
                eq(membershipRoles.membershipId, membership.id)
              )
            ),
          exec
            .select({
              roleKey: roleDefinitions.key,
              roleName: roleDefinitions.name,
            })
            .from(roleDefinitions)
            .where(eq(roleDefinitions.id, membership.roleId))
            .limit(1),
        ]);

        const primaryRole = primaryRoleRows[0] ?? extraRoles[0] ?? null;
        if (!primaryRole) {
          return [];
        }

        const records: UserAccessRecord[] = [];
        const seen = new Set<string>();
        const pushRecord = (rec: UserAccessRecord) => {
          const dedupeKey = `${rec.organization_id}:${rec.role_id}:${rec.location_id}`;
          if (!seen.has(dedupeKey)) {
            seen.add(dedupeKey);
            records.push(rec);
          }
        };

        for (const fa of assignments) {
          const roleKey = fa.roleKey ?? primaryRole.roleKey;
          const roleName = fa.roleName ?? primaryRole.roleName;
          pushRecord({
            role_id: roleKey,
            role_name: roleName,
            location_id: fa.facilityId,
            location_name: fa.facilityName,
            organization_id: orgId,
          });
        }

        const defaultFacility =
          assignments[0]
            ? { id: assignments[0].facilityId, name: assignments[0].facilityName }
            : orgFacilities[0] ?? null;

        if (defaultFacility) {
          for (const extra of extraRoles) {
            pushRecord({
              role_id: extra.roleKey,
              role_name: extra.roleName,
              location_id: defaultFacility.id,
              location_name: defaultFacility.name,
              organization_id: orgId,
            });
          }

          if (records.length === 0) {
            pushRecord({
              role_id: primaryRole.roleKey,
              role_name: primaryRole.roleName,
              location_id: defaultFacility.id,
              location_name: defaultFacility.name,
              organization_id: orgId,
            });
          }
        }

        return records;
      },
      asTenantCapable(pgDb)
    );
  }

  async function listUserAccessInternal(userId: string): Promise<UserAccessRecord[]> {
    const memberships = await listActiveMembershipsForUser(userId);
    if (memberships.length === 0) return [];

    const allAccess: UserAccessRecord[] = [];
    for (const membership of memberships) {
      const records = await loadAccessRecordsForMembership(
        membership.organizationId,
        membership
      );
      allAccess.push(...records);
    }
    return allAccess;
  }

  async function hydrateUserProfileInternal(
    user: TenantUserRecord,
    clerkId: string,
    preferredOrgId?: string | null
  ): Promise<{ profile: TenantHydratedUserProfile; access: UserAccessRecord[] }> {
    const allAccess = await listUserAccessInternal(user.id);
    const resolvedOrgId =
      preferredOrgId && isValidUuid(preferredOrgId)
        ? preferredOrgId
        : allAccess[0]?.organization_id ?? user.organizationId ?? "";

    const orgAccess = resolvedOrgId
      ? allAccess.filter((a) => a.organization_id === resolvedOrgId)
      : allAccess;
    const roles = Array.from(new Set(orgAccess.map((a) => a.role_id)));
    const capabilities = deriveCapabilitiesForRoles(roles);
    const isOrgWide = roles.some((roleId) => ORG_WIDE_ROLES.has(roleId));

    let orgFacilities: Array<{
      id: string;
      name: string;
      type?: string | null;
      address?: string | null;
    }> = [];
    let organization: TenantOrganizationSummary | null = null;
    let entitlements: string[] = [];

    if (resolvedOrgId && isValidUuid(resolvedOrgId)) {
      const tenantData = await withTenantContext(
        resolvedOrgId,
        async (tx) => {
          const exec = asPgTx(tx);
          const [orgRows, facRows, entRows] = await Promise.all([
            exec
              .select({
                id: organizations.id,
                name: organizations.name,
                slug: organizations.slug,
                planTier: organizations.planTier,
                subscriptionStatus: organizations.subscriptionStatus,
                organizationType: organizations.organizationType,
                timezone: organizations.timezone,
              })
              .from(organizations)
              .where(eq(organizations.id, resolvedOrgId))
              .limit(1),
            isOrgWide
              ? exec
                  .select({
                    id: facilities.id,
                    name: facilities.name,
                    type: facilities.facilityType,
                    address: facilities.address,
                  })
                  .from(facilities)
                  .where(eq(facilities.organizationId, resolvedOrgId))
                  .orderBy(asc(facilities.createdAt))
              : Promise.resolve([]),
            exec
              .select({
                moduleKey: moduleEntitlements.moduleKey,
              })
              .from(moduleEntitlements)
              .where(
                and(
                  eq(moduleEntitlements.organizationId, resolvedOrgId),
                  eq(moduleEntitlements.enabled, true)
                )
              )
              .orderBy(asc(moduleEntitlements.moduleKey)),
          ]);

          return {
            orgRow: orgRows[0] ?? null,
            facRows,
            entitlements: entRows.map((e) => e.moduleKey),
          };
        },
        asTenantCapable(pgDb)
      );

      if (tenantData.orgRow) {
        organization = {
          id: tenantData.orgRow.id,
          name: tenantData.orgRow.name,
          slug: tenantData.orgRow.slug,
          plan_tier: tenantData.orgRow.planTier || "free_full_access",
          subscription_status: tenantData.orgRow.subscriptionStatus || "active",
          organization_type: tenantData.orgRow.organizationType ?? null,
          timezone: tenantData.orgRow.timezone || "UTC",
        };
      }

      orgFacilities = isOrgWide
        ? tenantData.facRows
        : Array.from(
            new Map(
              orgAccess.map((a) => [a.location_id, { id: a.location_id, name: a.location_name }])
            ).values()
          );

      entitlements = tenantData.entitlements;
    }

    return {
      access: orgAccess,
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
        facilities: orgFacilities,
        access: orgAccess,
        organization,
        entitlements,
      },
    };
  }

  async function ensureBootstrapAdminWorkspace(
    userId: string,
    existingOrgId?: string | null
  ): Promise<{ organizationId: string; accessAdded: boolean }> {
    const targetOrgId =
      existingOrgId && isValidUuid(existingOrgId) ? existingOrgId : DEFAULT_POSTGRES_ORG_ID;

    let accessAdded = false;

    await withTenantContext(
      targetOrgId,
      async (tx) => {
        const exec = asPgTx(tx);
        const adminRole = await ensureRoleUuid(exec, "admin", targetOrgId);

        const existingOrg = await exec
          .select({ id: organizations.id })
          .from(organizations)
          .where(eq(organizations.id, targetOrgId))
          .limit(1);

        if (!existingOrg[0]) {
          await exec
            .insert(organizations)
            .values({
              id: targetOrgId,
              name: "Default Organization",
              slug:
                targetOrgId === DEFAULT_POSTGRES_ORG_ID
                  ? "default"
                  : `org-${targetOrgId.slice(0, 8)}`,
              status: "active",
              planTier: "free_full_access",
              subscriptionStatus: "active",
              timezone: "UTC",
              createdBy: userId,
            })
            .onConflictDoNothing();
        }

        const existingEnts = await exec
          .select({ id: moduleEntitlements.id })
          .from(moduleEntitlements)
          .where(eq(moduleEntitlements.organizationId, targetOrgId))
          .limit(1);

        if (existingEnts.length === 0) {
          for (const moduleKey of CORE_WORKSPACE_MODULE_KEYS) {
            await exec
              .insert(moduleEntitlements)
              .values({
                organizationId: targetOrgId,
                moduleKey,
                enabled: true,
                configJson: {},
                grantedBy: userId,
              })
              .onConflictDoNothing();
          }
        }

        let existingFacilities = await exec
          .select({ id: facilities.id })
          .from(facilities)
          .where(eq(facilities.organizationId, targetOrgId))
          .orderBy(asc(facilities.createdAt))
          .limit(1);

        if (!existingFacilities[0]) {
          const candidateFacilityId =
            targetOrgId === DEFAULT_POSTGRES_ORG_ID
              ? DEFAULT_POSTGRES_FACILITY_ID
              : crypto.randomUUID();
          await exec
            .insert(facilities)
            .values({
              id: candidateFacilityId,
              organizationId: targetOrgId,
              name: "Primary Facility",
              facilityType: "Facility",
              status: "active",
            })
            .onConflictDoNothing();
          existingFacilities = await exec
            .select({ id: facilities.id })
            .from(facilities)
            .where(eq(facilities.organizationId, targetOrgId))
            .orderBy(asc(facilities.createdAt))
            .limit(1);
        }

        const facilityId =
          existingFacilities[0]?.id ??
          (targetOrgId === DEFAULT_POSTGRES_ORG_ID
            ? DEFAULT_POSTGRES_FACILITY_ID
            : crypto.randomUUID());

        let existingMembership = await exec
          .select({
            id: organizationMemberships.id,
            roleId: organizationMemberships.roleId,
            status: organizationMemberships.status,
          })
          .from(organizationMemberships)
          .where(
            and(
              eq(organizationMemberships.organizationId, targetOrgId),
              eq(organizationMemberships.userId, userId)
            )
          )
          .limit(1);

        if (!existingMembership[0]) {
          await exec
            .insert(organizationMemberships)
            .values({
              id: crypto.randomUUID(),
              organizationId: targetOrgId,
              userId,
              roleId: adminRole.id,
              status: "active",
            })
            .onConflictDoNothing();
          existingMembership = await exec
            .select({
              id: organizationMemberships.id,
              roleId: organizationMemberships.roleId,
              status: organizationMemberships.status,
            })
            .from(organizationMemberships)
            .where(
              and(
                eq(organizationMemberships.organizationId, targetOrgId),
                eq(organizationMemberships.userId, userId)
              )
            )
            .limit(1);
        } else if (
          existingMembership[0].roleId !== adminRole.id ||
          existingMembership[0].status !== "active"
        ) {
          await exec
            .update(organizationMemberships)
            .set({ roleId: adminRole.id, status: "active", updatedAt: new Date() })
            .where(eq(organizationMemberships.id, existingMembership[0].id));
        }

        const membershipId = existingMembership[0]?.id;
        if (!membershipId) {
          throw new Error("Failed to resolve organization membership for bootstrap admin.");
        }

        const insertedRole = await exec
          .insert(membershipRoles)
          .values({
            organizationId: targetOrgId,
            membershipId,
            roleId: adminRole.id,
          })
          .onConflictDoNothing()
          .returning({ membershipId: membershipRoles.membershipId });

        const insertedAssignment = await exec
          .insert(facilityAssignments)
          .values({
            organizationId: targetOrgId,
            membershipId,
            facilityId,
            roleId: adminRole.id,
            isPrimary: true,
          })
          .onConflictDoNothing()
          .returning({ id: facilityAssignments.id });

        accessAdded = insertedRole.length > 0 || insertedAssignment.length > 0;
      },
      asTenantCapable(pgDb)
    );

    return { organizationId: targetOrgId, accessAdded };
  }

  async function ensureBootstrapAdminProvisionedInternal(
    identity: VerifiedClerkIdentity
  ): Promise<TenantBootstrapAdminProvisionResult | null> {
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

    let existing = await findRawUserByIdentity(normalizedClerkId, null);
    if (!existing) {
      const emailMatch = await findRawUserByIdentity(normalizedClerkId, normalizedEmail);
      if (emailMatch) {
        if (isLinkedToDifferentClerkUser(emailMatch.clerkUserId, normalizedClerkId)) {
          return null;
        }
        existing = emailMatch;
      }
    }

    if (existing && isUserDisabled(existing.status)) {
      return { user: mapPgUser(existing, null), bootstrapped: false, accessAdded: false };
    }

    if (!existing) {
      const newUserId = crypto.randomUUID();
      const inserted = await pgDb
        .insert(users)
        .values({
          id: newUserId,
          clerkUserId: normalizedClerkId,
          email: normalizedEmail,
          firstName: identity.firstName ?? null,
          lastName: identity.lastName ?? null,
          status: "Active",
        })
        .onConflictDoNothing()
        .returning({
          id: users.id,
          clerkUserId: users.clerkUserId,
          email: users.email,
          firstName: users.firstName,
          lastName: users.lastName,
          status: users.status,
        });

      let rawUser = inserted[0] ?? null;
      let bootstrapped = Boolean(rawUser);

      if (!rawUser) {
        // Another concurrent request won the race to create this user; re-select safely.
        rawUser = await findRawUserByIdentity(normalizedClerkId, normalizedEmail);
        if (!rawUser || isLinkedToDifferentClerkUser(rawUser.clerkUserId, normalizedClerkId)) {
          return null;
        }
        if (isUserDisabled(rawUser.status)) {
          return { user: mapPgUser(rawUser, null), bootstrapped: false, accessAdded: false };
        }
        bootstrapped = false;
      }

      const ws = await ensureBootstrapAdminWorkspace(rawUser.id, null);
      return {
        user: mapPgUser(rawUser, ws.organizationId),
        bootstrapped,
        accessAdded: ws.accessAdded,
      };
    }

    const existingAccess = await listUserAccessInternal(existing.id);
    const hasValidAdmin = existingAccess.some((a) => ORG_ADMIN_ROLE_KEYS.has(a.role_id));

    if (!hasValidAdmin) {
      const ws = await ensureBootstrapAdminWorkspace(
        existing.id,
        existingAccess[0]?.organization_id ?? null
      );
      return {
        user: mapPgUser(existing, ws.organizationId),
        bootstrapped: false,
        accessAdded: ws.accessAdded,
      };
    }

    return {
      user: mapPgUser(existing, existingAccess[0]?.organization_id ?? null),
      bootstrapped: false,
      accessAdded: false,
    };
  }

  function mapPgTemplateRow(row: {
    id: string;
    organizationId: string;
    name: string;
    description: string | null;
    roleKey: string | null;
    joinedRoleKey?: string | null;
    facilityId: string | null;
    layoutJson: unknown;
    isDefault: boolean;
    createdAt: Date | string | null;
    updatedAt: Date | string | null;
  }): DashboardTemplateSummary {
    return {
      id: row.id,
      organizationId: row.organizationId,
      name: row.name,
      description: row.description ?? "",
      roleId: row.roleKey ?? row.joinedRoleKey ?? null,
      facilityId: row.facilityId ?? null,
      isDefault: Boolean(row.isDefault),
      isBuiltIn: false,
      layout: parseLayoutItems(row.layoutJson),
      createdAt: toIsoString(row.createdAt),
      updatedAt: toIsoString(row.updatedAt),
    };
  }

  return {
    backend: "postgres",

    async checkHealth(): Promise<void> {
      await verifyPostgresConnection(pgDb);
    },

    async findUserByIdentity(
      clerkUserId: string,
      verifiedEmail?: string | null
    ): Promise<TenantUserRecord | null> {
      const row = await findRawUserByIdentity(clerkUserId, verifiedEmail);
      if (!row) return null;
      const memberships = await listActiveMembershipsForUser(row.id);
      return mapPgUser(row, memberships[0]?.organizationId ?? null);
    },

    async hasUnlinkedPlaceholderUsers(): Promise<boolean> {
      const rows = await pgDb
        .select({ id: users.id })
        .from(users)
        .where(
          or(
            isNull(users.clerkUserId),
            sql`${users.clerkUserId} NOT LIKE 'user_%'`,
            sql`${users.clerkUserId} LIKE '%placeholder%'`
          )
        )
        .limit(1);
      return rows.length > 0;
    },

    async ensureBootstrapAdminProvisioned(
      identity: VerifiedClerkIdentity
    ): Promise<TenantBootstrapAdminProvisionResult | null> {
      return ensureBootstrapAdminProvisionedInternal(identity);
    },

    async getUserById(userId: string): Promise<TenantUserRecord | null> {
      const row = await findRawUserByIdOrClerkId(userId);
      if (!row) return null;
      const memberships = await listActiveMembershipsForUser(row.id);
      return mapPgUser(row, memberships[0]?.organizationId ?? null);
    },

    async listUserAccess(userId: string): Promise<UserAccessRecord[]> {
      return listUserAccessInternal(userId);
    },

    async listOrgFacilities(
      organizationId: string,
      restrictFacilityIds?: string[]
    ): Promise<TenantFacilityRecord[]> {
      if (!isValidUuid(organizationId)) return [];
      if (restrictFacilityIds !== undefined && restrictFacilityIds.length === 0) {
        return [];
      }

      const validRestricted = restrictFacilityIds?.filter((id) => isValidUuid(id));
      if (restrictFacilityIds !== undefined && (!validRestricted || validRestricted.length === 0)) {
        return [];
      }

      return withTenantContext(
        organizationId,
        async (tx) => {
          const exec = asPgTx(tx);
          const rows = await exec
            .select({
              id: facilities.id,
              organization_id: facilities.organizationId,
              name: facilities.name,
              address: facilities.address,
              type: facilities.facilityType,
            })
            .from(facilities)
            .where(
              validRestricted
                ? and(
                    eq(facilities.organizationId, organizationId),
                    inArray(facilities.id, validRestricted)
                  )
                : eq(facilities.organizationId, organizationId)
            )
            .orderBy(asc(facilities.createdAt));

          return rows;
        },
        asTenantCapable(pgDb)
      );
    },

    async getFacilityAccessInfo(facilityId: string, organizationId: string) {
      if (!isValidUuid(facilityId) || !isValidUuid(organizationId)) {
        return { exists: false, inOrganization: false, facility: null };
      }

      const row = await withTenantContext(
        organizationId,
        async (tx) => {
          const exec = asPgTx(tx);
          const rows = await exec
            .select({
              id: facilities.id,
              organization_id: facilities.organizationId,
              name: facilities.name,
              address: facilities.address,
              type: facilities.facilityType,
            })
            .from(facilities)
            .where(
              and(
                eq(facilities.id, facilityId),
                eq(facilities.organizationId, organizationId)
              )
            )
            .limit(1);
          return rows[0] ?? null;
        },
        asTenantCapable(pgDb)
      );

      if (!row) {
        return { exists: false, inOrganization: false, facility: null };
      }

      return { exists: true, inOrganization: true, facility: row };
    },

    async hydrateUserProfile(user, clerkId, preferredOrgId) {
      return hydrateUserProfileInternal(user, clerkId, preferredOrgId);
    },

    async syncAuthenticatedUser({ identity, isBootstrapAdmin }): Promise<SyncUserResult> {
      const clerkId = identity.clerkUserId.trim();
      const normalizedEmail = identity.email ? identity.email.trim().toLowerCase() : "";
      const firstName = identity.firstName ?? null;
      const lastName = identity.lastName ?? null;

      let rawUser = await findRawUserByIdentity(
        clerkId,
        identity.emailVerified ? normalizedEmail : null
      );
      let bootstrapped = false;
      let preferredOrgId: string | null = null;
      let resolvedUser: TenantUserRecord;

      if (!rawUser) {
        if (!isBootstrapAdmin) {
          return {
            status: "not_provisioned",
            needsOnboarding: true,
            error:
              "Your account is not authorized for this workspace yet. Please contact an administrator to request access, or sign out to try a different account.",
          };
        }

        const bootstrapResult = await ensureBootstrapAdminProvisionedInternal(identity);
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
        preferredOrgId = bootstrapResult.user.organizationId;
        bootstrapped = bootstrapResult.bootstrapped;
      } else {
        if (isUserDisabled(rawUser.status)) {
          return {
            status: "disabled",
            error: "This account has been disabled. Please contact your administrator.",
          };
        }

        if (rawUser.clerkUserId !== clerkId) {
          if (isLinkedToDifferentClerkUser(rawUser.clerkUserId, clerkId) || !identity.emailVerified) {
            return {
              status: "not_provisioned",
              needsOnboarding: false,
              error:
                "This email is already linked to another identity. Please contact an administrator.",
            };
          }

          const updated = await pgDb
            .update(users)
            .set({
              clerkUserId: clerkId,
              email: normalizedEmail,
              firstName: firstName ?? rawUser.firstName,
              lastName: lastName ?? rawUser.lastName,
              status: "Active",
              updatedAt: new Date(),
            })
            .where(eq(users.id, rawUser.id))
            .returning({
              id: users.id,
              clerkUserId: users.clerkUserId,
              email: users.email,
              firstName: users.firstName,
              lastName: users.lastName,
              status: users.status,
            });
          if (updated[0]) {
            rawUser = updated[0];
          }
        }

        resolvedUser = mapPgUser(rawUser, preferredOrgId);

        if (isBootstrapAdmin) {
          const repaired = await ensureBootstrapAdminProvisionedInternal(identity);
          if (repaired) {
            resolvedUser = repaired.user;
            preferredOrgId = repaired.user.organizationId;
          }
        }
      }

      const mappedUser = resolvedUser;
      const { profile, access } = await hydrateUserProfileInternal(
        mappedUser,
        clerkId,
        preferredOrgId
      );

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
        user: { ...mappedUser, organizationId: profile.organization_id },
        profile,
        access,
        bootstrapped,
      };
    },

    async hasActiveOrganizationMembership(clerkUserId: string, normalizedEmail: string) {
      const rawUser = await findRawUserByIdentity(clerkUserId, normalizedEmail);
      if (!rawUser) {
        return { hasOrg: false, existingUser: null };
      }
      const access = await listUserAccessInternal(rawUser.id);
      const primaryOrgId = access[0]?.organization_id ?? null;
      return {
        hasOrg: Boolean(primaryOrgId) && access.length > 0,
        existingUser: mapPgUser(rawUser, primaryOrgId),
      };
    },

    async createOnboardedOrganization(
      params: CreateOnboardedOrgParams
    ): Promise<CreateOnboardedOrgResult> {
      const clerkId = params.identity.clerkUserId.trim();
      const normalizedEmail = (params.identity.email ?? "").trim().toLowerCase();
      const baseSlug = slugifyOrgName(params.organizationName);

      const attemptCreate = async (slug: string): Promise<CreateOnboardedOrgResult> => {
        const preparedInvites: PreparedOnboardedInvite[] = [];

        const createdUser = await withTenantContext(
          params.organizationId,
          async (tx) => {
            const exec = asPgTx(tx);
            const orgAdminRole = await ensureRoleUuid(exec, "org_admin", params.organizationId);

            // Resolve or create user first so we have a valid UUID for created_by / granted_by / invited_by
            let userRow: {
              id: string;
              clerkUserId: string | null;
              email: string;
              firstName: string | null;
              lastName: string | null;
              status: string;
            };

            const existingByClerkOrEmail = await exec
              .select({
                id: users.id,
                clerkUserId: users.clerkUserId,
                email: users.email,
                firstName: users.firstName,
                lastName: users.lastName,
                status: users.status,
              })
              .from(users)
              .where(
                or(
                  eq(users.clerkUserId, clerkId),
                  sql`LOWER(${users.email}) = ${normalizedEmail}`
                )
              )
              .limit(1);

            const existing = existingByClerkOrEmail[0];
            if (existing) {
              const existingClerk = existing.clerkUserId ?? "";
              const isLinkedToAnotherClerkUser =
                existingClerk.length > 0 &&
                existingClerk !== clerkId &&
                existingClerk.startsWith("user_") &&
                !existingClerk.includes("placeholder");

              if (isLinkedToAnotherClerkUser) {
                throw new TenantStoreDomainError(
                  409,
                  "EMAIL_ALREADY_LINKED",
                  "This email is already linked to another identity."
                );
              }

              const updated = await exec
                .update(users)
                .set({
                  clerkUserId: clerkId,
                  email: normalizedEmail,
                  firstName: params.identity.firstName ?? existing.firstName,
                  lastName: params.identity.lastName ?? existing.lastName,
                  status: "Active",
                  updatedAt: new Date(),
                })
                .where(eq(users.id, existing.id))
                .returning({
                  id: users.id,
                  clerkUserId: users.clerkUserId,
                  email: users.email,
                  firstName: users.firstName,
                  lastName: users.lastName,
                  status: users.status,
                });
              userRow = updated[0];
            } else {
              const inserted = await exec
                .insert(users)
                .values({
                  id: crypto.randomUUID(),
                  clerkUserId: clerkId,
                  email: normalizedEmail,
                  firstName: params.identity.firstName ?? null,
                  lastName: params.identity.lastName ?? null,
                  status: "Active",
                })
                .returning({
                  id: users.id,
                  clerkUserId: users.clerkUserId,
                  email: users.email,
                  firstName: users.firstName,
                  lastName: users.lastName,
                  status: users.status,
                });
              userRow = inserted[0];
            }

            await exec.insert(organizations).values({
              id: params.organizationId,
              name: params.organizationName,
              slug,
              status: "active",
              planTier: "free_full_access",
              subscriptionStatus: "active",
              organizationType: params.organizationType,
              timezone: params.timezone,
              settingsJson: params.settingsJson,
              createdBy: userRow.id,
            });

            await exec.insert(facilities).values({
              id: params.facility.id,
              organizationId: params.organizationId,
              name: params.facility.name,
              address: params.facility.address,
              facilityType: params.facility.type,
              timezone: params.timezone,
              status: "active",
            });

            for (const moduleKey of CORE_WORKSPACE_MODULE_KEYS) {
              await exec.insert(moduleEntitlements).values({
                id: crypto.randomUUID(),
                organizationId: params.organizationId,
                moduleKey,
                enabled: true,
                configJson: {
                  highlightedInOnboarding: params.highlightedModules.has(moduleKey),
                },
                grantedBy: userRow.id,
              });
            }

            const membershipId = crypto.randomUUID();
            await exec.insert(organizationMemberships).values({
              id: membershipId,
              organizationId: params.organizationId,
              userId: userRow.id,
              roleId: orgAdminRole.id,
              status: "active",
            });

            await exec.insert(membershipRoles).values({
              organizationId: params.organizationId,
              membershipId,
              roleId: orgAdminRole.id,
            });

            await exec.insert(facilityAssignments).values({
              id: crypto.randomUUID(),
              organizationId: params.organizationId,
              membershipId,
              facilityId: params.facility.id,
              roleId: orgAdminRole.id,
              isPrimary: true,
            });

            for (const item of params.initialInvites) {
              const roleRow = await findSystemOrOrgRole(exec, item.role, params.organizationId);
              if (!roleRow) continue;

              await exec.insert(organizationInvitations).values({
                id: item.inviteId,
                organizationId: params.organizationId,
                email: item.email,
                role: roleRow.key,
                facilityIds: [params.facility.id],
                tokenHash: item.tokenHash,
                invitedBy: userRow.id,
                status: "pending",
                expiresAt: new Date(params.expiresAt),
                createdAt: new Date(params.createdAt),
              });

              preparedInvites.push({
                id: item.inviteId,
                email: item.email,
                role: roleRow.key,
                roleName: roleRow.name,
                rawToken: item.rawToken,
                expiresAt: params.expiresAt,
                createdAt: params.createdAt,
              });
            }

            return userRow;
          },
          asTenantCapable(pgDb)
        );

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
          user: mapPgUser(createdUser, params.organizationId),
          preparedInvites,
        };
      };

      try {
        return await attemptCreate(baseSlug);
      } catch (error) {
        if (isUniqueConstraintError(error, "organizations_slug_uq")) {
          const suffixedSlug = `${baseSlug}-${crypto.randomBytes(3).toString("hex")}`;
          return attemptCreate(suffixedSlug);
        }
        throw error;
      }
    },

    async getInvitationByTokenHash(tokenHash: string): Promise<TenantInvitationRecord | null> {
      const inviteRow = await withInviteTokenContext(
        tokenHash,
        async (tx) => {
          const exec = asPgTx(tx);
          const rows = await exec
            .select({
              id: organizationInvitations.id,
              organizationId: organizationInvitations.organizationId,
              email: organizationInvitations.email,
              role: organizationInvitations.role,
              facilityIds: organizationInvitations.facilityIds,
              invitedBy: organizationInvitations.invitedBy,
              status: organizationInvitations.status,
              expiresAt: organizationInvitations.expiresAt,
              acceptedAt: organizationInvitations.acceptedAt,
              createdAt: organizationInvitations.createdAt,
            })
            .from(organizationInvitations)
            .where(eq(organizationInvitations.tokenHash, tokenHash))
            .limit(1);
          return rows[0] ?? null;
        },
        asTenantCapable(pgDb)
      );

      if (!inviteRow) return null;

      const meta = await withTenantContext(
        inviteRow.organizationId,
        async (tx) => {
          const exec = asPgTx(tx);
          const [orgRows, roleRow] = await Promise.all([
            exec
              .select({ name: organizations.name })
              .from(organizations)
              .where(eq(organizations.id, inviteRow.organizationId))
              .limit(1),
            findSystemOrOrgRole(exec, inviteRow.role, inviteRow.organizationId),
          ]);
          return {
            orgName: orgRows[0]?.name ?? null,
            roleName: roleRow?.name ?? null,
          };
        },
        asTenantCapable(pgDb)
      );

      return {
        id: inviteRow.id,
        organization_id: inviteRow.organizationId,
        email: inviteRow.email,
        role: inviteRow.role,
        role_name: meta.roleName,
        facility_ids: Array.isArray(inviteRow.facilityIds) ? inviteRow.facilityIds : [],
        invited_by: inviteRow.invitedBy,
        status: inviteRow.status as TenantInvitationRecord["status"],
        expires_at: toIsoString(inviteRow.expiresAt) ?? new Date(0).toISOString(),
        accepted_at: toIsoString(inviteRow.acceptedAt),
        created_at: toIsoString(inviteRow.createdAt) ?? new Date(0).toISOString(),
        organization_name: meta.orgName,
      };
    },

    async expireInvitationIfPending(inviteId: string, organizationId: string): Promise<void> {
      if (!isValidUuid(inviteId) || !isValidUuid(organizationId)) return;
      await withTenantContext(
        organizationId,
        async (tx) => {
          const exec = asPgTx(tx);
          await exec
            .update(organizationInvitations)
            .set({ status: "expired" })
            .where(
              and(
                eq(organizationInvitations.id, inviteId),
                eq(organizationInvitations.organizationId, organizationId),
                eq(organizationInvitations.status, "pending")
              )
            );
        },
        asTenantCapable(pgDb)
      );
    },

    async acceptInvitation({ invite, identity, targetFacilityIds }) {
      const clerkId = identity.clerkUserId.trim();
      const normalizedEmail = (identity.email ?? "").trim().toLowerCase();

      const existingByClerk = await findRawUserByIdentity(clerkId, null);
      if (existingByClerk) {
        const memberships = await listActiveMembershipsForUser(existingByClerk.id);
        const belongsToOtherOrg = memberships.some(
          (m) => m.organizationId !== invite.organization_id
        );
        if (belongsToOtherOrg) {
          throw new TenantStoreDomainError(
            409,
            "ALREADY_HAS_ORGANIZATION",
            "This account already belongs to another organization. Sign out and use a separate account to accept this invitation."
          );
        }
      }

      const acceptedUser = await withTenantContext(
        invite.organization_id,
        async (tx) => {
          const exec = asPgTx(tx);

          const updatedInvite = await exec
            .update(organizationInvitations)
            .set({ status: "accepted", acceptedAt: new Date() })
            .where(
              and(
                eq(organizationInvitations.id, invite.id),
                eq(organizationInvitations.organizationId, invite.organization_id),
                eq(organizationInvitations.status, "pending")
              )
            )
            .returning({ id: organizationInvitations.id });

          if (updatedInvite.length !== 1) {
            throw new TenantStoreDomainError(
              409,
              "INVITE_ALREADY_ACCEPTED",
              "Invitation is no longer pending."
            );
          }

          const roleDef = await ensureRoleUuid(exec, invite.role, invite.organization_id);

          const existingByEmailRows = await exec
            .select({
              id: users.id,
              clerkUserId: users.clerkUserId,
              email: users.email,
              firstName: users.firstName,
              lastName: users.lastName,
              status: users.status,
            })
            .from(users)
            .where(sql`LOWER(${users.email}) = ${normalizedEmail}`)
            .limit(1);

          const existingByEmail = existingByEmailRows[0] ?? null;
          let targetUserRow: {
            id: string;
            clerkUserId: string | null;
            email: string;
            firstName: string | null;
            lastName: string | null;
            status: string;
          };

          if (existingByEmail && existingByEmail.clerkUserId !== clerkId) {
            const linkedClerk = existingByEmail.clerkUserId ?? "";
            const isLinkedToAnotherClerkUser =
              linkedClerk.length > 0 &&
              linkedClerk.startsWith("user_") &&
              !linkedClerk.includes("placeholder");
            if (isLinkedToAnotherClerkUser) {
              throw new TenantStoreDomainError(
                409,
                "EMAIL_ALREADY_LINKED",
                "This email is already linked to another identity."
              );
            }
          }

          const userToUpdate = existingByClerk ?? existingByEmail;
          if (userToUpdate) {
            const updated = await exec
              .update(users)
              .set({
                clerkUserId: clerkId,
                email: normalizedEmail,
                firstName: identity.firstName ?? userToUpdate.firstName,
                lastName: identity.lastName ?? userToUpdate.lastName,
                status: "Active",
                updatedAt: new Date(),
              })
              .where(eq(users.id, userToUpdate.id))
              .returning({
                id: users.id,
                clerkUserId: users.clerkUserId,
                email: users.email,
                firstName: users.firstName,
                lastName: users.lastName,
                status: users.status,
              });
            targetUserRow = updated[0];
          } else {
            const inserted = await exec
              .insert(users)
              .values({
                id: crypto.randomUUID(),
                clerkUserId: clerkId,
                email: normalizedEmail,
                firstName: identity.firstName ?? null,
                lastName: identity.lastName ?? null,
                status: "Active",
              })
              .returning({
                id: users.id,
                clerkUserId: users.clerkUserId,
                email: users.email,
                firstName: users.firstName,
                lastName: users.lastName,
                status: users.status,
              });
            targetUserRow = inserted[0];
          }

          const existingMembershipRows = await exec
            .select({ id: organizationMemberships.id })
            .from(organizationMemberships)
            .where(
              and(
                eq(organizationMemberships.organizationId, invite.organization_id),
                eq(organizationMemberships.userId, targetUserRow.id)
              )
            )
            .limit(1);

          const membershipId = existingMembershipRows[0]?.id ?? crypto.randomUUID();
          if (!existingMembershipRows[0]) {
            await exec.insert(organizationMemberships).values({
              id: membershipId,
              organizationId: invite.organization_id,
              userId: targetUserRow.id,
              roleId: roleDef.id,
              status: "active",
              invitedBy:
                invite.invited_by && isValidUuid(invite.invited_by) ? invite.invited_by : null,
            });
          } else {
            await exec
              .update(organizationMemberships)
              .set({ roleId: roleDef.id, status: "active", updatedAt: new Date() })
              .where(eq(organizationMemberships.id, membershipId));
          }

          await exec
            .insert(membershipRoles)
            .values({
              organizationId: invite.organization_id,
              membershipId,
              roleId: roleDef.id,
            })
            .onConflictDoNothing();

          for (let i = 0; i < targetFacilityIds.length; i += 1) {
            const facilityId = targetFacilityIds[i];
            if (!isValidUuid(facilityId)) continue;
            await exec
              .insert(facilityAssignments)
              .values({
                id: crypto.randomUUID(),
                organizationId: invite.organization_id,
                membershipId,
                facilityId,
                roleId: roleDef.id,
                isPrimary: i === 0,
              })
              .onConflictDoNothing();
          }

          return targetUserRow;
        },
        asTenantCapable(pgDb)
      );

      return { user: mapPgUser(acceptedUser, invite.organization_id) };
    },

    async listOrgInvitations(
      organizationId: string,
      nowIso: string
    ): Promise<TenantInvitationRecord[]> {
      if (!isValidUuid(organizationId)) return [];
      return withTenantContext(
        organizationId,
        async (tx) => {
          const exec = asPgTx(tx);
          await exec
            .update(organizationInvitations)
            .set({ status: "expired" })
            .where(
              and(
                eq(organizationInvitations.organizationId, organizationId),
                eq(organizationInvitations.status, "pending"),
                lte(organizationInvitations.expiresAt, new Date(nowIso))
              )
            );

          const [rows, roles] = await Promise.all([
            exec
              .select({
                id: organizationInvitations.id,
                organizationId: organizationInvitations.organizationId,
                email: organizationInvitations.email,
                role: organizationInvitations.role,
                facilityIds: organizationInvitations.facilityIds,
                invitedBy: organizationInvitations.invitedBy,
                status: organizationInvitations.status,
                expiresAt: organizationInvitations.expiresAt,
                acceptedAt: organizationInvitations.acceptedAt,
                createdAt: organizationInvitations.createdAt,
              })
              .from(organizationInvitations)
              .where(eq(organizationInvitations.organizationId, organizationId))
              .orderBy(desc(organizationInvitations.createdAt)),
            exec
              .select({
                key: roleDefinitions.key,
                name: roleDefinitions.name,
              })
              .from(roleDefinitions)
              .where(
                or(
                  isNull(roleDefinitions.organizationId),
                  eq(roleDefinitions.organizationId, organizationId)
                )
              ),
          ]);

          const roleNameByKey = new Map(roles.map((r) => [r.key, r.name]));

          return rows.map((row) => ({
            id: row.id,
            organization_id: row.organizationId,
            email: row.email,
            role: row.role,
            role_name: roleNameByKey.get(row.role) ?? null,
            facility_ids: Array.isArray(row.facilityIds) ? row.facilityIds : [],
            invited_by: row.invitedBy,
            status: row.status as TenantInvitationRecord["status"],
            expires_at: toIsoString(row.expiresAt) ?? new Date(0).toISOString(),
            accepted_at: toIsoString(row.acceptedAt),
            created_at: toIsoString(row.createdAt) ?? new Date(0).toISOString(),
            organization_name: null,
          }));
        },
        asTenantCapable(pgDb)
      );
    },

    async getRoleByKey(roleKey: string): Promise<TenantRoleRecord | null> {
      const found = await findSystemOrOrgRole(pgDb, roleKey, null);
      if (!found) return null;
      return { id: found.key, name: found.name };
    },

    async getOrganizationSummary(
      organizationId: string
    ): Promise<TenantOrganizationSummary | null> {
      if (!isValidUuid(organizationId)) return null;
      return withTenantContext(
        organizationId,
        async (tx) => {
          const exec = asPgTx(tx);
          const rows = await exec
            .select({
              id: organizations.id,
              name: organizations.name,
              slug: organizations.slug,
              planTier: organizations.planTier,
              subscriptionStatus: organizations.subscriptionStatus,
              organizationType: organizations.organizationType,
              timezone: organizations.timezone,
            })
            .from(organizations)
            .where(eq(organizations.id, organizationId))
            .limit(1);
          const row = rows[0];
          if (!row) return null;
          return {
            id: row.id,
            name: row.name,
            slug: row.slug,
            plan_tier: row.planTier || "free_full_access",
            subscription_status: row.subscriptionStatus || "active",
            organization_type: row.organizationType ?? null,
            timezone: row.timezone || "UTC",
          };
        },
        asTenantCapable(pgDb)
      );
    },

    async isEmailMemberOfOrg(
      organizationId: string,
      normalizedEmail: string
    ): Promise<boolean> {
      if (!isValidUuid(organizationId)) return false;
      return withTenantContext(
        organizationId,
        async (tx) => {
          const exec = asPgTx(tx);
          const rows = await exec
            .select({ id: organizationMemberships.id })
            .from(organizationMemberships)
            .innerJoin(users, eq(organizationMemberships.userId, users.id))
            .where(
              and(
                eq(organizationMemberships.organizationId, organizationId),
                sql`LOWER(${users.email}) = ${normalizedEmail}`
              )
            )
            .limit(1);
          return rows.length > 0;
        },
        asTenantCapable(pgDb)
      );
    },

    async createInvitation(params: CreateInvitationParams): Promise<void> {
      await withTenantContext(
        params.organizationId,
        async (tx) => {
          const exec = asPgTx(tx);
          await exec
            .update(organizationInvitations)
            .set({ status: "revoked" })
            .where(
              and(
                eq(organizationInvitations.organizationId, params.organizationId),
                sql`LOWER(${organizationInvitations.email}) = ${params.email}`,
                eq(organizationInvitations.status, "pending")
              )
            );

          await exec.insert(organizationInvitations).values({
            id: params.id,
            organizationId: params.organizationId,
            email: params.email,
            role: params.role,
            facilityIds: params.facilityIds,
            tokenHash: params.tokenHash,
            invitedBy: isValidUuid(params.invitedBy) ? params.invitedBy : null,
            status: "pending",
            expiresAt: new Date(params.expiresAt),
            createdAt: new Date(params.createdAt),
          });
        },
        asTenantCapable(pgDb)
      );
    },

    async revokeInvitation(organizationId: string, inviteId: string) {
      if (!isValidUuid(organizationId) || !isValidUuid(inviteId)) {
        return { status: "not_found" as const };
      }

      return withTenantContext(
        organizationId,
        async (tx) => {
          const exec = asPgTx(tx);
          const rows = await exec
            .select({
              id: organizationInvitations.id,
              email: organizationInvitations.email,
              role: organizationInvitations.role,
              status: organizationInvitations.status,
            })
            .from(organizationInvitations)
            .where(
              and(
                eq(organizationInvitations.id, inviteId),
                eq(organizationInvitations.organizationId, organizationId)
              )
            )
            .limit(1);

          const existing = rows[0];
          if (!existing) {
            return { status: "not_found" as const };
          }
          if (existing.status !== "pending") {
            return { status: "not_revocable" as const, currentStatus: existing.status };
          }

          await exec
            .update(organizationInvitations)
            .set({ status: "revoked" })
            .where(
              and(
                eq(organizationInvitations.id, inviteId),
                eq(organizationInvitations.organizationId, organizationId)
              )
            );

          return {
            status: "revoked" as const,
            invitation: {
              id: existing.id,
              email: existing.email,
              role: existing.role,
            },
          };
        },
        asTenantCapable(pgDb)
      );
    },

    async getOrgEntitlementRows(organizationId: string) {
      if (!isValidUuid(organizationId)) return [];
      return withTenantContext(
        organizationId,
        async (tx) => {
          const exec = asPgTx(tx);
          return exec
            .select({
              moduleKey: moduleEntitlements.moduleKey,
              enabled: moduleEntitlements.enabled,
            })
            .from(moduleEntitlements)
            .where(eq(moduleEntitlements.organizationId, organizationId));
        },
        asTenantCapable(pgDb)
      );
    },

    async upsertOrgEntitlements(organizationId, actorUserId, updates, now) {
      const nowDate = new Date(now);
      const grantedBy = isValidUuid(actorUserId) ? actorUserId : null;

      await withTenantContext(
        organizationId,
        async (tx) => {
          const exec = asPgTx(tx);
          for (const update of updates) {
            const mod = MODULE_CATALOG_BY_KEY[update.moduleKey];
            await exec
              .insert(moduleEntitlements)
              .values({
                id: crypto.randomUUID(),
                organizationId,
                moduleKey: mod.entitlementKey,
                enabled: update.enabled,
                configJson: {},
                grantedBy,
                createdAt: nowDate,
                updatedAt: nowDate,
              })
              .onConflictDoUpdate({
                target: [moduleEntitlements.organizationId, moduleEntitlements.moduleKey],
                set: {
                  enabled: update.enabled,
                  grantedBy,
                  updatedAt: nowDate,
                },
              });

            if (mod.key !== mod.entitlementKey) {
              const existingAlias = await exec
                .select({ id: moduleEntitlements.id })
                .from(moduleEntitlements)
                .where(
                  and(
                    eq(moduleEntitlements.organizationId, organizationId),
                    eq(moduleEntitlements.moduleKey, mod.key)
                  )
                )
                .limit(1);
              if (existingAlias[0]) {
                await exec
                  .update(moduleEntitlements)
                  .set({
                    enabled: update.enabled,
                    grantedBy,
                    updatedAt: nowDate,
                  })
                  .where(eq(moduleEntitlements.id, existingAlias[0].id));
              }
            }
          }
        },
        asTenantCapable(pgDb)
      );
    },

    async getUserModuleOverrides(
      organizationId: string,
      userId: string
    ): Promise<UserModuleOverrideItem[]> {
      if (!isValidUuid(organizationId) || !isValidUuid(userId)) return [];
      const rows = await withTenantContext(
        organizationId,
        async (tx) => {
          const exec = asPgTx(tx);
          return exec
            .select({
              widgetKey: dashboardWidgetGrants.widgetKey,
              effect: dashboardWidgetGrants.effect,
              grantedBy: dashboardWidgetGrants.grantedBy,
              updatedAt: dashboardWidgetGrants.updatedAt,
            })
            .from(dashboardWidgetGrants)
            .where(
              and(
                eq(dashboardWidgetGrants.organizationId, organizationId),
                eq(dashboardWidgetGrants.userId, userId)
              )
            )
            .orderBy(asc(dashboardWidgetGrants.widgetKey));
        },
        asTenantCapable(pgDb)
      );

      const result: UserModuleOverrideItem[] = [];
      for (const row of rows) {
        const normalizedEffect = normalizeOverrideEffect(row.effect);
        if (isDashboardModuleKey(row.widgetKey) && normalizedEffect) {
          result.push({
            moduleKey: row.widgetKey,
            effect: normalizedEffect,
            grantedBy: row.grantedBy,
            updatedAt: toIsoString(row.updatedAt),
          });
        }
      }
      return result;
    },

    async updateUserModuleOverrides(organizationId, actorUserId, targetUserId, overrides, now) {
      const nowDate = new Date(now);
      const grantedBy = isValidUuid(actorUserId) ? actorUserId : null;

      await withTenantContext(
        organizationId,
        async (tx) => {
          const exec = asPgTx(tx);
          for (const item of overrides) {
            if (item.effect === "inherit") {
              await exec
                .delete(dashboardWidgetGrants)
                .where(
                  and(
                    eq(dashboardWidgetGrants.organizationId, organizationId),
                    eq(dashboardWidgetGrants.userId, targetUserId),
                    eq(dashboardWidgetGrants.widgetKey, item.moduleKey)
                  )
                );
            } else {
              await exec
                .insert(dashboardWidgetGrants)
                .values({
                  id: crypto.randomUUID(),
                  organizationId,
                  userId: targetUserId,
                  widgetKey: item.moduleKey,
                  effect: item.effect,
                  grantedBy,
                  createdAt: nowDate,
                  updatedAt: nowDate,
                })
                .onConflictDoUpdate({
                  target: [
                    dashboardWidgetGrants.organizationId,
                    dashboardWidgetGrants.userId,
                    dashboardWidgetGrants.widgetKey,
                  ],
                  set: {
                    effect: item.effect,
                    grantedBy,
                    updatedAt: nowDate,
                  },
                });
            }
          }
        },
        asTenantCapable(pgDb)
      );
    },

    async listCustomTemplates(organizationId: string): Promise<DashboardTemplateSummary[]> {
      if (!isValidUuid(organizationId)) return [];
      const rows = await withTenantContext(
        organizationId,
        async (tx) => {
          const exec = asPgTx(tx);
          return exec
            .select({
              id: dashboardTemplates.id,
              organizationId: dashboardTemplates.organizationId,
              name: dashboardTemplates.name,
              description: dashboardTemplates.description,
              roleKey: dashboardTemplates.roleKey,
              joinedRoleKey: roleDefinitions.key,
              facilityId: dashboardTemplates.facilityId,
              layoutJson: dashboardTemplates.layoutJson,
              isDefault: dashboardTemplates.isDefault,
              createdAt: dashboardTemplates.createdAt,
              updatedAt: dashboardTemplates.updatedAt,
            })
            .from(dashboardTemplates)
            .leftJoin(roleDefinitions, eq(dashboardTemplates.roleId, roleDefinitions.id))
            .where(eq(dashboardTemplates.organizationId, organizationId))
            .orderBy(
              desc(dashboardTemplates.isDefault),
              desc(dashboardTemplates.updatedAt),
              asc(dashboardTemplates.name)
            );
        },
        asTenantCapable(pgDb)
      );

      return rows.map(mapPgTemplateRow);
    },

    async getCustomTemplateById(organizationId: string, templateId: string) {
      if (!isValidUuid(organizationId) || !isValidUuid(templateId)) {
        return { status: "not_found" as const };
      }

      const row = await withTenantContext(
        organizationId,
        async (tx) => {
          const exec = asPgTx(tx);
          const rows = await exec
            .select({
              id: dashboardTemplates.id,
              organizationId: dashboardTemplates.organizationId,
              name: dashboardTemplates.name,
              description: dashboardTemplates.description,
              roleKey: dashboardTemplates.roleKey,
              joinedRoleKey: roleDefinitions.key,
              facilityId: dashboardTemplates.facilityId,
              layoutJson: dashboardTemplates.layoutJson,
              isDefault: dashboardTemplates.isDefault,
              createdAt: dashboardTemplates.createdAt,
              updatedAt: dashboardTemplates.updatedAt,
            })
            .from(dashboardTemplates)
            .leftJoin(roleDefinitions, eq(dashboardTemplates.roleId, roleDefinitions.id))
            .where(
              and(
                eq(dashboardTemplates.id, templateId),
                eq(dashboardTemplates.organizationId, organizationId)
              )
            )
            .limit(1);
          return rows[0] ?? null;
        },
        asTenantCapable(pgDb)
      );

      if (!row) {
        return { status: "not_found" as const };
      }
      return { status: "found" as const, template: mapPgTemplateRow(row) };
    },

    async createCustomTemplate(
      params: CreateCustomTemplateParams
    ): Promise<DashboardTemplateSummary> {
      const nowDate = new Date(params.now);
      const createdRow = await withTenantContext(
        params.organizationId,
        async (tx) => {
          const exec = asPgTx(tx);
          const resolvedRole = params.roleId
            ? await findSystemOrOrgRole(exec, params.roleId, params.organizationId)
            : null;

          if (params.isDefault) {
            if (params.roleId) {
              await exec
                .update(dashboardTemplates)
                .set({ isDefault: false, updatedAt: nowDate })
                .where(
                  and(
                    eq(dashboardTemplates.organizationId, params.organizationId),
                    eq(dashboardTemplates.roleKey, params.roleId)
                  )
                );
            } else {
              await exec
                .update(dashboardTemplates)
                .set({ isDefault: false, updatedAt: nowDate })
                .where(
                  and(
                    eq(dashboardTemplates.organizationId, params.organizationId),
                    isNull(dashboardTemplates.roleKey)
                  )
                );
            }
          }

          const inserted = await exec
            .insert(dashboardTemplates)
            .values({
              id: params.id,
              organizationId: params.organizationId,
              facilityId:
                params.facilityId && isValidUuid(params.facilityId) ? params.facilityId : null,
              roleId: resolvedRole?.id ?? null,
              roleKey: params.roleId,
              name: params.name,
              description: params.description,
              layoutJson: params.layout,
              isDefault: params.isDefault,
              createdBy: isValidUuid(params.createdBy) ? params.createdBy : null,
              createdAt: nowDate,
              updatedAt: nowDate,
            })
            .returning({
              id: dashboardTemplates.id,
              organizationId: dashboardTemplates.organizationId,
              name: dashboardTemplates.name,
              description: dashboardTemplates.description,
              roleKey: dashboardTemplates.roleKey,
              facilityId: dashboardTemplates.facilityId,
              layoutJson: dashboardTemplates.layoutJson,
              isDefault: dashboardTemplates.isDefault,
              createdAt: dashboardTemplates.createdAt,
              updatedAt: dashboardTemplates.updatedAt,
            });
          return inserted[0];
        },
        asTenantCapable(pgDb)
      );

      return mapPgTemplateRow(createdRow);
    },

    async updateCustomTemplate(
      params: UpdateCustomTemplateParams
    ): Promise<DashboardTemplateSummary> {
      const nowDate = new Date(params.now);
      const updatedRow = await withTenantContext(
        params.organizationId,
        async (tx) => {
          const exec = asPgTx(tx);
          const resolvedRole = params.roleId
            ? await findSystemOrOrgRole(exec, params.roleId, params.organizationId)
            : null;

          if (params.isDefault) {
            if (params.roleId) {
              await exec
                .update(dashboardTemplates)
                .set({ isDefault: false, updatedAt: nowDate })
                .where(
                  and(
                    eq(dashboardTemplates.organizationId, params.organizationId),
                    eq(dashboardTemplates.roleKey, params.roleId),
                    ne(dashboardTemplates.id, params.templateId)
                  )
                );
            } else {
              await exec
                .update(dashboardTemplates)
                .set({ isDefault: false, updatedAt: nowDate })
                .where(
                  and(
                    eq(dashboardTemplates.organizationId, params.organizationId),
                    isNull(dashboardTemplates.roleKey),
                    ne(dashboardTemplates.id, params.templateId)
                  )
                );
            }
          }

          const updated = await exec
            .update(dashboardTemplates)
            .set({
              name: params.name,
              description: params.description,
              roleId: resolvedRole?.id ?? null,
              roleKey: params.roleId,
              facilityId:
                params.facilityId && isValidUuid(params.facilityId) ? params.facilityId : null,
              layoutJson: params.layout,
              isDefault: params.isDefault,
              updatedAt: nowDate,
            })
            .where(
              and(
                eq(dashboardTemplates.id, params.templateId),
                eq(dashboardTemplates.organizationId, params.organizationId)
              )
            )
            .returning({
              id: dashboardTemplates.id,
              organizationId: dashboardTemplates.organizationId,
              name: dashboardTemplates.name,
              description: dashboardTemplates.description,
              roleKey: dashboardTemplates.roleKey,
              facilityId: dashboardTemplates.facilityId,
              layoutJson: dashboardTemplates.layoutJson,
              isDefault: dashboardTemplates.isDefault,
              createdAt: dashboardTemplates.createdAt,
              updatedAt: dashboardTemplates.updatedAt,
            });
          return updated[0];
        },
        asTenantCapable(pgDb)
      );

      return mapPgTemplateRow(updatedRow);
    },

    async getUserDashboardLayout(
      organizationId: string,
      userId: string
    ): Promise<DashboardLayoutItem[] | null> {
      if (!isValidUuid(organizationId) || !isValidUuid(userId)) return null;
      const row = await withTenantContext(
        organizationId,
        async (tx) => {
          const exec = asPgTx(tx);
          const rows = await exec
            .select({ layoutJson: userDashboardLayouts.layoutJson })
            .from(userDashboardLayouts)
            .where(
              and(
                eq(userDashboardLayouts.organizationId, organizationId),
                eq(userDashboardLayouts.userId, userId)
              )
            )
            .limit(1);
          return rows[0] ?? null;
        },
        asTenantCapable(pgDb)
      );

      if (!row) return null;
      return parseLayoutItems(row.layoutJson);
    },

    async saveUserDashboardLayout(organizationId, userId, facilityId, layout, now) {
      const nowDate = new Date(now);
      await withTenantContext(
        organizationId,
        async (tx) => {
          const exec = asPgTx(tx);
          await exec
            .insert(userDashboardLayouts)
            .values({
              id: crypto.randomUUID(),
              organizationId,
              userId,
              facilityId: facilityId && isValidUuid(facilityId) ? facilityId : null,
              layoutJson: layout,
              createdAt: nowDate,
              updatedAt: nowDate,
            })
            .onConflictDoUpdate({
              target: [userDashboardLayouts.organizationId, userDashboardLayouts.userId],
              set: {
                facilityId: facilityId && isValidUuid(facilityId) ? facilityId : null,
                layoutJson: layout,
                updatedAt: nowDate,
              },
            });
        },
        asTenantCapable(pgDb)
      );
    },

    async deleteUserDashboardLayout(organizationId: string, userId: string): Promise<void> {
      if (!isValidUuid(organizationId) || !isValidUuid(userId)) return;
      await withTenantContext(
        organizationId,
        async (tx) => {
          const exec = asPgTx(tx);
          await exec
            .delete(userDashboardLayouts)
            .where(
              and(
                eq(userDashboardLayouts.organizationId, organizationId),
                eq(userDashboardLayouts.userId, userId)
              )
            );
        },
        asTenantCapable(pgDb)
      );
    },

    async listOrgMembersWithRoles(organizationId: string): Promise<OrgMemberWithRoles[]> {
      if (!isValidUuid(organizationId)) return [];
      return withTenantContext(
        organizationId,
        async (tx) => {
          const exec = asPgTx(tx);
          const [memberRows, extraRoleRows] = await Promise.all([
            exec
              .select({
                membershipId: organizationMemberships.id,
                userId: users.id,
                clerkUserId: users.clerkUserId,
                email: users.email,
                firstName: users.firstName,
                lastName: users.lastName,
                status: users.status,
                primaryRoleKey: roleDefinitions.key,
                primaryRoleName: roleDefinitions.name,
              })
              .from(organizationMemberships)
              .innerJoin(users, eq(organizationMemberships.userId, users.id))
              .innerJoin(roleDefinitions, eq(organizationMemberships.roleId, roleDefinitions.id))
              .where(eq(organizationMemberships.organizationId, organizationId))
              .orderBy(sql`LOWER(${users.email}) ASC`),
            exec
              .select({
                membershipId: membershipRoles.membershipId,
                roleKey: roleDefinitions.key,
                roleName: roleDefinitions.name,
              })
              .from(membershipRoles)
              .innerJoin(roleDefinitions, eq(membershipRoles.roleId, roleDefinitions.id))
              .where(eq(membershipRoles.organizationId, organizationId)),
          ]);

          const extraByMembership = new Map<
            string,
            Array<{ key: string; name: string }>
          >();
          for (const er of extraRoleRows) {
            const list = extraByMembership.get(er.membershipId) ?? [];
            list.push({ key: er.roleKey, name: er.roleName });
            extraByMembership.set(er.membershipId, list);
          }

          return memberRows.map((m) => {
            const roleSet = new Set<string>([m.primaryRoleKey]);
            const roleNameSet = new Set<string>([m.primaryRoleName]);
            for (const er of extraByMembership.get(m.membershipId) ?? []) {
              roleSet.add(er.key);
              roleNameSet.add(er.name);
            }
            return {
              userId: m.userId,
              clerkUserId: m.clerkUserId,
              email: m.email,
              firstName: m.firstName,
              lastName: m.lastName,
              status: normalizeUserStatus(m.status),
              roles: Array.from(roleSet),
              roleNames: Array.from(roleNameSet),
            };
          });
        },
        asTenantCapable(pgDb)
      );
    },

    async getOrgMemberWithRoles(organizationId: string, targetUserIdOrClerkId: string) {
      if (!isValidUuid(organizationId)) {
        return { status: "not_found" as const };
      }
      const rawUser = await findRawUserByIdOrClerkId(targetUserIdOrClerkId);
      if (!rawUser) {
        return { status: "not_found" as const };
      }

      const memberInOrg = await withTenantContext(
        organizationId,
        async (tx) => {
          const exec = asPgTx(tx);
          const membershipRows = await exec
            .select({
              membershipId: organizationMemberships.id,
              primaryRoleKey: roleDefinitions.key,
              primaryRoleName: roleDefinitions.name,
            })
            .from(organizationMemberships)
            .innerJoin(roleDefinitions, eq(organizationMemberships.roleId, roleDefinitions.id))
            .where(
              and(
                eq(organizationMemberships.organizationId, organizationId),
                eq(organizationMemberships.userId, rawUser.id)
              )
            )
            .limit(1);

          const membership = membershipRows[0];
          if (!membership) return null;

          const extraRows = await exec
            .select({
              roleKey: roleDefinitions.key,
              roleName: roleDefinitions.name,
            })
            .from(membershipRoles)
            .innerJoin(roleDefinitions, eq(membershipRoles.roleId, roleDefinitions.id))
            .where(
              and(
                eq(membershipRoles.organizationId, organizationId),
                eq(membershipRoles.membershipId, membership.membershipId)
              )
            );

          const roleSet = new Set<string>([membership.primaryRoleKey]);
          const roleNameSet = new Set<string>([membership.primaryRoleName]);
          for (const er of extraRows) {
            roleSet.add(er.roleKey);
            roleNameSet.add(er.roleName);
          }

          return {
            userId: rawUser.id,
            clerkUserId: rawUser.clerkUserId,
            email: rawUser.email,
            firstName: rawUser.firstName,
            lastName: rawUser.lastName,
            status: normalizeUserStatus(rawUser.status),
            roles: Array.from(roleSet),
            roleNames: Array.from(roleNameSet),
          } satisfies OrgMemberWithRoles;
        },
        asTenantCapable(pgDb)
      );

      if (!memberInOrg) {
        return { status: "forbidden_tenant" as const };
      }

      return { status: "found" as const, member: memberInOrg };
    },

    async listAdminUsers(organizationId: string): Promise<AdminUserListItem[]> {
      if (!isValidUuid(organizationId)) return [];
      return withTenantContext(
        organizationId,
        async (tx) => {
          const exec = asPgTx(tx);
          const [memberRows, assignmentRows] = await Promise.all([
            exec
              .select({
                membershipId: organizationMemberships.id,
                id: users.id,
                organizationId: organizationMemberships.organizationId,
                email: users.email,
                firstName: users.firstName,
                lastName: users.lastName,
                status: users.status,
                roleKey: roleDefinitions.key,
                roleName: roleDefinitions.name,
              })
              .from(organizationMemberships)
              .innerJoin(users, eq(organizationMemberships.userId, users.id))
              .innerJoin(roleDefinitions, eq(organizationMemberships.roleId, roleDefinitions.id))
              .where(eq(organizationMemberships.organizationId, organizationId))
              .orderBy(sql`LOWER(${users.email}) ASC`),
            exec
              .select({
                membershipId: facilityAssignments.membershipId,
                facilityId: facilities.id,
                facilityName: facilities.name,
                roleKey: roleDefinitions.key,
                roleName: roleDefinitions.name,
              })
              .from(facilityAssignments)
              .innerJoin(facilities, eq(facilityAssignments.facilityId, facilities.id))
              .leftJoin(roleDefinitions, eq(facilityAssignments.roleId, roleDefinitions.id))
              .where(eq(facilityAssignments.organizationId, organizationId)),
          ]);

          const assignmentsByMembership = new Map<
            string,
            Array<{
              facilityId: string;
              facilityName: string;
              roleKey: string | null;
              roleName: string | null;
            }>
          >();
          for (const a of assignmentRows) {
            const list = assignmentsByMembership.get(a.membershipId) ?? [];
            list.push(a);
            assignmentsByMembership.set(a.membershipId, list);
          }

          const items: AdminUserListItem[] = [];
          for (const m of memberRows) {
            const assignments = assignmentsByMembership.get(m.membershipId) ?? [];
            if (assignments.length === 0) {
              items.push({
                id: m.id,
                organization_id: m.organizationId,
                email: m.email,
                firstName: m.firstName,
                lastName: m.lastName,
                status: normalizeUserStatus(m.status),
                role_id: m.roleKey,
                location_id: null,
                role_name: m.roleName,
                location_name: null,
              });
            } else {
              for (const fa of assignments) {
                items.push({
                  id: m.id,
                  organization_id: m.organizationId,
                  email: m.email,
                  firstName: m.firstName,
                  lastName: m.lastName,
                  status: normalizeUserStatus(m.status),
                  role_id: fa.roleKey ?? m.roleKey,
                  location_id: fa.facilityId,
                  role_name: fa.roleName ?? m.roleName,
                  location_name: fa.facilityName,
                });
              }
            }
          }
          return items;
        },
        asTenantCapable(pgDb)
      );
    },

    async updateAdminUser({ organizationId, targetUserIdOrClerkId, roleId, locationId, status }) {
      const rawUser = await findRawUserByIdOrClerkId(targetUserIdOrClerkId);
      if (!rawUser) {
        return {
          ok: false as const,
          status: 404 as const,
          code: "NOT_FOUND",
          error: "User not found",
        };
      }

      const result = await withTenantContext(
        organizationId,
        async (tx) => {
          const exec = asPgTx(tx);
          const membershipRows = await exec
            .select({ id: organizationMemberships.id })
            .from(organizationMemberships)
            .where(
              and(
                eq(organizationMemberships.organizationId, organizationId),
                eq(organizationMemberships.userId, rawUser.id)
              )
            )
            .limit(1);

          const membership = membershipRows[0];
          if (!membership) {
            return {
              ok: false as const,
              status: 403 as const,
              code: "FORBIDDEN_TENANT",
              error: "Access denied: user belongs to a different organization.",
            };
          }

          if (status) {
            await exec
              .update(users)
              .set({ status: normalizeUserStatus(status), updatedAt: new Date() })
              .where(eq(users.id, rawUser.id));
            await exec
              .update(organizationMemberships)
              .set({
                status: isUserDisabled(status) ? "disabled" : "active",
                updatedAt: new Date(),
              })
              .where(eq(organizationMemberships.id, membership.id));
          }

          if (roleId && locationId && isValidUuid(locationId)) {
            const roleDef = await ensureRoleUuid(exec, roleId, organizationId);
            await exec
              .update(organizationMemberships)
              .set({ roleId: roleDef.id, updatedAt: new Date() })
              .where(eq(organizationMemberships.id, membership.id));

            await exec
              .delete(membershipRoles)
              .where(
                and(
                  eq(membershipRoles.organizationId, organizationId),
                  eq(membershipRoles.membershipId, membership.id)
                )
              );
            await exec.insert(membershipRoles).values({
              organizationId,
              membershipId: membership.id,
              roleId: roleDef.id,
            });

            await exec
              .delete(facilityAssignments)
              .where(
                and(
                  eq(facilityAssignments.organizationId, organizationId),
                  eq(facilityAssignments.membershipId, membership.id)
                )
              );
            await exec.insert(facilityAssignments).values({
              id: crypto.randomUUID(),
              organizationId,
              membershipId: membership.id,
              facilityId: locationId,
              roleId: roleDef.id,
              isPrimary: true,
            });
          }

          return { ok: true as const, resolvedUserId: rawUser.id };
        },
        asTenantCapable(pgDb)
      );

      return result;
    },

    async createAdminUser({ id, organizationId, email, firstName, lastName, roleId, locationId }) {
      const normalizedEmail = email.trim().toLowerCase();
      const userId = isValidUuid(id) ? id : crypto.randomUUID();

      await withTenantContext(
        organizationId,
        async (tx) => {
          const exec = asPgTx(tx);
          await exec.insert(users).values({
            id: userId,
            clerkUserId: null,
            email: normalizedEmail,
            firstName,
            lastName,
            status: "Active",
          });

          const effectiveRoleKey = roleId ?? "case_manager";
          const roleDef = await ensureRoleUuid(exec, effectiveRoleKey, organizationId);
          const membershipId = crypto.randomUUID();

          await exec.insert(organizationMemberships).values({
            id: membershipId,
            organizationId,
            userId,
            roleId: roleDef.id,
            status: "active",
          });

          await exec.insert(membershipRoles).values({
            organizationId,
            membershipId,
            roleId: roleDef.id,
          });

          if (locationId && isValidUuid(locationId)) {
            await exec.insert(facilityAssignments).values({
              id: crypto.randomUUID(),
              organizationId,
              membershipId,
              facilityId: locationId,
              roleId: roleDef.id,
              isPrimary: true,
            });
          }
        },
        asTenantCapable(pgDb)
      );

      return { id: userId };
    },

    async createFacility({ id, organizationId, name, address, type }) {
      const facilityId = isValidUuid(id) ? id : crypto.randomUUID();
      await withTenantContext(
        organizationId,
        async (tx) => {
          const exec = asPgTx(tx);
          await exec.insert(facilities).values({
            id: facilityId,
            organizationId,
            name,
            address,
            facilityType: type ?? "facility",
            status: "active",
          });
        },
        asTenantCapable(pgDb)
      );
      return { id: facilityId };
    },

    async repairOrphanedOrgAdmins(
      options: RepairOrgAdminOptions = {}
    ): Promise<RepairOrgAdminResult> {
      const dryRun = options.dryRun ?? false;
      const includeDefaultOrg = options.includeDefaultOrg ?? false;

      // Under strict non-BYPASSRLS roles, querying organizations without app.current_org_id
      // returns 0 rows cleanly rather than leaking cross-tenant data or failing boot.
      const orgRows = await pgDb
        .select({
          id: organizations.id,
          name: organizations.name,
          status: organizations.status,
          planTier: organizations.planTier,
          createdBy: organizations.createdBy,
        })
        .from(organizations)
        .orderBy(asc(organizations.createdAt));

      const candidateOrgs = orgRows.filter((org) => {
        if ((org.status ?? "active").toLowerCase() === "deleted") return false;
        if (
          !includeDefaultOrg &&
          (org.id === DEFAULT_ORG_ID || org.id === DEFAULT_POSTGRES_ORG_ID)
        ) {
          return false;
        }
        return true;
      });

      let skippedAlreadyHasAdmin = 0;
      let skippedNoEligibleOwner = 0;
      const repairedOrgs: RepairedOrgAdminRecord[] = [];

      for (const org of candidateOrgs) {
        await withTenantContext(
          org.id,
          async (tx) => {
            const exec = asPgTx(tx);

            const [memberRows, facRows, acceptedInviteRows, entRows] = await Promise.all([
              exec
                .select({
                  membershipId: organizationMemberships.id,
                  userId: users.id,
                  email: users.email,
                  userStatus: users.status,
                  membershipStatus: organizationMemberships.status,
                  roleKey: roleDefinitions.key,
                })
                .from(organizationMemberships)
                .innerJoin(users, eq(organizationMemberships.userId, users.id))
                .innerJoin(roleDefinitions, eq(organizationMemberships.roleId, roleDefinitions.id))
                .where(eq(organizationMemberships.organizationId, org.id))
                .orderBy(asc(organizationMemberships.createdAt)),
              exec
                .select({ id: facilities.id })
                .from(facilities)
                .where(eq(facilities.organizationId, org.id))
                .orderBy(asc(facilities.createdAt))
                .limit(1),
              exec
                .select({ email: organizationInvitations.email })
                .from(organizationInvitations)
                .where(
                  and(
                    eq(organizationInvitations.organizationId, org.id),
                    eq(organizationInvitations.status, "accepted")
                  )
                ),
              exec
                .select({ moduleKey: moduleEntitlements.moduleKey })
                .from(moduleEntitlements)
                .where(
                  and(
                    eq(moduleEntitlements.organizationId, org.id),
                    eq(moduleEntitlements.enabled, true)
                  )
                ),
            ]);

            const hasValidAdmin = memberRows.some(
              (m) =>
                !isUserDisabled(m.userStatus) &&
                !isUserDisabled(m.membershipStatus) &&
                ORG_ADMIN_ROLE_KEYS.has(m.roleKey)
            );
            if (hasValidAdmin) {
              skippedAlreadyHasAdmin += 1;
              return;
            }

            const firstFacility = facRows[0];
            if (!firstFacility) {
              skippedNoEligibleOwner += 1;
              return;
            }

            const acceptedEmails = new Set(
              acceptedInviteRows.map((i) => i.email.trim().toLowerCase())
            );

            let selected: { id: string; email: string } | null = null;
            let selectionReason: "created_by" | "earliest_non_invited_member" =
              "earliest_non_invited_member";

            if (org.createdBy && isValidUuid(org.createdBy)) {
              const creatorRows = await exec
                .select({ id: users.id, email: users.email, status: users.status })
                .from(users)
                .where(eq(users.id, org.createdBy))
                .limit(1);
              const creator = creatorRows[0];
              if (
                creator &&
                !isUserDisabled(creator.status) &&
                !acceptedEmails.has(creator.email.trim().toLowerCase())
              ) {
                const isCreatorResident = memberRows.some(
                  (m) => m.userId === creator.id && RESIDENT_ROLE_KEYS.has(m.roleKey)
                );
                if (!isCreatorResident) {
                  selected = { id: creator.id, email: creator.email };
                  selectionReason = "created_by";
                }
              }
            }

            if (!selected) {
              const eligibleMember = memberRows.find(
                (m) =>
                  !isUserDisabled(m.userStatus) &&
                  !isUserDisabled(m.membershipStatus) &&
                  !RESIDENT_ROLE_KEYS.has(m.roleKey) &&
                  !acceptedEmails.has(m.email.trim().toLowerCase())
              );
              if (eligibleMember) {
                selected = { id: eligibleMember.userId, email: eligibleMember.email };
                selectionReason = "earliest_non_invited_member";
              }
            }

            if (!selected) {
              skippedNoEligibleOwner += 1;
              return;
            }

            const existingEntSet = new Set(entRows.map((e) => e.moduleKey));
            const missingEntitlements =
              org.planTier === "free_full_access"
                ? CORE_WORKSPACE_MODULE_KEYS.filter((key) => !existingEntSet.has(key))
                : [];

            if (!dryRun) {
              const orgAdminRole = await ensureRoleUuid(exec, "org_admin", org.id);
              const existingMembership = memberRows.find((m) => m.userId === selected!.id);
              const membershipId = existingMembership?.membershipId ?? crypto.randomUUID();

              if (!existingMembership) {
                await exec.insert(organizationMemberships).values({
                  id: membershipId,
                  organizationId: org.id,
                  userId: selected.id,
                  roleId: orgAdminRole.id,
                  status: "active",
                });
              } else {
                await exec
                  .update(organizationMemberships)
                  .set({ roleId: orgAdminRole.id, status: "active", updatedAt: new Date() })
                  .where(eq(organizationMemberships.id, membershipId));
              }

              await exec
                .insert(membershipRoles)
                .values({
                  organizationId: org.id,
                  membershipId,
                  roleId: orgAdminRole.id,
                })
                .onConflictDoNothing();

              await exec
                .insert(facilityAssignments)
                .values({
                  id: crypto.randomUUID(),
                  organizationId: org.id,
                  membershipId,
                  facilityId: firstFacility.id,
                  roleId: orgAdminRole.id,
                  isPrimary: true,
                })
                .onConflictDoNothing();

              for (const moduleKey of missingEntitlements) {
                await exec
                  .insert(moduleEntitlements)
                  .values({
                    id: crypto.randomUUID(),
                    organizationId: org.id,
                    moduleKey,
                    enabled: true,
                    configJson: {},
                    grantedBy: null,
                  })
                  .onConflictDoNothing();
              }

              await exec.insert(auditLogs).values({
                id: crypto.randomUUID(),
                organizationId: org.id,
                facilityId: firstFacility.id,
                actorId: "system",
                resourceType: "organization_membership",
                resourceId: selected.id,
                action: "ORG_ADMIN_REPAIRED",
                metadata: {
                  organizationName: org.name,
                  repairedUserId: selected.id,
                  assignedRole: "org_admin",
                  selectionReason,
                  entitlementsRestored: missingEntitlements.length,
                },
              });
            }

            repairedOrgs.push({
              organizationId: org.id,
              organizationName: org.name,
              userId: selected.id,
              email: selected.email,
              facilityId: firstFacility.id,
              assignedRole: "org_admin",
              selectionReason,
              entitlementsRestored: missingEntitlements.length,
              applied: !dryRun,
            });
          },
          asTenantCapable(pgDb)
        );
      }

      return {
        dryRun,
        scannedOrgs: candidateOrgs.length,
        skippedAlreadyHasAdmin,
        skippedNoEligibleOwner,
        repairedOrgs,
      };
    },
  };
}
