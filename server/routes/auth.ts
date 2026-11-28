import type Database from "better-sqlite3";
import { Router } from "express";
import { getServerConfig } from "../config/env.js";
import { DEFAULT_ORG_ID } from "../db/sqlite.js";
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

interface DbUserRow {
  id: string;
  organization_id: string | null;
  email: string;
  firstName: string | null;
  lastName: string | null;
  status: string;
}

export interface OrganizationSummary {
  id: string;
  name: string;
  slug: string;
  plan_tier: string;
  subscription_status: string;
  organization_type: string | null;
  timezone: string;
}

export interface HydratedUserProfile extends DbUserRow {
  clerk_user_id: string;
  organization_id: string;
  needsOnboarding: false;
  roles: string[];
  capabilities: string[];
  facilities: Array<{ id: string; name: string; type?: string | null; address?: string | null }>;
  access: UserAccessRecord[];
  organization: OrganizationSummary | null;
  entitlements: string[];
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
  db: Database.Database,
  auditService: AuditService,
  guards: AuthGuards,
  rateLimiters: RateLimiters
): Router {
  const router = Router();

  /**
   * Synchronizes the caller's verified Clerk session with local tenant/RBAC
   * records (`SEC-01`, `SEC-02`). Never trusts `req.body.email` or `req.body.id`.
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

        const firstName = identity.firstName ?? null;
        const lastName = identity.lastName ?? null;

        const bootstrapAdmins = getServerConfig().bootstrapAdminEmails;
        // Bootstrap admin provisioning strictly requires a verified Clerk email (DEC-12, SEC-02)
        const isBootstrapAdmin =
          identity.emailVerified && bootstrapAdmins.includes(normalizedEmail);

        let user = db
          .prepare(
            "SELECT id, organization_id, email, firstName, lastName, status FROM Users WHERE id = ?"
          )
          .get(clerkId) as DbUserRow | undefined;

        if (!user && identity.emailVerified) {
          user = db
            .prepare(
              "SELECT id, organization_id, email, firstName, lastName, status FROM Users WHERE LOWER(email) = ?"
            )
            .get(normalizedEmail) as DbUserRow | undefined;
        }

        let bootstrapped = false;

        if (!user) {
          if (isBootstrapAdmin) {
            const defaultLoc = db
              .prepare("SELECT id, organization_id FROM Locations WHERE organization_id = ? LIMIT 1")
              .get(DEFAULT_ORG_ID) as { id: string; organization_id: string } | undefined;
            const targetOrgId = defaultLoc?.organization_id ?? DEFAULT_ORG_ID;
            const targetLocId = defaultLoc?.id ?? "loc1";

            db.transaction(() => {
              db.prepare(
                "INSERT OR IGNORE INTO Organizations (id, name, slug, status) VALUES (?, ?, ?, ?)"
              ).run(targetOrgId, "Default Organization", "default", "active");
              db.prepare(
                "INSERT INTO Users (id, organization_id, email, firstName, lastName, status) VALUES (?, ?, ?, ?, ?, ?)"
              ).run(clerkId, targetOrgId, normalizedEmail, firstName, lastName, "Active");
              db.prepare(
                "INSERT OR IGNORE INTO User_Access (user_id, role_id, location_id, organization_id) VALUES (?, ?, ?, ?)"
              ).run(clerkId, "admin", targetLocId, targetOrgId);
            })();

            user = {
              id: clerkId,
              organization_id: targetOrgId,
              email: normalizedEmail,
              firstName,
              lastName,
              status: "Active",
            };
            bootstrapped = true;
          } else {
            return res.status(403).json({
              error:
                "Your account is not authorized for this workspace yet. Please contact an administrator to request access, or sign out to try a different account.",
              code: "ACCESS_NOT_PROVISIONED",
              needsOnboarding: true,
            });
          }
        } else {
          if (user.status === "Disabled") {
            return res.status(403).json({
              error: "This account has been disabled. Please contact your administrator.",
              code: "ACCOUNT_DISABLED",
            });
          }

          // Re-link pre-provisioned / placeholder user records to verified Clerk ID on first login
          if (user.id !== clerkId) {
            const isAlreadyLinkedToOtherClerkUser =
              user.id.startsWith("user_") && !user.id.includes("placeholder");
            if (isAlreadyLinkedToOtherClerkUser || !identity.emailVerified) {
              return res.status(403).json({
                error:
                  "This email is already linked to another identity. Please contact an administrator.",
                code: "ACCESS_NOT_PROVISIONED",
              });
            }

            const orgId = user.organization_id ?? DEFAULT_ORG_ID;
            const migrateUserId = db.transaction(() => {
              const existingAccess = db
                .prepare(
                  "SELECT role_id, location_id, organization_id FROM User_Access WHERE user_id = ?"
                )
                .all(user!.id) as Array<{
                role_id: string;
                location_id: string;
                organization_id: string | null;
              }>;

              db.prepare("DELETE FROM User_Access WHERE user_id = ?").run(user!.id);
              db.prepare("DELETE FROM Users WHERE id = ?").run(user!.id);
              db.prepare(
                "INSERT INTO Users (id, organization_id, email, firstName, lastName, status) VALUES (?, ?, ?, ?, ?, ?)"
              ).run(
                clerkId,
                orgId,
                normalizedEmail,
                firstName ?? user!.firstName,
                lastName ?? user!.lastName,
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
            });
            migrateUserId();

            user = {
              ...user,
              id: clerkId,
              organization_id: orgId,
              email: normalizedEmail,
              firstName: firstName ?? user.firstName,
              lastName: lastName ?? user.lastName,
              status: "Active",
            };
          }

          if (isBootstrapAdmin) {
            const hasAdmin = db
              .prepare(
                "SELECT COUNT(*) as count FROM User_Access WHERE user_id = ? AND role_id IN ('admin', 'org_admin', 'super_admin')"
              )
              .get(user.id) as { count: number };
            if (hasAdmin.count === 0) {
              const orgId = user.organization_id ?? DEFAULT_ORG_ID;
              const defaultLoc = db
                .prepare("SELECT id FROM Locations WHERE organization_id = ? LIMIT 1")
                .get(orgId) as { id: string } | undefined;
              db.prepare(
                "INSERT OR IGNORE INTO User_Access (user_id, role_id, location_id, organization_id) VALUES (?, ?, ?, ?)"
              ).run(user.id, "admin", defaultLoc?.id ?? "loc1", orgId);
            }
          }
        }

        const { profile, access } = hydrateUserTenantProfile(db, user, clerkId);

        if (access.length === 0 && !isBootstrapAdmin) {
          return res.status(403).json({
            error:
              "Your account has no active workspace role assignments. Please contact an administrator.",
            code: "ACCESS_NOT_PROVISIONED",
            needsOnboarding: true,
          });
        }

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
