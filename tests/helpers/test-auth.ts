import type Database from "better-sqlite3";
import type { Request } from "express";
import { DEFAULT_ORG_ID } from "../../server/db/sqlite.js";
import type { AuthVerifier, VerifiedClerkIdentity } from "../../server/middleware/auth.js";

/**
 * Creates a deterministic request verifier for unit/integration tests.
 * Extracts `Authorization: Bearer <token>` and maps it to a known identity.
 */
export function createTokenAuthVerifier(
  tokens: Record<string, VerifiedClerkIdentity>
): AuthVerifier {
  return async (req: Request): Promise<VerifiedClerkIdentity | null> => {
    const authHeader = req.headers.authorization;
    if (!authHeader || !authHeader.startsWith("Bearer ")) {
      return null;
    }
    const token = authHeader.slice("Bearer ".length).trim();
    return tokens[token] ?? null;
  };
}

export interface SeedUserOptions {
  id: string;
  email: string;
  firstName?: string;
  lastName?: string;
  status?: string;
  organizationId?: string;
  roleId?: string;
  locationId?: string;
}

export function seedUserWithAccess(
  db: Database.Database,
  opts: SeedUserOptions
): void {
  const organizationId = opts.organizationId ?? DEFAULT_ORG_ID;
  const locationId = opts.locationId ?? "loc1";

  db.prepare(
    "INSERT OR IGNORE INTO Organizations (id, name, slug, status) VALUES (?, ?, ?, ?)"
  ).run(organizationId, `Org ${organizationId.slice(0, 8)}`, `org-${organizationId.slice(0, 8)}`, "active");

  db.prepare(
    "INSERT OR IGNORE INTO Locations (id, organization_id, name, address, type) VALUES (?, ?, ?, ?, ?)"
  ).run(locationId, organizationId, `Location ${locationId}`, "100 Main St", "Shelter");

  db.prepare(
    "INSERT OR REPLACE INTO Users (id, organization_id, email, firstName, lastName, status) VALUES (?, ?, ?, ?, ?, ?)"
  ).run(
    opts.id,
    organizationId,
    opts.email.toLowerCase(),
    opts.firstName ?? "Test",
    opts.lastName ?? "User",
    opts.status ?? "Active"
  );

  if (opts.roleId) {
    db.prepare(
      "INSERT OR IGNORE INTO User_Access (user_id, role_id, location_id, organization_id) VALUES (?, ?, ?, ?)"
    ).run(opts.id, opts.roleId, locationId, organizationId);
  }
}
