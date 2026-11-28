import {
  clerkClient as defaultClerkClient,
  clerkMiddleware,
  createClerkClient,
  getAuth,
} from "@clerk/express";
import type Database from "better-sqlite3";
import type { NextFunction, Request, RequestHandler, Response } from "express";
import { getServerConfig } from "../config/env.js";
import {
  isDatabaseConnectionError,
  isValidUuid,
  withTenantContext,
  type PostgresDb,
  type TenantCapableDb,
  type TenantTransactionLike,
} from "../db/postgres.js";
import { DEFAULT_ORG_ID } from "../db/sqlite.js";
import {
  createTenantStore,
  isUserDisabled,
  type TenantStore,
} from "../db/tenant-store.js";

export type Capability =
  | "org:manage"
  | "users:read"
  | "users:write"
  | "audit:read"
  | "facility:read"
  | "facility:write"
  | "inventory:read"
  | "inventory:write"
  | "client:read"
  | "client:write"
  | "outreach:read"
  | "outreach:write"
  | "hmis:read"
  | "hmis:write"
  | "incidents:read"
  | "incidents:write"
  | "operations:read"
  | "operations:write"
  | "resident:self";

export const ALL_STAFF_CAPABILITIES: readonly Capability[] = [
  "org:manage",
  "users:read",
  "users:write",
  "audit:read",
  "facility:read",
  "facility:write",
  "inventory:read",
  "inventory:write",
  "client:read",
  "client:write",
  "outreach:read",
  "outreach:write",
  "hmis:read",
  "hmis:write",
  "incidents:read",
  "incidents:write",
  "operations:read",
  "operations:write",
] as const;

export const ROLE_CAPABILITIES: Record<string, readonly Capability[]> = {
  admin: ALL_STAFF_CAPABILITIES,
  director: ALL_STAFF_CAPABILITIES,
  org_admin: ALL_STAFF_CAPABILITIES,
  super_admin: ALL_STAFF_CAPABILITIES,
  case_manager: [
    "facility:read",
    "inventory:read",
    "client:read",
    "client:write",
    "outreach:read",
    "outreach:write",
    "hmis:read",
    "hmis:write",
    "incidents:read",
    "incidents:write",
    "operations:read",
    "operations:write",
  ],
  facilities: [
    "facility:read",
    "facility:write",
    "inventory:read",
    "inventory:write",
    "incidents:read",
    "incidents:write",
    "operations:read",
    "operations:write",
  ],
  hr: [
    "users:read",
    "facility:read",
    "incidents:read",
    "incidents:write",
    "operations:read",
    "operations:write",
  ],
  outreach: [
    "facility:read",
    "inventory:read",
    "client:read",
    "client:write",
    "outreach:read",
    "outreach:write",
    "incidents:read",
    "incidents:write",
    "operations:read",
    "operations:write",
  ],
  staff: [
    "facility:read",
    "inventory:read",
    "incidents:read",
    "incidents:write",
    "operations:read",
    "operations:write",
  ],
  resident: ["resident:self"],
  client: ["resident:self"],
};

export const ORG_WIDE_ROLES = new Set<string>([
  "admin",
  "director",
  "org_admin",
  "super_admin",
]);

export interface VerifiedClerkIdentity {
  clerkUserId: string;
  email: string | null;
  emailVerified: boolean;
  firstName: string | null;
  lastName: string | null;
  sessionId?: string | null;
}

export type AuthVerifier = (
  req: Request
) => Promise<VerifiedClerkIdentity | null> | VerifiedClerkIdentity | null;

export interface UserAccessRecord {
  role_id: string;
  role_name: string;
  location_id: string;
  location_name: string;
  organization_id: string;
}

export interface AuthenticatedContext {
  actorId: string;
  userId: string;
  clerkUserId: string;
  email: string;
  firstName: string | null;
  lastName: string | null;
  organizationId: string;
  facilityId: string | null;
  facilityIds: string[];
  roles: string[];
  capabilities: Capability[];
  isOrgWide: boolean;
  access: UserAccessRecord[];
}

export interface AuthMiddlewareDeps {
  db?: Database.Database | null;
  tenantStore?: TenantStore;
  authVerifier?: AuthVerifier;
}

function isTenantStore(value: Database.Database | TenantStore): value is TenantStore {
  return (
    typeof value === "object" &&
    value !== null &&
    "backend" in value &&
    typeof (value as TenantStore).findUserByIdentity === "function"
  );
}

function resolveTenantStoreArg(storeOrDb: Database.Database | TenantStore): TenantStore {
  return isTenantStore(storeOrDb) ? storeOrDb : createTenantStore({ sqliteDb: storeOrDb });
}

export function deriveCapabilitiesForRoles(roles: string[]): Capability[] {
  const capSet = new Set<Capability>();
  for (const roleId of roles) {
    const caps = ROLE_CAPABILITIES[roleId];
    if (caps) {
      for (const cap of caps) {
        capSet.add(cap);
      }
    }
  }
  return Array.from(capSet);
}

function extractBearerToken(req: Request): string | null {
  const header = req.headers.authorization;
  if (typeof header !== "string") return null;
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  return match && match[1]?.trim() ? match[1].trim() : null;
}

function hasSessionCookie(req: Request): boolean {
  const cookie = req.headers.cookie;
  if (typeof cookie !== "string") return false;
  return /(?:^|;\s*)__session=/.test(cookie);
}

function getConfiguredClerkClient() {
  const config = getServerConfig();
  if (config.clerkSecretKey) {
    return createClerkClient({
      secretKey: config.clerkSecretKey,
      publishableKey: config.clerkPublishableKey ?? undefined,
    });
  }
  return defaultClerkClient;
}

/**
 * Mounts `@clerk/express`'s `clerkMiddleware()` safely when Clerk credentials
 * are configured and no test `authVerifier` is injected. Never crashes app boot
 * when `CLERK_SECRET_KEY` is unset, and skips `/api/health`.
 */
export function createClerkSessionMiddleware(authVerifier?: AuthVerifier): RequestHandler {
  if (authVerifier) {
    return (_req, _res, next) => next();
  }

  const config = getServerConfig();
  if (!config.isClerkConfigured) {
    return (_req, _res, next) => next();
  }

  const innerMiddleware = clerkMiddleware({
    secretKey: config.clerkSecretKey!,
    publishableKey: config.clerkPublishableKey!,
  });

  return (req, res, next) => {
    if (req.path === "/api/health") {
      return next();
    }
    try {
      innerMiddleware(req, res, (err?: unknown) => {
        if (err) {
          console.error("[Auth] Clerk middleware verification error:", err);
          if (!res.headersSent) {
            res.status(401).json({
              error: "Invalid or expired authentication token.",
              code: "UNAUTHENTICATED",
            });
          }
          return;
        }
        next();
      });
    } catch (err) {
      console.error("[Auth] Clerk middleware exception:", err);
      if (!res.headersSent) {
        res.status(401).json({
          error: "Invalid or expired authentication token.",
          code: "UNAUTHENTICATED",
        });
      }
    }
  };
}

async function resolveClerkProfile(userId: string): Promise<VerifiedClerkIdentity> {
  const client = getConfiguredClerkClient();
  const clerkUser = await client.users.getUser(userId);
  const primaryEmailObj =
    clerkUser.emailAddresses.find((e) => e.id === clerkUser.primaryEmailAddressId) ??
    clerkUser.emailAddresses[0] ??
    null;

  const email = primaryEmailObj?.emailAddress?.trim().toLowerCase() ?? null;
  const emailVerified = primaryEmailObj?.verification?.status === "verified";

  return {
    clerkUserId: clerkUser.id,
    email,
    emailVerified,
    firstName: clerkUser.firstName ?? null,
    lastName: clerkUser.lastName ?? null,
  };
}

export interface RequireAuthOptions {
  /**
   * When true (used by `/api/auth/sync`), loads the authoritative Clerk user
   * profile including verified primary email via `clerkClient.users.getUser()`.
   */
  fetchProfile?: boolean;
}

/**
 * Verifies the caller's Clerk JWT (`SEC-01`).
 * Never trusts client-supplied identity fields in headers, query, or body.
 */
export function createRequireAuth(
  authVerifier?: AuthVerifier,
  options: RequireAuthOptions = {}
): RequestHandler {
  return async (req: Request, res: Response, next: NextFunction) => {
    try {
      if (authVerifier) {
        const verified = await authVerifier(req);
        if (!verified || !verified.clerkUserId) {
          return res.status(401).json({
            error: "Authentication required.",
            code: "UNAUTHENTICATED",
          });
        }
        res.locals.verifiedIdentity = {
          ...verified,
          email: verified.email ? verified.email.trim().toLowerCase() : null,
        } satisfies VerifiedClerkIdentity;
        return next();
      }

      const config = getServerConfig();
      const hasCredentials = Boolean(extractBearerToken(req) || hasSessionCookie(req));

      if (!config.isClerkConfigured) {
        if (!hasCredentials) {
          return res.status(401).json({
            error: "Authentication required.",
            code: "UNAUTHENTICATED",
          });
        }
        return res.status(503).json({
          error:
            "Authentication service is not configured on the server (CLERK_SECRET_KEY / CLERK_PUBLISHABLE_KEY missing).",
          code: "AUTH_NOT_CONFIGURED",
        });
      }

      let auth: ReturnType<typeof getAuth>;
      try {
        auth = getAuth(req);
      } catch (err) {
        console.error("[Auth] getAuth failed:", err);
        return res.status(401).json({
          error: "Authentication required.",
          code: "UNAUTHENTICATED",
        });
      }

      if (!auth || !auth.userId) {
        return res.status(401).json({
          error: "Authentication required.",
          code: "UNAUTHENTICATED",
        });
      }

      if (options.fetchProfile) {
        try {
          const profile = await resolveClerkProfile(auth.userId);
          res.locals.verifiedIdentity = {
            ...profile,
            sessionId: auth.sessionId ?? null,
          } satisfies VerifiedClerkIdentity;
        } catch (err) {
          console.error("[Auth] Failed to fetch verified Clerk profile:", err);
          return res.status(502).json({
            error: "Failed to verify account profile with identity provider.",
            code: "AUTH_PROVIDER_ERROR",
          });
        }
      } else {
        res.locals.verifiedIdentity = {
          clerkUserId: auth.userId,
          email: null,
          emailVerified: false,
          firstName: null,
          lastName: null,
          sessionId: auth.sessionId ?? null,
        } satisfies VerifiedClerkIdentity;
      }

      return next();
    } catch (error) {
      console.error("[Auth] Unexpected authentication error:", error);
      return res.status(401).json({
        error: "Authentication failed.",
        code: "UNAUTHENTICATED",
      });
    }
  };
}

export interface DbUserRow {
  id: string;
  organization_id: string | null;
  email: string;
  firstName: string | null;
  lastName: string | null;
  status: string;
}

function extractRequestedOrgId(req: Request): string | null {
  const headerVal = req.headers["x-organization-id"];
  if (typeof headerVal === "string" && headerVal.trim()) {
    return headerVal.trim();
  }
  if (typeof req.query.organization_id === "string" && req.query.organization_id.trim()) {
    return req.query.organization_id.trim();
  }
  if (
    req.body &&
    typeof req.body === "object" &&
    typeof (req.body as Record<string, unknown>).organization_id === "string" &&
    ((req.body as Record<string, unknown>).organization_id as string).trim()
  ) {
    return ((req.body as Record<string, unknown>).organization_id as string).trim();
  }
  return null;
}

/**
 * Resolves the authenticated user's server-side tenant membership, roles,
 * capabilities, and facility scope (`SEC-03`). Rejects unprovisioned, disabled,
 * or cross-tenant organization requests.
 */
export function createRequireTenant(
  storeOrDb: Database.Database | TenantStore
): RequestHandler {
  const tenantStore = resolveTenantStoreArg(storeOrDb);

  return async (req: Request, res: Response, next: NextFunction) => {
    try {
      const identity = res.locals.verifiedIdentity as VerifiedClerkIdentity | undefined;
      if (!identity || !identity.clerkUserId) {
        return res.status(401).json({
          error: "Authentication required.",
          code: "UNAUTHENTICATED",
        });
      }

      const normalizedClerkId = identity.clerkUserId.trim();
      if (!normalizedClerkId) {
        return res.status(401).json({
          error: "Authentication required.",
          code: "UNAUTHENTICATED",
        });
      }

      const user = await tenantStore.findUserByIdentity(
        normalizedClerkId,
        identity.email && identity.emailVerified ? identity.email : null
      );

      if (!user) {
        return res.status(403).json({
          error:
            "Your account is not authorized for this workspace yet. Please contact an administrator to request access, or sign out to try a different account.",
          code: "ACCESS_NOT_PROVISIONED",
          needsOnboarding: true,
        });
      }

      if (isUserDisabled(user.status)) {
        return res.status(403).json({
          error: "This account has been disabled. Please contact your administrator.",
          code: "ACCOUNT_DISABLED",
        });
      }

      const allAccess = await tenantStore.listUserAccess(
        user.id,
        user.organizationId ?? DEFAULT_ORG_ID
      );

      if (allAccess.length === 0) {
        return res.status(403).json({
          error:
            "Your account has no active workspace role assignments. Please contact an administrator.",
          code: "ACCESS_NOT_PROVISIONED",
          needsOnboarding: true,
        });
      }

      const memberOrgIds = new Set<string>();
      if (user.organizationId) {
        memberOrgIds.add(user.organizationId);
      }
      for (const row of allAccess) {
        if (row.organization_id) {
          memberOrgIds.add(row.organization_id);
        }
      }

      const requestedOrgId = extractRequestedOrgId(req);
      let activeOrgId: string;

      if (requestedOrgId) {
        if (!memberOrgIds.has(requestedOrgId)) {
          return res.status(403).json({
            error: "Access denied for the requested organization.",
            code: "FORBIDDEN_TENANT",
          });
        }
        activeOrgId = requestedOrgId;
      } else {
        activeOrgId =
          allAccess[0]?.organization_id ?? user.organizationId ?? DEFAULT_ORG_ID;
      }

      const orgAccess = allAccess.filter((row) => row.organization_id === activeOrgId);
      const roles = Array.from(new Set(orgAccess.map((a) => a.role_id)));
      const isOrgWide = roles.some((roleId) => ORG_WIDE_ROLES.has(roleId));

      let facilityIds: string[];
      if (isOrgWide) {
        const orgLocations = await tenantStore.listOrgFacilities(activeOrgId);
        facilityIds = orgLocations.map((l) => l.id);
      } else {
        facilityIds = Array.from(new Set(orgAccess.map((a) => a.location_id)));
      }

      const capabilities = deriveCapabilitiesForRoles(roles);

      const authContext: AuthenticatedContext = {
        actorId: user.id,
        userId: user.id,
        clerkUserId: identity.clerkUserId,
        email: user.email,
        firstName: user.firstName,
        lastName: user.lastName,
        organizationId: activeOrgId,
        facilityId: orgAccess[0]?.location_id ?? facilityIds[0] ?? null,
        facilityIds,
        roles,
        capabilities,
        isOrgWide,
        access: orgAccess,
      };

      res.locals.authContext = authContext;
      return next();
    } catch (error) {
      if (isDatabaseConnectionError(error)) {
        console.error("[Auth] Database unreachable during tenant resolution:", error);
        return res.status(503).json({
          error: "Database is temporarily unavailable. Please try again shortly.",
          code: "DATABASE_UNREACHABLE",
        });
      }
      console.error("[Auth] Unexpected tenant resolution error:", error);
      return res.status(500).json({
        error: "Failed to resolve tenant authorization context.",
        code: "TENANT_RESOLUTION_ERROR",
      });
    }
  };
}

/**
 * Deny-by-default capability guard (`SEC-03`).
 */
export function requireCapability(
  required: Capability | readonly Capability[]
): RequestHandler {
  const requiredList = Array.isArray(required) ? required : [required];

  return (_req: Request, res: Response, next: NextFunction) => {
    const authContext = res.locals.authContext as AuthenticatedContext | undefined;
    if (!authContext) {
      return res.status(401).json({
        error: "Authentication required.",
        code: "UNAUTHENTICATED",
      });
    }

    const hasAll = requiredList.every((cap) => authContext.capabilities.includes(cap));
    if (!hasAll) {
      return res.status(403).json({
        error: "Insufficient permissions for this operation.",
        code: "FORBIDDEN_CAPABILITY",
        required: requiredList,
      });
    }

    return next();
  };
}

export interface FacilityAccessOptions {
  paramField?: string;
  queryField?: string;
  bodyField?: string;
  required?: boolean;
}

export interface FacilityAccessCheckResult {
  ok: boolean;
  facilityId?: string | null;
  status?: number;
  code?: "FORBIDDEN_TENANT" | "FORBIDDEN_FACILITY" | "FACILITY_NOT_FOUND";
  error?: string;
}

export function verifyFacilityAccess(
  db: Database.Database,
  authContext: AuthenticatedContext,
  facilityId: string | null | undefined
): FacilityAccessCheckResult {
  if (!facilityId) {
    return { ok: true, facilityId: null };
  }

  const location = db
    .prepare("SELECT id, organization_id FROM Locations WHERE id = ?")
    .get(facilityId) as { id: string; organization_id: string } | undefined;

  if (!location) {
    if (!authContext.isOrgWide) {
      return {
        ok: false,
        status: 403,
        code: "FORBIDDEN_FACILITY",
        error: "Access denied for the requested facility.",
      };
    }
    return {
      ok: false,
      status: 404,
      code: "FACILITY_NOT_FOUND",
      error: "Requested facility was not found.",
    };
  }

  if (location.organization_id !== authContext.organizationId) {
    return {
      ok: false,
      status: 403,
      code: "FORBIDDEN_TENANT",
      error: "Access denied: facility belongs to a different organization.",
    };
  }

  if (!authContext.isOrgWide && !authContext.facilityIds.includes(location.id)) {
    return {
      ok: false,
      status: 403,
      code: "FORBIDDEN_FACILITY",
      error: "Access denied: you are not assigned to this facility.",
    };
  }

  return { ok: true, facilityId: location.id };
}

export async function verifyFacilityAccessWithStore(
  tenantStore: TenantStore,
  authContext: AuthenticatedContext,
  facilityId: string | null | undefined
): Promise<FacilityAccessCheckResult> {
  if (!facilityId) {
    return { ok: true, facilityId: null };
  }

  const info = await tenantStore.getFacilityAccessInfo(facilityId, authContext.organizationId);

  if (!info.exists) {
    if (!authContext.isOrgWide) {
      return {
        ok: false,
        status: 403,
        code: "FORBIDDEN_FACILITY",
        error: "Access denied for the requested facility.",
      };
    }
    return {
      ok: false,
      status: 404,
      code: "FACILITY_NOT_FOUND",
      error: "Requested facility was not found.",
    };
  }

  if (!info.inOrganization || !info.facility) {
    return {
      ok: false,
      status: 403,
      code: "FORBIDDEN_TENANT",
      error: "Access denied: facility belongs to a different organization.",
    };
  }

  if (!authContext.isOrgWide && !authContext.facilityIds.includes(info.facility.id)) {
    return {
      ok: false,
      status: 403,
      code: "FORBIDDEN_FACILITY",
      error: "Access denied: you are not assigned to this facility.",
    };
  }

  return { ok: true, facilityId: info.facility.id };
}

/**
 * Reusable facility-scoping middleware (`SEC-03`).
 */
export function createRequireFacilityAccess(
  storeOrDb: Database.Database | TenantStore,
  options: FacilityAccessOptions
): RequestHandler {
  const tenantStore = resolveTenantStoreArg(storeOrDb);

  return async (req: Request, res: Response, next: NextFunction) => {
    try {
      const authContext = res.locals.authContext as AuthenticatedContext | undefined;
      if (!authContext) {
        return res.status(401).json({
          error: "Authentication required.",
          code: "UNAUTHENTICATED",
        });
      }

      let rawFacilityId: unknown;
      if (options.paramField) {
        rawFacilityId = req.params[options.paramField];
      } else if (options.queryField) {
        rawFacilityId = req.query[options.queryField];
      } else if (options.bodyField && req.body && typeof req.body === "object") {
        rawFacilityId = (req.body as Record<string, unknown>)[options.bodyField];
      }

      const facilityId =
        typeof rawFacilityId === "string" && rawFacilityId.trim().length > 0
          ? rawFacilityId.trim()
          : null;

      if (!facilityId) {
        if (options.required) {
          return res.status(400).json({
            error: "A valid facility identifier is required.",
            code: "VALIDATION_ERROR",
          });
        }
        return next();
      }

      const check = await verifyFacilityAccessWithStore(tenantStore, authContext, facilityId);
      if (!check.ok) {
        return res.status(check.status ?? 403).json({
          error: check.error,
          code: check.code,
        });
      }

      return next();
    } catch (error) {
      if (isDatabaseConnectionError(error)) {
        return res.status(503).json({
          error: "Database is temporarily unavailable. Please try again shortly.",
          code: "DATABASE_UNREACHABLE",
        });
      }
      return next(error);
    }
  };
}

export function getAuthContext(res: Response): AuthenticatedContext {
  const ctx = res.locals.authContext as AuthenticatedContext | undefined;
  if (!ctx) {
    throw new Error("AuthContext accessed before requireTenant middleware ran");
  }
  return ctx;
}

export function getVerifiedIdentity(res: Response): VerifiedClerkIdentity {
  const identity = res.locals.verifiedIdentity as VerifiedClerkIdentity | undefined;
  if (!identity) {
    throw new Error("VerifiedIdentity accessed before requireAuth middleware ran");
  }
  return identity;
}

/**
 * Helper to execute PostgreSQL queries inside `withTenantContext` bound to the
 * verified authenticated request's organization ID (`SEC-03`).
 */
export async function runWithTenantPostgres<T>(
  res: Response,
  fn: (tx: TenantTransactionLike) => Promise<T>
): Promise<T | null> {
  const postgresDb = res.app?.locals?.postgresDb as PostgresDb | null | undefined;
  const authContext = res.locals.authContext as AuthenticatedContext | undefined;
  if (!postgresDb || !authContext || !isValidUuid(authContext.organizationId)) {
    return null;
  }
  return withTenantContext(
    authContext.organizationId,
    fn,
    postgresDb as unknown as TenantCapableDb<TenantTransactionLike>
  );
}

/**
 * Convenience factory bundling auth middlewares wired to the active DB and verifier.
 */
export interface AuthGuards {
  requireAuth: RequestHandler;
  requireAuthWithProfile: RequestHandler;
  requireTenant: RequestHandler;
  requireCapability: (required: Capability | readonly Capability[]) => RequestHandler;
  requireFacilityAccess: (options: FacilityAccessOptions) => RequestHandler;
}

export function createAuthGuards(deps: AuthMiddlewareDeps): AuthGuards {
  const tenantStore =
    deps.tenantStore ?? (deps.db ? createTenantStore({ sqliteDb: deps.db }) : null);
  if (!tenantStore) {
    throw new Error("createAuthGuards requires either tenantStore or db.");
  }

  return {
    requireAuth: createRequireAuth(deps.authVerifier, { fetchProfile: false }),
    requireAuthWithProfile: createRequireAuth(deps.authVerifier, { fetchProfile: true }),
    requireTenant: createRequireTenant(tenantStore),
    requireCapability,
    requireFacilityAccess: (options) => createRequireFacilityAccess(tenantStore, options),
  };
}
