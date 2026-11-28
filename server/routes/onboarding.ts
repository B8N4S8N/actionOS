import crypto from "crypto";
import type Database from "better-sqlite3";
import { Router, type Request } from "express";
import { isDatabaseConnectionError } from "../db/postgres.js";
import { CORE_WORKSPACE_MODULE_KEYS } from "../db/sqlite.js";
import {
  createTenantStore,
  TenantStoreDomainError,
  type TenantStore,
} from "../db/tenant-store.js";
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
import {
  generateInvitationToken,
  INVITATION_TTL_DAYS,
  resolveRequestOrigin,
} from "./invitations.js";

function resolveTenantStore(storeOrDb: TenantStore | Database.Database): TenantStore {
  if (
    typeof storeOrDb === "object" &&
    storeOrDb !== null &&
    "backend" in storeOrDb &&
    typeof (storeOrDb as TenantStore).createOnboardedOrganization === "function"
  ) {
    return storeOrDb as TenantStore;
  }
  return createTenantStore({ sqliteDb: storeOrDb as Database.Database });
}

export function createOnboardingRouter(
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
   * Self-serve Organization Setup Wizard submission (`DEC-15`, `INFRA-01`).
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

        const membershipCheck = await tenantStore.hasActiveOrganizationMembership(
          clerkId,
          normalizedEmail
        );
        if (membershipCheck.hasOrg) {
          return res.status(409).json({
            error:
              "Your account already belongs to an organization. Use your workspace dashboard or sign in with a different account to create a separate organization.",
            code: "ALREADY_HAS_ORGANIZATION",
          });
        }

        const input = req.body as OnboardingOrganizationInput;
        const orgId = crypto.randomUUID();
        const facilityId = crypto.randomUUID();
        const highlightedModules = new Set<string>(
          input.selectedModules && input.selectedModules.length > 0
            ? input.selectedModules
            : CORE_WORKSPACE_MODULE_KEYS
        );

        const settingsJson: Record<string, unknown> = {
          mission: input.mission ?? null,
          selectedModules: Array.from(highlightedModules),
        };

        const deduplicatedInvites = new Map<string, { email: string; role: string }>();
        for (const inviteItem of input.initialInvites ?? []) {
          const inviteEmail = inviteItem.email.trim().toLowerCase();
          if (
            inviteEmail &&
            inviteEmail !== normalizedEmail &&
            !deduplicatedInvites.has(inviteEmail)
          ) {
            deduplicatedInvites.set(inviteEmail, {
              email: inviteEmail,
              role: inviteItem.role,
            });
          }
        }

        const initialInvitesWithTokens = Array.from(deduplicatedInvites.values()).map((item) => {
          const { rawToken, tokenHash } = generateInvitationToken();
          return {
            inviteId: crypto.randomUUID(),
            email: item.email,
            role: item.role,
            rawToken,
            tokenHash,
          };
        });

        const createdAt = new Date().toISOString();
        const expiresAt = new Date(
          Date.now() + INVITATION_TTL_DAYS * 24 * 60 * 60 * 1000
        ).toISOString();

        const created = await tenantStore.createOnboardedOrganization({
          identity,
          existingUser: membershipCheck.existingUser,
          organizationId: orgId,
          organizationName: input.organizationName.trim(),
          organizationType: input.organizationType ?? null,
          timezone: input.timezone || "America/Los_Angeles",
          settingsJson,
          highlightedModules,
          facility: {
            id: facilityId,
            name: input.facility.name.trim(),
            address: input.facility.address ?? null,
            type: input.facility.type ?? "Shelter",
          },
          initialInvites: initialInvitesWithTokens,
          createdAt,
          expiresAt,
        });

        const { organizationId, facility, user: createdUser, preparedInvites } = created;

        const reqAudit = extractRequestAuditContext(req);
        await auditService.record({
          actorId: createdUser.id,
          organizationId,
          facilityId: facility.id,
          resourceType: "organization",
          resourceId: organizationId,
          action: "ORGANIZATION_ONBOARDED",
          ipAddress: reqAudit.ipAddress,
          userAgent: reqAudit.userAgent,
          metadata: {
            organizationName: input.organizationName.trim(),
            planTier: "free_full_access",
            facilityId: facility.id,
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
            actorId: createdUser.id,
            organizationId,
            facilityId: facility.id,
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

        const { profile, access } = await tenantStore.hydrateUserProfile(
          createdUser,
          clerkId,
          organizationId
        );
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
            id: facility.id,
            organization_id: organizationId,
            name: facility.name,
            address: facility.address,
            type: facility.type ?? "Shelter",
          },
          invitations: sentInvitations,
        });
      } catch (error: unknown) {
        if (error instanceof TenantStoreDomainError) {
          return res.status(error.statusCode).json({
            error: error.message,
            code: error.code,
          });
        }
        if (isDatabaseConnectionError(error)) {
          console.error("POST /api/onboarding/organization database unreachable:", error);
          return res.status(503).json({
            error: "Database is temporarily unavailable. Please try again shortly.",
            code: "DATABASE_UNREACHABLE",
          });
        }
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
