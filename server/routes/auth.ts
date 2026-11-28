import type Database from "better-sqlite3";
import { Router } from "express";
import { getServerConfig } from "../config/env.js";
import { isDatabaseConnectionError } from "../db/postgres.js";
import { DEFAULT_ORG_ID } from "../db/sqlite.js";
import {
  createTenantStore,
  TenantStoreDomainError,
  type TenantHydratedUserProfile,
  type TenantOrganizationSummary,
  type TenantStore,
} from "../db/tenant-store.js";
import {
  deriveCapabilitiesForRoles,
  getAuthContext,
  getVerifiedIdentity,
  ORG_WIDE_ROLES,
  type AuthGuards,
  type UserAccessRecord,
} from "../middleware/auth.js";
import type { RateLimiters } from "../middleware/rate-limit.js";
import { extractRequestAuditContext } from "../middleware/request-context.js";
import { validate } from "../middleware/validate.js";
import type { AuditService } from "../services/audit.js";
import { authSyncBodySchema } from "../validation/schemas.js";

export type OrganizationSummary = TenantOrganizationSummary;
export type HydratedUserProfile = TenantHydratedUserProfile;

interface DbUserRow {
  id: string;
  organization_id: string | null;
  email: string;
  firstName: string | null;
  lastName: string | null;
  status: string;
}

function resolveTenantStore(storeOrDb: TenantStore | Database.Database): TenantStore {
  if (
    typeof storeOrDb === "object" &&
    storeOrDb !== null &&
    "backend" in storeOrDb &&
    typeof (storeOrDb as TenantStore).syncAuthenticatedUser === "function"
  ) {
    return storeOrDb as TenantStore;
  }
  return createTenantStore({ sqliteDb: storeOrDb as Database.Database });
}

export function hydrateUserTenantProfile(
  db: Database.Database,
  user: DbUserRow,
  clerkId: string
): { profile: HydratedUserProfile; access: UserAccessRecord[] } {
  const fallbackOrgId = user.organization_id ?? DEFAULT_ORG_ID;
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
      .get(resolvedOrgId) as OrganizationSummary | undefined) ?? null;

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
      ...user,
      clerk_user_id: clerkId,
      organization_id: resolvedOrgId,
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

export function createAuthRouter(
  storeOrDb: TenantStore | Database.Database,
  auditService: AuditService,
  guards: AuthGuards,
  rateLimiters: RateLimiters
): Router {
  const tenantStore = resolveTenantStore(storeOrDb);
  const router = Router();

  /**
   * Synchronizes the caller's verified Clerk session with tenant/RBAC
   * records (`SEC-01`, `SEC-02`, `INFRA-01`). Never trusts `req.body.email` or `req.body.id`.
   */
  router.post(
    "/api/auth/sync",
    rateLimiters.authRateLimiter,
    guards.requireAuthWithProfile,
    validate({ body: authSyncBodySchema }),
    async (req, res) => {
      try {
        const identity = getVerifiedIdentity(res);
        const clerkId = identity.clerkUserId.trim();
        const normalizedEmail = identity.email ? identity.email.trim().toLowerCase() : "";

        if (!clerkId || !normalizedEmail) {
          return res.status(400).json({
            error: "Verified email address is required from identity provider.",
            code: "MISSING_USER_DATA",
          });
        }

        const bootstrapAdmins = getServerConfig().bootstrapAdminEmails;
        // Bootstrap admin provisioning strictly requires a verified Clerk email (DEC-12, SEC-02)
        const isBootstrapAdmin =
          identity.emailVerified && bootstrapAdmins.includes(normalizedEmail);

        const syncResult = await tenantStore.syncAuthenticatedUser({
          identity,
          isBootstrapAdmin,
        });

        if (syncResult.status === "disabled") {
          return res.status(403).json({
            error: syncResult.error,
            code: "ACCOUNT_DISABLED",
          });
        }

        if (syncResult.status === "not_provisioned") {
          return res.status(403).json({
            error: syncResult.error,
            code: "ACCESS_NOT_PROVISIONED",
            ...(syncResult.needsOnboarding ? { needsOnboarding: true } : {}),
          });
        }

        const { profile, bootstrapped, user } = syncResult;

        const reqAudit = extractRequestAuditContext(req);
        await auditService.record({
          actorId: user.id,
          organizationId: profile.organization_id,
          facilityId: profile.facilities[0]?.id ?? null,
          resourceType: "auth",
          resourceId: user.id,
          action: bootstrapped ? "BOOTSTRAP_ADMIN_PROVISIONED" : "USER_AUTH_SYNCED",
          ipAddress: reqAudit.ipAddress,
          userAgent: reqAudit.userAgent,
          metadata: { roles: profile.roles, emailVerified: identity.emailVerified },
        });

        res.json(profile);
      } catch (error: unknown) {
        if (error instanceof TenantStoreDomainError) {
          return res.status(error.statusCode).json({
            error: error.message,
            code: error.code,
          });
        }
        if (isDatabaseConnectionError(error)) {
          console.error("[Sync] Database unreachable:", error);
          return res.status(503).json({
            error: "Database is temporarily unavailable. Please try again shortly.",
            code: "DATABASE_UNREACHABLE",
          });
        }
        console.error("[Sync] Critical error:", error);
        res.status(500).json({
          error: "Internal server error during synchronization",
          code: "SYNC_ERROR",
          details: error instanceof Error ? error.message : String(error),
        });
      }
    }
  );

  /**
   * Returns the authenticated user's verified tenant, facility, role, and
   * capability context. Rejects attempts to spoof another `clerk_id` (`SEC-02`).
   */
  router.get(
    "/api/auth/user-data",
    rateLimiters.authRateLimiter,
    guards.requireAuth,
    guards.requireTenant,
    (req, res) => {
      try {
        const authContext = getAuthContext(res);
        const requestedClerkId =
          typeof req.query.clerk_id === "string" ? req.query.clerk_id.trim() : "";

        if (
          requestedClerkId &&
          requestedClerkId !== authContext.clerkUserId &&
          requestedClerkId !== authContext.userId
        ) {
          return res.status(403).json({
            error: "Cannot query another user's account context.",
            code: "FORBIDDEN_IDENTITY",
          });
        }

        const primaryAccess = authContext.access[0];

        res.json({
          user_id: authContext.userId,
          clerk_user_id: authContext.clerkUserId,
          email: authContext.email,
          organization_id: authContext.organizationId,
          site_id: authContext.facilityId,
          facility_ids: authContext.facilityIds,
          role_id: primaryAccess?.role_id ?? authContext.roles[0] ?? null,
          role: primaryAccess?.role_name ?? null,
          roles: authContext.roles,
          capabilities: authContext.capabilities,
          access: authContext.access,
        });
      } catch (error) {
        console.error("GET /api/auth/user-data error:", error);
        res.status(500).json({ error: "Failed to fetch user data", code: "USER_DATA_ERROR" });
      }
    }
  );

  return router;
}
