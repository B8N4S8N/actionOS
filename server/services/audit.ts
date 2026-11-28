import crypto from "crypto";
import type Database from "better-sqlite3";
import { desc, eq } from "drizzle-orm";
import {
  isValidUuid,
  withTenantContext,
  type PostgresDb,
  type TenantCapableDb,
  type TenantTransactionLike,
} from "../db/postgres.js";
import { auditLogs } from "../db/schema.js";

export interface AuditEventInput {
  actorId?: string | null;
  organizationId?: string | null;
  facilityId?: string | null;
  resourceType?: string | null;
  resourceId?: string | null;
  action?: string | null;
  ipAddress?: string | null;
  userAgent?: string | null;
  metadata?: unknown;
}

export interface NormalizedAuditEvent {
  id: string;
  actorId: string;
  organizationId: string | null;
  facilityId: string | null;
  resourceType: string;
  resourceId: string | null;
  action: string;
  ipAddress: string | null;
  userAgent: string | null;
  metadata: Record<string, unknown>;
  createdAt: string;
}

export interface AuditListFilter {
  organizationId?: string;
  resourceType?: string;
  action?: string;
  limit?: number;
}

export interface AuditService {
  record(event: AuditEventInput): Promise<NormalizedAuditEvent>;
  list(filter?: AuditListFilter): Promise<NormalizedAuditEvent[]>;
}

export interface CreateAuditServiceOptions {
  sqliteDb?: Database.Database | null;
  postgresDb?: PostgresDb | null;
}

function normalizeString(value: unknown): string | null {
  if (typeof value !== "string") {
    return null;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function safeSerializeMetadata(raw: unknown): {
  metadata: Record<string, unknown>;
  serialized: string;
} {
  let obj: Record<string, unknown>;

  if (raw === null || raw === undefined) {
    obj = {};
  } else if (typeof raw === "string") {
    obj = raw.trim().length > 0 ? { message: raw } : {};
  } else if (typeof raw === "object" && !Array.isArray(raw)) {
    obj = { ...(raw as Record<string, unknown>) };
  } else {
    obj = { value: raw };
  }

  try {
    const serialized = JSON.stringify(obj);
    return {
      metadata: JSON.parse(serialized) as Record<string, unknown>,
      serialized,
    };
  } catch {
    const fallback = { _serializationError: true, summary: String(raw) };
    return {
      metadata: fallback,
      serialized: JSON.stringify(fallback),
    };
  }
}

export function normalizeAuditEvent(input?: AuditEventInput | null): NormalizedAuditEvent {
  const safeInput = input ?? {};
  const { metadata } = safeSerializeMetadata(safeInput.metadata);

  return {
    id: crypto.randomUUID(),
    actorId: normalizeString(safeInput.actorId) ?? "system",
    organizationId: normalizeString(safeInput.organizationId),
    facilityId: normalizeString(safeInput.facilityId),
    resourceType: normalizeString(safeInput.resourceType) ?? "unknown",
    resourceId: normalizeString(safeInput.resourceId),
    action: normalizeString(safeInput.action) ?? "UNSPECIFIED_ACTION",
    ipAddress: normalizeString(safeInput.ipAddress),
    userAgent: normalizeString(safeInput.userAgent),
    metadata,
    createdAt: new Date().toISOString(),
  };
}

interface SqliteAuditRow {
  id: string;
  actor_id: string | null;
  user_id: string | null;
  organization_id: string | null;
  facility_id: string | null;
  resource_type: string | null;
  resource: string | null;
  resource_id: string | null;
  action: string | null;
  ip_address: string | null;
  user_agent: string | null;
  metadata_json: string | null;
  timestamp: string | null;
}

function parseMetadataJson(raw: string | null): Record<string, unknown> {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : { value: parsed };
  } catch {
    return { raw };
  }
}

/**
 * Append-only audit service (`DATA-02`).
 *
 * Exposes only `record()` and `list()` — updates and deletes are intentionally
 * absent at the service layer and blocked by database triggers in both
 * PostgreSQL (`trg_audit_logs_immutable`) and SQLite (`trg_sqlite_audit_logs_no_*`).
 */
export function createAuditService(options: CreateAuditServiceOptions): AuditService {
  const { sqliteDb = null, postgresDb = null } = options;

  return {
    async record(input: AuditEventInput): Promise<NormalizedAuditEvent> {
      const normalized = normalizeAuditEvent(input);

      if (postgresDb) {
        const pgMetadata: Record<string, unknown> = { ...normalized.metadata };
        let pgOrgId: string | null = null;
        let pgFacilityId: string | null = null;

        if (normalized.organizationId) {
          if (isValidUuid(normalized.organizationId)) {
            pgOrgId = normalized.organizationId;
          } else {
            pgMetadata._rawOrganizationId = normalized.organizationId;
          }
        }

        if (normalized.facilityId) {
          if (isValidUuid(normalized.facilityId)) {
            pgFacilityId = normalized.facilityId;
          } else {
            pgMetadata._rawFacilityId = normalized.facilityId;
          }
        }

        const insertValues = {
          id: normalized.id,
          organizationId: pgOrgId,
          facilityId: pgFacilityId,
          actorId: normalized.actorId,
          resourceType: normalized.resourceType,
          resourceId: normalized.resourceId,
          action: normalized.action,
          ipAddress: normalized.ipAddress,
          userAgent: normalized.userAgent,
          metadata: pgMetadata,
        };

        if (pgOrgId) {
          await withTenantContext(
            pgOrgId,
            async (tx) => {
              await (tx as unknown as PostgresDb).insert(auditLogs).values(insertValues);
            },
            postgresDb as unknown as TenantCapableDb<TenantTransactionLike>
          );
        } else {
          await postgresDb.insert(auditLogs).values(insertValues);
        }
      }

      if (sqliteDb) {
        const serializedMetadata = JSON.stringify(normalized.metadata);
        sqliteDb
          .prepare(
            `INSERT INTO Audit_Logs (
              id, actor_id, user_id, organization_id, facility_id,
              action, resource_type, resource, resource_id,
              ip_address, user_agent, metadata_json, timestamp
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
          )
          .run(
            normalized.id,
            normalized.actorId,
            normalized.actorId,
            normalized.organizationId,
            normalized.facilityId,
            normalized.action,
            normalized.resourceType,
            normalized.resourceType,
            normalized.resourceId,
            normalized.ipAddress,
            normalized.userAgent,
            serializedMetadata,
            normalized.createdAt
          );
      }

      return normalized;
    },

    async list(filter: AuditListFilter = {}): Promise<NormalizedAuditEvent[]> {
      const limit = Math.min(Math.max(Number(filter.limit) || 100, 1), 500);

      if (postgresDb && filter.organizationId && isValidUuid(filter.organizationId)) {
        const orgId = filter.organizationId;
        const rows = await withTenantContext(
          orgId,
          async (tx) => {
            return (tx as unknown as PostgresDb)
              .select()
              .from(auditLogs)
              .where(eq(auditLogs.organizationId, orgId))
              .orderBy(desc(auditLogs.createdAt))
              .limit(limit);
          },
          postgresDb as unknown as TenantCapableDb<TenantTransactionLike>
        );

        return rows.map((row) => ({
          id: row.id,
          actorId: row.actorId,
          organizationId: row.organizationId,
          facilityId: row.facilityId,
          resourceType: row.resourceType,
          resourceId: row.resourceId,
          action: row.action,
          ipAddress: row.ipAddress,
          userAgent: row.userAgent,
          metadata: (row.metadata as Record<string, unknown>) ?? {},
          createdAt: row.createdAt.toISOString(),
        }));
      }

      if (sqliteDb) {
        const conditions: string[] = [];
        const params: unknown[] = [];

        if (filter.organizationId) {
          conditions.push("organization_id = ?");
          params.push(filter.organizationId);
        }
        if (filter.resourceType) {
          conditions.push("resource_type = ?");
          params.push(filter.resourceType);
        }
        if (filter.action) {
          conditions.push("action = ?");
          params.push(filter.action);
        }

        let query = "SELECT * FROM Audit_Logs";
        if (conditions.length > 0) {
          query += " WHERE " + conditions.join(" AND ");
        }
        query += " ORDER BY timestamp DESC LIMIT ?";
        params.push(limit);

        const rows = sqliteDb.prepare(query).all(...params) as SqliteAuditRow[];
        return rows.map((row) => ({
          id: row.id,
          actorId: row.actor_id ?? row.user_id ?? "system",
          organizationId: row.organization_id,
          facilityId: row.facility_id,
          resourceType: row.resource_type ?? row.resource ?? "unknown",
          resourceId: row.resource_id,
          action: row.action ?? "UNSPECIFIED_ACTION",
          ipAddress: row.ip_address,
          userAgent: row.user_agent,
          metadata: parseMetadataJson(row.metadata_json),
          createdAt: row.timestamp ?? new Date(0).toISOString(),
        }));
      }

      return [];
    },
  };
}

/**
 * Convenience helper for one-off structured audit writes.
 */
export async function logAuditEvent(
  service: AuditService,
  event: AuditEventInput
): Promise<NormalizedAuditEvent> {
  return service.record(event);
}
