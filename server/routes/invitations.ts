import crypto from "crypto";
import type Database from "better-sqlite3";
import { Router, type Request } from "express";
import { isDatabaseConnectionError } from "../db/postgres.js";
import {
  createTenantStore,
  TenantStoreDomainError,
  type TenantStore,
} from "../db/tenant-store.js";
import {
  getAuthContext,
  getVerifiedIdentity,
  type AuthGuards,
} from "../middleware/auth.js";
import type { RateLimiters } from "../middleware/rate-limit.js";
import { extractRequestAuditContext } from "../middleware/request-context.js";
import { validate } from "../middleware/validate.js";
import type { AuditService } from "../services/audit.js";
import { buildInviteUrl, type EmailService } from "../services/email.js";
import {
  acceptInvitationBodySchema,
  createInvitationSchema,
  invitationIdParamSchema,
  inviteTokenParamSchema,
} from "../validation/onboarding.js";

export const INVITATION_TTL_DAYS = 7;

function resolveTenantStore(storeOrDb: TenantStore | Database.Database): TenantStore {
  if (
    typeof storeOrDb === "object" &&
    storeOrDb !== null &&
    "backend" in storeOrDb &&
    typeof (storeOrDb as TenantStore).getInvitationByTokenHash === "function"
  ) {
    return storeOrDb as TenantStore;
  }
  return createTenantStore({ sqliteDb: storeOrDb as Database.Database });
}

export function generateInvitationToken(): { rawToken: string; tokenHash: string } {
  const rawToken = crypto.randomBytes(32).toString("base64url");
  const tokenHash = hashInvitationToken(rawToken);
  return { rawToken, tokenHash };
}

export function hashInvitationToken(rawToken: string): string {
  return crypto.createHash("sha256").update(rawToken).digest("hex");
}

export function maskEmail(email: string): string {
  const trimmed = email.trim().toLowerCase();
  const atIndex = trimmed.indexOf("@");
  if (atIndex <= 0) {
    return "***";
  }

  const local = trimmed.slice(0, atIndex);
  const domain = trimmed.slice(atIndex + 1);
  const maskedLocal =
    local.length <= 2
      ? `${local[0]}***`
      : `${local[0]}***${local[local.length - 1]}`;

  const dotIndex = domain.lastIndexOf(".");
  if (dotIndex <= 0) {
    return `${maskedLocal}@${domain[0] ?? "*"}***`;
  }
  const domainName = domain.slice(0, dotIndex);
  const tld = domain.slice(dotIndex);
  const maskedDomain =
    domainName.length <= 2
      ? `${domainName[0]}***`
      : `${domainName[0]}***${domainName[domainName.length - 1]}`;

  return `${maskedLocal}@${maskedDomain}${tld}`;
}

export function resolveRequestOrigin(req: Request): string | null {
  const originHeader = req.header("origin")?.trim();
  if (originHeader) return originHeader;

  const forwardedHost = req.header("x-forwarded-host")?.split(",")[0]?.trim();
  const host = forwardedHost || req.header("host")?.trim();
  if (!host) return null;

  const forwardedProto = req.header("x-forwarded-proto")?.split(",")[0]?.trim();
  const protocol = forwardedProto || req.protocol || "https";
  return `${protocol}://${host}`;
}

function isExpiredTimestamp(expiresAt: string): boolean {
  const ts = Date.parse(expiresAt);
  return Number.isNaN(ts) || ts <= Date.now();
}

export function createInvitationsRouter(
  storeOrDb: TenantStore | Database.Database,
  auditService: AuditService,
  guards: AuthGuards,
  rateLimiters: RateLimiters,
  defaultEmailService: EmailService
): Router {
  const tenantStore = resolveTenantStore(storeOrDb);
  const router = Router();
  const getEmailService = (req: Request): EmailService =>
    (req.app.locals.emailService as EmailService | undefined) ?? defaultEmailService;

  /**
   * Public rate-limited preview for `/invite/:token`.
   * Returns only minimal non-sensitive metadata (never org IDs, raw emails, or token hashes).
   */
  router.get(
    "/api/invitations/preview/:token",
    rateLimiters.authRateLimiter,
    validate({ params: inviteTokenParamSchema }),
    async (req, res) => {
      try {
        const token = String(req.params.token).trim();
        const tokenHash = hashInvitationToken(token);

        const row = await tenantStore.getInvitationByTokenHash(tokenHash);

        if (!row) {
          return res.status(404).json({
            error: "This invitation link is invalid or could not be found.",
            code: "INVITE_NOT_FOUND",
          });
        }

        let effectiveStatus = row.status;
        if (effectiveStatus === "pending" && isExpiredTimestamp(row.expires_at)) {
          await tenantStore.expireInvitationIfPending(row.id, row.organization_id);
          effectiveStatus = "expired";
        }

        res.json({
          organizationName: row.organization_name ?? "Action-OS Workspace",
          role: row.role,
          roleName: row.role_name ?? row.role,
          maskedEmail: maskEmail(row.email),
          expiresAt: row.expires_at,
          status: effectiveStatus,
        });
      } catch (error) {
        if (isDatabaseConnectionError(error)) {
          return res.status(503).json({
            error: "Database is temporarily unavailable. Please try again shortly.",
            code: "DATABASE_UNREACHABLE",
          });
        }
        console.error("GET /api/invitations/preview/:token error:", error);
        res.status(500).json({
          error: "Failed to load invitation details.",
          code: "INVITE_PREVIEW_ERROR",
        });
      }
    }
  );

  /**
   * Accepts a pending invitation for the currently authenticated Clerk user.
   * Strictly enforces verified Clerk email === invited email (case-insensitive).
   */
  router.post(
    "/api/invitations/accept",
    rateLimiters.authRateLimiter,
    guards.requireAuthWithProfile,
    validate({ body: acceptInvitationBodySchema }),
    async (req, res) => {
      try {
        const identity = getVerifiedIdentity(res);
        const clerkId = identity.clerkUserId.trim();
        const normalizedEmail = identity.email ? identity.email.trim().toLowerCase() : "";

        if (!clerkId || !normalizedEmail) {
          return res.status(400).json({
            error: "A verified email address is required to accept an invitation.",
            code: "MISSING_USER_DATA",
          });
        }

        if (!identity.emailVerified) {
          return res.status(403).json({
            error:
              "Please verify your email address with your sign-in provider before accepting this invitation.",
            code: "EMAIL_NOT_VERIFIED",
          });
        }

        const token = String(req.body.token).trim();
        const tokenHash = hashInvitationToken(token);

        const invite = await tenantStore.getInvitationByTokenHash(tokenHash);

        if (!invite) {
          return res.status(404).json({
            error: "This invitation link is invalid or no longer exists.",
            code: "INVITE_NOT_FOUND",
          });
        }

        if (invite.status === "revoked") {
          return res.status(410).json({
            error: "This invitation was revoked by an administrator.",
            code: "INVITE_REVOKED",
          });
        }

        if (invite.status === "accepted") {
          return res.status(409).json({
            error: "This invitation has already been accepted.",
            code: "INVITE_ALREADY_ACCEPTED",
          });
        }

        if (invite.status === "expired" || isExpiredTimestamp(invite.expires_at)) {
          if (invite.status === "pending") {
            await tenantStore.expireInvitationIfPending(invite.id, invite.organization_id);
          }
          return res.status(410).json({
            error: "This invitation has expired. Please ask an administrator for a new invite.",
            code: "INVITE_EXPIRED",
          });
        }

        const expectedEmail = invite.email.trim().toLowerCase();
        if (normalizedEmail !== expectedEmail) {
          return res.status(403).json({
            error:
              "You are signed in with a different email address than the one this invitation was sent to. Please sign out and sign in with the invited email address.",
            code: "INVITE_EMAIL_MISMATCH",
            expectedMaskedEmail: maskEmail(expectedEmail),
            currentEmail: normalizedEmail,
          });
        }

        const existingById = await tenantStore.findUserByIdentity(clerkId, null);
        if (
          existingById &&
          existingById.organizationId &&
          existingById.organizationId !== invite.organization_id
        ) {
          const otherOrgAccess = await tenantStore.listUserAccess(
            existingById.id,
            existingById.organizationId
          );
          if (otherOrgAccess.length > 0) {
            return res.status(409).json({
              error:
                "This account already belongs to another organization. Sign out and use a separate account to accept this invitation.",
              code: "ALREADY_HAS_ORGANIZATION",
            });
          }
        }

        const orgLocations = await tenantStore.listOrgFacilities(invite.organization_id);
        const validOrgLocationSet = new Set(orgLocations.map((loc) => loc.id));

        const requestedFacilityIds = invite.facility_ids.filter((id) =>
          validOrgLocationSet.has(id)
        );
        const targetFacilityIds =
          requestedFacilityIds.length > 0
            ? requestedFacilityIds
            : orgLocations[0]
              ? [orgLocations[0].id]
              : [];

        if (targetFacilityIds.length === 0) {
          return res.status(409).json({
            error: "The inviting organization has no active facilities configured yet.",
            code: "ORG_NO_FACILITIES",
          });
        }

        const { user: acceptedUser } = await tenantStore.acceptInvitation({
          invite,
          identity,
          targetFacilityIds,
        });

        const { profile } = await tenantStore.hydrateUserProfile(
          acceptedUser,
          clerkId,
          invite.organization_id
        );
        const reqAudit = extractRequestAuditContext(req);
        await auditService.record({
          actorId: acceptedUser.id,
          organizationId: invite.organization_id,
          facilityId: targetFacilityIds[0] ?? null,
          resourceType: "organization_invitation",
          resourceId: invite.id,
          action: "INVITATION_ACCEPTED",
          ipAddress: reqAudit.ipAddress,
          userAgent: reqAudit.userAgent,
          metadata: {
            email: normalizedEmail,
            role: invite.role,
            facilityIds: targetFacilityIds,
          },
        });

        res.json({
          ...profile,
          acceptedInvitationId: invite.id,
        });
      } catch (error: unknown) {
        if (error instanceof TenantStoreDomainError) {
          return res.status(error.statusCode).json({
            error: error.message,
            code: error.code,
          });
        }
        if (isDatabaseConnectionError(error)) {
          return res.status(503).json({
            error: "Database is temporarily unavailable. Please try again shortly.",
            code: "DATABASE_UNREACHABLE",
          });
        }
        const coded = error as { statusCode?: number; code?: string; message?: string };
        if (coded?.statusCode && coded?.code) {
          return res.status(coded.statusCode).json({
            error: coded.message || "Failed to accept invitation.",
            code: coded.code,
          });
        }
        console.error("POST /api/invitations/accept error:", error);
        res.status(500).json({
          error: "Failed to accept invitation.",
          code: "INVITE_ACCEPT_ERROR",
        });
      }
    }
  );

  /**
   * Lists tenant-scoped invitations for organization administrators (`users:write`).
   * Never exposes `token_hash`.
   */
  router.get(
    "/api/invitations",
    guards.requireAuth,
    guards.requireTenant,
    guards.requireCapability("users:write"),
    async (req, res) => {
      try {
        const authContext = getAuthContext(res);
        const nowIso = new Date().toISOString();
        const rows = await tenantStore.listOrgInvitations(authContext.organizationId, nowIso);
        const emailService = getEmailService(req);

        res.json({
          invitations: rows.map((row) => ({
            id: row.id,
            organization_id: row.organization_id,
            email: row.email,
            role: row.role,
            role_name: row.role_name ?? row.role,
            facility_ids: row.facility_ids,
            invited_by: row.invited_by,
            status: row.status,
            expires_at: row.expires_at,
            accepted_at: row.accepted_at,
            created_at: row.created_at,
          })),
          emailProvider: emailService.getProviderStatus(),
        });
      } catch (error) {
        if (isDatabaseConnectionError(error)) {
          return res.status(503).json({
            error: "Database is temporarily unavailable. Please try again shortly.",
            code: "DATABASE_UNREACHABLE",
          });
        }
        console.error("GET /api/invitations error:", error);
        res.status(500).json({
          error: "Failed to list invitations.",
          code: "INVITE_LIST_ERROR",
        });
      }
    }
  );

  /**
   * Creates a new secure invitation token (stored ONLY as SHA-256 hash),
   * sends email via the configured provider (or returns an honest fallback notice),
   * and returns the shareable invite URL.
   */
  router.post(
    "/api/invitations",
    rateLimiters.apiRateLimiter,
    guards.requireAuth,
    guards.requireTenant,
    guards.requireCapability("users:write"),
    validate({ body: createInvitationSchema }),
    async (req, res) => {
      try {
        const authContext = getAuthContext(res);
        const normalizedEmail = String(req.body.email).trim().toLowerCase();
        const roleId = String(req.body.role).trim();
        const requestedFacilityIds: string[] = Array.isArray(req.body.facility_ids)
          ? Array.from(
              new Set(req.body.facility_ids.map((id: string) => id.trim()).filter(Boolean))
            )
          : [];

        const roleRow = await tenantStore.getRoleByKey(roleId);
        if (!roleRow) {
          return res.status(400).json({
            error: "Selected role does not exist.",
            code: "INVALID_ROLE",
          });
        }

        const orgRow = await tenantStore.getOrganizationSummary(authContext.organizationId);
        if (!orgRow) {
          return res.status(404).json({
            error: "Organization not found.",
            code: "ORGANIZATION_NOT_FOUND",
          });
        }

        const orgLocations = await tenantStore.listOrgFacilities(authContext.organizationId);
        const validOrgLocationSet = new Set(orgLocations.map((loc) => loc.id));

        for (const facId of requestedFacilityIds) {
          if (!validOrgLocationSet.has(facId)) {
            return res.status(403).json({
              error: "One or more selected facilities do not belong to your organization.",
              code: "FACILITY_OUT_OF_TENANT",
            });
          }
        }

        const effectiveFacilityIds =
          requestedFacilityIds.length > 0
            ? requestedFacilityIds
            : authContext.facilityId && validOrgLocationSet.has(authContext.facilityId)
              ? [authContext.facilityId]
              : orgLocations[0]
                ? [orgLocations[0].id]
                : [];

        const alreadyMember = await tenantStore.isEmailMemberOfOrg(
          authContext.organizationId,
          normalizedEmail
        );
        if (alreadyMember) {
          return res.status(409).json({
            error: "A user with this email address already belongs to your organization.",
            code: "USER_ALREADY_IN_ORGANIZATION",
          });
        }

        const inviteId = crypto.randomUUID();
        const { rawToken, tokenHash } = generateInvitationToken();
        const expiresAt = new Date(
          Date.now() + INVITATION_TTL_DAYS * 24 * 60 * 60 * 1000
        ).toISOString();
        const createdAt = new Date().toISOString();

        await tenantStore.createInvitation({
          id: inviteId,
          organizationId: authContext.organizationId,
          email: normalizedEmail,
          role: roleId,
          facilityIds: effectiveFacilityIds,
          tokenHash,
          invitedBy: authContext.userId,
          expiresAt,
          createdAt,
        });

        const inviterRow = await tenantStore.getUserById(authContext.userId);
        const inviterName = inviterRow
          ? [inviterRow.firstName, inviterRow.lastName].filter(Boolean).join(" ").trim() ||
            inviterRow.email
          : authContext.email;

        const inviteUrl = buildInviteUrl(rawToken, resolveRequestOrigin(req));
        const emailService = getEmailService(req);
        const delivery = await emailService.sendInvitationEmail({
          to: normalizedEmail,
          organizationName: orgRow.name,
          roleName: roleRow.name,
          inviterName,
          inviteUrl,
          expiresAt,
        });

        const reqAudit = extractRequestAuditContext(req);
        await auditService.record({
          actorId: authContext.userId,
          organizationId: authContext.organizationId,
          facilityId: effectiveFacilityIds[0] ?? authContext.facilityId,
          resourceType: "organization_invitation",
          resourceId: inviteId,
          action: "INVITATION_CREATED",
          ipAddress: reqAudit.ipAddress,
          userAgent: reqAudit.userAgent,
          metadata: {
            email: normalizedEmail,
            role: roleId,
            facilityIds: effectiveFacilityIds,
            emailSent: delivery.emailSent,
            provider: delivery.provider,
          },
        });

        res.status(201).json({
          invitation: {
            id: inviteId,
            organization_id: authContext.organizationId,
            email: normalizedEmail,
            role: roleId,
            role_name: roleRow.name,
            facility_ids: effectiveFacilityIds,
            invited_by: authContext.userId,
            status: "pending",
            expires_at: expiresAt,
            accepted_at: null,
            created_at: createdAt,
          },
          emailSent: delivery.emailSent,
          provider: delivery.provider,
          notice: delivery.notice ?? null,
          error: delivery.error ?? null,
          inviteUrl,
        });
      } catch (error) {
        if (error instanceof TenantStoreDomainError) {
          return res.status(error.statusCode).json({
            error: error.message,
            code: error.code,
          });
        }
        if (isDatabaseConnectionError(error)) {
          return res.status(503).json({
            error: "Database is temporarily unavailable. Please try again shortly.",
            code: "DATABASE_UNREACHABLE",
          });
        }
        console.error("POST /api/invitations error:", error);
        res.status(500).json({
          error: "Failed to create invitation.",
          code: "INVITE_CREATE_ERROR",
        });
      }
    }
  );

  /**
   * Revokes a pending tenant-scoped invitation (`users:write`).
   */
  router.delete(
    "/api/invitations/:id",
    rateLimiters.apiRateLimiter,
    guards.requireAuth,
    guards.requireTenant,
    guards.requireCapability("users:write"),
    validate({ params: invitationIdParamSchema }),
    async (req, res) => {
      try {
        const authContext = getAuthContext(res);
        const inviteId = String(req.params.id).trim();

        const result = await tenantStore.revokeInvitation(authContext.organizationId, inviteId);

        if (result.status === "not_found") {
          return res.status(404).json({
            error: "Invitation not found.",
            code: "INVITATION_NOT_FOUND",
          });
        }

        if (result.status === "not_revocable") {
          return res.status(409).json({
            error: `Cannot revoke an invitation that is already ${result.currentStatus}.`,
            code: "INVITATION_NOT_REVOCABLE",
          });
        }

        const reqAudit = extractRequestAuditContext(req);
        await auditService.record({
          actorId: authContext.userId,
          organizationId: authContext.organizationId,
          facilityId: authContext.facilityId,
          resourceType: "organization_invitation",
          resourceId: inviteId,
          action: "INVITATION_REVOKED",
          ipAddress: reqAudit.ipAddress,
          userAgent: reqAudit.userAgent,
          metadata: {
            email: result.invitation.email,
            role: result.invitation.role,
          },
        });

        res.json({
          id: inviteId,
          status: "revoked",
        });
      } catch (error) {
        if (error instanceof TenantStoreDomainError) {
          return res.status(error.statusCode).json({
            error: error.message,
            code: error.code,
          });
        }
        if (isDatabaseConnectionError(error)) {
          return res.status(503).json({
            error: "Database is temporarily unavailable. Please try again shortly.",
            code: "DATABASE_UNREACHABLE",
          });
        }
        console.error("DELETE /api/invitations/:id error:", error);
        res.status(500).json({
          error: "Failed to revoke invitation.",
          code: "INVITE_REVOKE_ERROR",
        });
      }
    }
  );

  return router;
}
