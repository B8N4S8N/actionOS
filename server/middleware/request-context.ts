import type { Request } from "express";

export interface RequestAuditContext {
  actorId: string | null;
  organizationId: string | null;
  facilityId: string | null;
  ipAddress: string | null;
  userAgent: string | null;
}

/**
 * Extracts normalized HTTP request telemetry for append-only audit logs.
 * WS-1B will populate `res.locals.authContext` from verified Clerk JWTs and
 * tenant membership lookups; until then we safely capture IP/UA and any
 * already-attached auth context without trusting unverified claims as authz.
 */
export function extractRequestAuditContext(req: Request): RequestAuditContext {
  const forwardedFor = req.headers["x-forwarded-for"];
  const firstForwardedIp =
    typeof forwardedFor === "string"
      ? forwardedFor.split(",")[0]?.trim() || null
      : Array.isArray(forwardedFor)
        ? forwardedFor[0]?.trim() || null
        : null;

  const ipAddress = firstForwardedIp || req.ip || req.socket?.remoteAddress || null;
  const rawUserAgent = req.headers["user-agent"];
  const userAgent = typeof rawUserAgent === "string" ? rawUserAgent : null;

  const locals = (req.res?.locals ?? {}) as Record<string, unknown>;
  const authContext = (locals.authContext ?? {}) as {
    actorId?: string;
    userId?: string;
    organizationId?: string;
    facilityId?: string | null;
  };

  return {
    actorId: authContext.actorId ?? authContext.userId ?? null,
    organizationId: authContext.organizationId ?? null,
    facilityId: authContext.facilityId ?? null,
    ipAddress,
    userAgent,
  };
}
