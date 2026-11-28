import crypto from "crypto";
import type Database from "better-sqlite3";
import { Router, type Request } from "express";
import { CORE_WORKSPACE_MODULE_KEYS, ensureSystemRoles } from "../db/sqlite.js";
import { getVerifiedIdentity, type AuthGuards } from "../middleware/auth.js";
import type { RateLimiters } from "../middleware/rate-limit.js";
import { extractRequestAuditContext } from "../middleware/request-context.js";
import { validate } from "../middleware/validate.js";
import type { AuditService } from "../services/audit.js";
import { buildInviteUrl, type EmailService } from "../services/email.js";
import {
  onboardingOrganizationSchema,
  type OnboardingOrganizationInput,
} from "../validation/onboarding.js";
import { hydrateUserTenantProfile } from "./auth.js";
import {
  generateInvitationToken,
  INVITATION_TTL_DAYS,
  resolveRequestOrigin,
} from "./invitations.js";

function slugifyOrgName(name: string): string {
  const base = name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  return base || "organization";
}

function generateUniqueSlug(db: Database.Database, organizationName: string): string {
  const base = slugifyOrgName(organizationName);
  const existing = db
    .prepare("SELECT id FROM Organizations WHERE slug = ?")
    .get(base) as { id: string } | undefined;
  if (!existing) return base;

  const suffix = crypto.randomBytes(3).toString("hex");
  return `${base}-${suffix}`;
}

export function createOnboardingRouter(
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
   * Self-serve Organization Setup Wizard submission (`DEC-15`).
   * Authenticated via verified Clerk JWT (`requireAuthWithProfile`), does NOT require
   * an existing tenant. Creates an isolated organization with `free_full_access`,
   * first facility, full module entitlements, admin membership, and optional initial invites.
   */
  router.post(
    "/api/onboarding/organization",
    rateLimiters.authRateLimiter,
    guards.requireAuthWithProfile,
    validate({ body: onboardingOrganizationSchema }),
    async (req, res) => {
      try {
        const identity = getVerifiedIdentity(res);
        const clerkId = identity.clerkUserId.trim();
        const normalizedEmail = identity.email ? identity.email.trim().toLowerCase() : "";

        if (!clerkId || !normalizedEmail) {
          return res.status(400).json({
            error: "A verified email address from your sign-in provider is required.",
            code: "MISSING_USER_DATA",
          });
        }

        if (!identity.emailVerified) {
          return res.status(403).json({
            error: "Please verify your email address before creating an organization.",
            code: "EMAIL_NOT_VERIFIED",
          });
        }

        const existingUser = db
          .prepare(
            "SELECT id, organization_id, email, firstName, lastName, status FROM Users WHERE id = ? OR LOWER(email) = ? LIMIT 1"
          )
          .get(clerkId, normalizedEmail) as
          | {
              id: string;
              organization_id: string | null;
              email: string;
              firstName: string | null;
              lastName: string | null;
              status: string;
            }
          | undefined;

        if (existingUser) {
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
            .get(existingUser.id) as { count: number };

          if (existingUser.organization_id && existingAccess.count > 0) {
            return res.status(409).json({
              error:
                "Your account already belongs to an organization. Use your workspace dashboard or sign in with a different account to create a separate organization.",
              code: "ALREADY_HAS_ORGANIZATION",
            });
          }
        }

        const input = req.body as OnboardingOrganizationInput;
        const orgId = crypto.randomUUID();
        const slug = generateUniqueSlug(db, input.organizationName);
        const facilityId = crypto.randomUUID();
        const highlightedModules = new Set(
          input.selectedModules && input.selectedModules.length > 0
            ? input.selectedModules
            : CORE_WORKSPACE_MODULE_KEYS
        );

        const settingsJson = JSON.stringify({
          mission: input.mission ?? null,
          selectedModules: Array.from(highlightedModules),
        });

        const deduplicatedInvites = new Map<string, { email: string; role: string }>();
        for (const inviteItem of input.initialInvites ?? []) {
          const inviteEmail = inviteItem.email.trim().toLowerCase();
          if (inviteEmail && inviteEmail !== normalizedEmail && !deduplicatedInvites.has(inviteEmail)) {
            deduplicatedInvites.set(inviteEmail, {
              email: inviteEmail,
              role: inviteItem.role,
            });
          }
        }

        interface PreparedInvite {
          id: string;
          email: string;
          role: string;
          roleName: string;
          rawToken: string;
          expiresAt: string;
          createdAt: string;
        }

        const preparedInvites: PreparedInvite[] = [];
        const createdAt = new Date().toISOString();
        const expiresAt = new Date(
          Date.now() + INVITATION_TTL_DAYS * 24 * 60 * 60 * 1000
        ).toISOString();

        const createdUser = db.transaction(() => {
          ensureSystemRoles(db);

          db.prepare(
            `
            INSERT INTO Organizations
              (id, name, slug, status, plan_tier, subscription_status, organization_type, timezone, settings_json, created_by)
            VALUES (?, ?, ?, 'active', 'free_full_access', 'active', ?, ?, ?, ?)
          `
          ).run(
            orgId,
            input.organizationName.trim(),
            slug,
            input.organizationType ?? null,
            input.timezone || "America/Los_Angeles",
            settingsJson,
            clerkId
          );

          db.prepare(
            `
            INSERT INTO Locations (id, organization_id, name, address, type)
            VALUES (?, ?, ?, ?, ?)
          `
          ).run(
            facilityId,
            orgId,
            input.facility.name.trim(),
            input.facility.address ?? null,
            input.facility.type ?? "Shelter"
          );

          // Seed ALL core modules as enabled under free_full_access so future
          // subscription tiers can gate features cleanly via Module_Entitlements.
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
              orgId,
              moduleKey,
              JSON.stringify({ highlightedInOnboarding: highlightedModules.has(moduleKey) }),
              clerkId
            );
          }

          if (existingUser && existingUser.id !== clerkId) {
            const isLinkedToAnotherClerkUser =
              existingUser.id.startsWith("user_") &&
              !existingUser.id.includes("placeholder");
            if (isLinkedToAnotherClerkUser) {
              throw Object.assign(
                new Error("This email is already linked to another identity."),
                { statusCode: 409, code: "EMAIL_ALREADY_LINKED" }
              );
            }
            db.prepare("DELETE FROM User_Access WHERE user_id = ?").run(existingUser.id);
            db.prepare("DELETE FROM Users WHERE id = ?").run(existingUser.id);
          }

          if (existingUser && existingUser.id === clerkId) {
            // Clear any dangling role/location assignments before attaching canonical org_admin access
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
              orgId,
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
              orgId,
              normalizedEmail,
              identity.firstName ?? null,
              identity.lastName ?? null
            );
          }

          const creatorAccessResult = db
            .prepare(
              "INSERT INTO User_Access (user_id, role_id, location_id, organization_id) VALUES (?, 'org_admin', ?, ?)"
            )
            .run(clerkId, facilityId, orgId);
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

          for (const item of deduplicatedInvites.values()) {
            const roleRow = getRole.get(item.role) as { id: string; name: string } | undefined;
            if (!roleRow) continue;

            const inviteId = crypto.randomUUID();
            const { rawToken, tokenHash } = generateInvitationToken();
            insertInvite.run(
              inviteId,
              orgId,
              item.email,
              roleRow.id,
              JSON.stringify([facilityId]),
              tokenHash,
              clerkId,
              expiresAt,
              createdAt
            );

            preparedInvites.push({
              id: inviteId,
              email: item.email,
              role: roleRow.id,
              roleName: roleRow.name,
              rawToken,
              expiresAt,
              createdAt,
            });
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

        const reqAudit = extractRequestAuditContext(req);
        await auditService.record({
          actorId: clerkId,
          organizationId: orgId,
          facilityId,
          resourceType: "organization",
          resourceId: orgId,
          action: "ORGANIZATION_ONBOARDED",
          ipAddress: reqAudit.ipAddress,
          userAgent: reqAudit.userAgent,
          metadata: {
            organizationName: input.organizationName.trim(),
            planTier: "free_full_access",
            facilityId,
            initialInviteCount: preparedInvites.length,
          },
        });

        const inviterName =
          [identity.firstName, identity.lastName].filter(Boolean).join(" ").trim() ||
          normalizedEmail;
        const emailService = getEmailService(req);
        const requestOrigin = resolveRequestOrigin(req);

        const sentInvitations = [];
        for (const invite of preparedInvites) {
          const inviteUrl = buildInviteUrl(invite.rawToken, requestOrigin);
          const delivery = await emailService.sendInvitationEmail({
            to: invite.email,
            organizationName: input.organizationName.trim(),
            roleName: invite.roleName,
            inviterName,
            inviteUrl,
            expiresAt: invite.expiresAt,
          });

          await auditService.record({
            actorId: clerkId,
            organizationId: orgId,
            facilityId,
            resourceType: "organization_invitation",
            resourceId: invite.id,
            action: "INVITATION_CREATED",
            ipAddress: reqAudit.ipAddress,
            userAgent: reqAudit.userAgent,
            metadata: {
              email: invite.email,
              role: invite.role,
              emailSent: delivery.emailSent,
              provider: delivery.provider,
              viaOnboarding: true,
            },
          });

          sentInvitations.push({
            id: invite.id,
            email: invite.email,
            role: invite.role,
            role_name: invite.roleName,
            status: "pending",
            expires_at: invite.expiresAt,
            emailSent: delivery.emailSent,
            provider: delivery.provider,
            notice: delivery.notice ?? null,
            inviteUrl,
          });
        }

        const { profile, access } = hydrateUserTenantProfile(db, createdUser, clerkId);
        if (
          access.length === 0 ||
          !profile.roles.includes("org_admin") ||
          !profile.capabilities.includes("org:manage")
        ) {
          throw new Error(
            "Organization onboarding completed without verified org_admin access."
          );
        }

        res.status(201).json({
          ...profile,
          facility: {
            id: facilityId,
            organization_id: orgId,
            name: input.facility.name.trim(),
            address: input.facility.address ?? null,
            type: input.facility.type ?? "Shelter",
          },
          invitations: sentInvitations,
        });
      } catch (error: unknown) {
        const coded = error as { statusCode?: number; code?: string; message?: string };
        if (coded?.statusCode && coded?.code) {
          return res.status(coded.statusCode).json({
            error: coded.message || "Unable to complete organization onboarding.",
            code: coded.code,
          });
        }
        console.error("POST /api/onboarding/organization error:", error);
        res.status(500).json({
          error: "Failed to create organization workspace.",
          code: "ONBOARDING_ERROR",
        });
      }
    }
  );

  return router;
}
