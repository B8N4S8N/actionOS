import crypto from "crypto";
import type Database from "better-sqlite3";
import { Router, type Request } from "express";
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
import { hydrateUserTenantProfile } from "./auth.js";

export const INVITATION_TTL_DAYS = 7;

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

interface InvitationDbRow {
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

function parseFacilityIds(raw: string | null | undefined): string[] {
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

function isExpiredTimestamp(expiresAt: string): boolean {
  const ts = Date.parse(expiresAt);
  return Number.isNaN(ts) || ts <= Date.now();
}

export function createInvitationsRouter(
  db: Database.Database,
  auditService: AuditService,
  guards: AuthGuards,
  rateLimiters: RateLimiters,
  defaultEmailService: EmailService
): Router {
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
    (req, res) => {
      try {
        const token = String(req.params.token).trim();
        const tokenHash = hashInvitationToken(token);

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
          .get(tokenHash) as InvitationDbRow | undefined;

        if (!row) {
          return res.status(404).json({
            error: "This invitation link is invalid or could not be found.",
            code: "INVITE_NOT_FOUND",
          });
        }

        let effectiveStatus = row.status;
        if (effectiveStatus === "pending" && isExpiredTimestamp(row.expires_at)) {
          db.prepare(
            "UPDATE Organization_Invitations SET status = 'expired' WHERE id = ? AND status = 'pending'"
          ).run(row.id);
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

        const invite = db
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
          .get(tokenHash) as InvitationDbRow | undefined;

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
            db.prepare(
              "UPDATE Organization_Invitations SET status = 'expired' WHERE id = ? AND status = 'pending'"
            ).run(invite.id);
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

        const existingById = db
          .prepare(
            "SELECT id, organization_id, email, firstName, lastName, status FROM Users WHERE id = ?"
          )
          .get(clerkId) as
          | {
              id: string;
              organization_id: string | null;
              email: string;
              firstName: string | null;
              lastName: string | null;
              status: string;
            }
          | undefined;

        if (
          existingById &&
          existingById.organization_id &&
          existingById.organization_id !== invite.organization_id
        ) {
          const otherOrgAccess = db
            .prepare("SELECT COUNT(*) as count FROM User_Access WHERE user_id = ?")
            .get(existingById.id) as { count: number };
          if (otherOrgAccess.count > 0) {
            return res.status(409).json({
              error:
                "This account already belongs to another organization. Sign out and use a separate account to accept this invitation.",
              code: "ALREADY_HAS_ORGANIZATION",
            });
          }
        }

        const orgLocations = db
          .prepare("SELECT id FROM Locations WHERE organization_id = ? ORDER BY id ASC")
          .all(invite.organization_id) as Array<{ id: string }>;
        const validOrgLocationSet = new Set(orgLocations.map((loc) => loc.id));

        const requestedFacilityIds = parseFacilityIds(invite.facility_ids).filter((id) =>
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

        const acceptedUser = db.transaction(() => {
          const updateResult = db
            .prepare(
              "UPDATE Organization_Invitations SET status = 'accepted', accepted_at = CURRENT_TIMESTAMP WHERE id = ? AND status = 'pending'"
            )
            .run(invite.id);

          if (updateResult.changes !== 1) {
            throw Object.assign(new Error("Invitation is no longer pending."), {
              statusCode: 409,
              code: "INVITE_ALREADY_ACCEPTED",
            });
          }

          const existingByEmail = db
            .prepare(
              "SELECT id, organization_id, email, firstName, lastName, status FROM Users WHERE LOWER(email) = ?"
            )
            .get(normalizedEmail) as
            | {
                id: string;
                organization_id: string | null;
                email: string;
                firstName: string | null;
                lastName: string | null;
                status: string;
              }
            | undefined;

          if (existingByEmail && existingByEmail.id !== clerkId) {
            const isLinkedToAnotherClerkUser =
              existingByEmail.id.startsWith("user_") &&
              !existingByEmail.id.includes("placeholder");
            if (isLinkedToAnotherClerkUser) {
              throw Object.assign(
                new Error("This email is already linked to another identity."),
                { statusCode: 409, code: "EMAIL_ALREADY_LINKED" }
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
            .get(clerkId) as {
            id: string;
            organization_id: string;
            email: string;
            firstName: string | null;
            lastName: string | null;
            status: string;
          };
        })();

        const { profile } = hydrateUserTenantProfile(db, acceptedUser, clerkId);
        const reqAudit = extractRequestAuditContext(req);
        await auditService.record({
          actorId: clerkId,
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
    (req, res) => {
      try {
        const authContext = getAuthContext(res);
        const nowIso = new Date().toISOString();

        db.prepare(
          "UPDATE Organization_Invitations SET status = 'expired' WHERE organization_id = ? AND status = 'pending' AND expires_at <= ?"
        ).run(authContext.organizationId, nowIso);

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
          .all(authContext.organizationId) as InvitationDbRow[];

        const emailService = getEmailService(req);

        res.json({
          invitations: rows.map((row) => ({
            id: row.id,
            organization_id: row.organization_id,
            email: row.email,
            role: row.role,
            role_name: row.role_name ?? row.role,
            facility_ids: parseFacilityIds(row.facility_ids),
            invited_by: row.invited_by,
            status: row.status,
            expires_at: row.expires_at,
            accepted_at: row.accepted_at,
            created_at: row.created_at,
          })),
          emailProvider: emailService.getProviderStatus(),
        });
      } catch (error) {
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
          ? Array.from(new Set(req.body.facility_ids.map((id: string) => id.trim()).filter(Boolean)))
          : [];

        const roleRow = db
          .prepare("SELECT id, name FROM Roles WHERE id = ?")
          .get(roleId) as { id: string; name: string } | undefined;

        if (!roleRow) {
          return res.status(400).json({
            error: "Selected role does not exist.",
            code: "INVALID_ROLE",
          });
        }

        const orgRow = db
          .prepare("SELECT id, name FROM Organizations WHERE id = ?")
          .get(authContext.organizationId) as { id: string; name: string } | undefined;

        if (!orgRow) {
          return res.status(404).json({
            error: "Organization not found.",
            code: "ORGANIZATION_NOT_FOUND",
          });
        }

        const orgLocations = db
          .prepare("SELECT id FROM Locations WHERE organization_id = ? ORDER BY id ASC")
          .all(authContext.organizationId) as Array<{ id: string }>;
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

        const existingOrgMember = db
          .prepare(
            `
            SELECT u.id
            FROM Users u
            JOIN User_Access ua ON ua.user_id = u.id
            WHERE LOWER(u.email) = ? AND u.organization_id = ?
            LIMIT 1
          `
          )
          .get(normalizedEmail, authContext.organizationId) as { id: string } | undefined;

        if (existingOrgMember) {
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

        db.transaction(() => {
          // Supersede any existing pending invite for the same email in this org
          db.prepare(
            "UPDATE Organization_Invitations SET status = 'revoked' WHERE organization_id = ? AND LOWER(email) = ? AND status = 'pending'"
          ).run(authContext.organizationId, normalizedEmail);

          db.prepare(
            `
            INSERT INTO Organization_Invitations
              (id, organization_id, email, role, facility_ids, token_hash, invited_by, status, expires_at, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)
          `
          ).run(
            inviteId,
            authContext.organizationId,
            normalizedEmail,
            roleId,
            JSON.stringify(effectiveFacilityIds),
            tokenHash,
            authContext.userId,
            expiresAt,
            createdAt
          );
        })();

        const inviterRow = db
          .prepare("SELECT firstName, lastName, email FROM Users WHERE id = ?")
          .get(authContext.userId) as
          | { firstName: string | null; lastName: string | null; email: string }
          | undefined;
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

        const existing = db
          .prepare(
            "SELECT id, organization_id, email, role, status FROM Organization_Invitations WHERE id = ? AND organization_id = ?"
          )
          .get(inviteId, authContext.organizationId) as
          | {
              id: string;
              organization_id: string;
              email: string;
              role: string;
              status: string;
            }
          | undefined;

        if (!existing) {
          return res.status(404).json({
            error: "Invitation not found.",
            code: "INVITATION_NOT_FOUND",
          });
        }

        if (existing.status !== "pending") {
          return res.status(409).json({
            error: `Cannot revoke an invitation that is already ${existing.status}.`,
            code: "INVITATION_NOT_REVOCABLE",
          });
        }

        db.prepare(
          "UPDATE Organization_Invitations SET status = 'revoked' WHERE id = ? AND organization_id = ?"
        ).run(inviteId, authContext.organizationId);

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
            email: existing.email,
            role: existing.role,
          },
        });

        res.json({
          id: inviteId,
          status: "revoked",
        });
      } catch (error) {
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
