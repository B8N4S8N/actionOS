import crypto from "crypto";
import type Database from "better-sqlite3";
import { Router, type Request, type Response } from "express";
import {
  OperationalStoreError,
  resolveOperationalStore,
  type OperationalStore,
  type StoredHmisRow,
} from "../db/operational-store.js";
import { isDatabaseConnectionError } from "../db/postgres.js";
import { getAuthContext, type AuthGuards } from "../middleware/auth.js";
import { extractRequestAuditContext } from "../middleware/request-context.js";
import { validate } from "../middleware/validate.js";
import { createAuditService, type AuditService } from "../services/audit.js";
import { hasOrgWideClientOverride } from "../services/caseload.js";
import {
  containsClinicalHmisPhi,
  decryptLegacyCompatible,
  encryptField,
  isEncryptedEnvelope,
  isPhiEnabledAsync,
  PHI_DISABLED_MESSAGE,
  PhiCryptoError,
} from "../services/crypto.js";
import { createHmisPayloadSchema } from "../validation/clients-outreach.js";

function decryptHmisRow(row: StoredHmisRow) {
  const { plaintext: clientName, wasLegacy: legacyName } = decryptLegacyCompatible(
    row.client_name_hash,
    { decodeLegacyBase64: true }
  );
  const { plaintext: rawDataStr, wasLegacy: legacyData } = decryptLegacyCompatible(row.data_json);

  let parsedData: unknown = rawDataStr;
  if (typeof rawDataStr === "string") {
    try {
      parsedData = JSON.parse(rawDataStr);
    } catch {
      parsedData = rawDataStr;
    }
  }

  return {
    id: row.id,
    organization_id: row.organization_id,
    client_id: row.client_id ?? null,
    facility_id: row.facility_id ?? null,
    client_name: clientName,
    data_json: parsedData,
    encrypted: isEncryptedEnvelope(row.client_name_hash) && isEncryptedEnvelope(row.data_json),
    encryption_key_version:
      row.encryption_key_version ?? (legacyName || legacyData ? "legacy" : "v1"),
    created_by: row.created_by,
    created_at: row.created_at,
    updated_at: row.updated_at ?? row.created_at,
  };
}

function handleHmisError(res: Response, error: unknown, fallbackMessage: string): Response {
  if (error instanceof PhiCryptoError) {
    return res.status(error.status).json({
      error: error.message,
      code: error.code,
    });
  }
  if (error instanceof OperationalStoreError) {
    return res.status(error.status).json({
      error: error.message,
      code: error.code,
      ...(error.extra ?? {}),
    });
  }
  if (isDatabaseConnectionError(error)) {
    return res.status(503).json({
      error: "Database is temporarily unavailable. Please try again shortly.",
      code: "DATABASE_UNREACHABLE",
    });
  }
  console.error("[HMIS] Unexpected error:", error);
  return res.status(500).json({
    error: fallbackMessage,
    code: "HMIS_ERROR",
  });
}

export function createHmisRouter(
  storeOrDb: OperationalStore | Database.Database,
  guards: AuthGuards,
  explicitAuditService?: AuditService
): Router {
  const store = resolveOperationalStore(storeOrDb);
  const router = Router();
  const fallbackAuditService = store.sqliteDb
    ? createAuditService({ sqliteDb: store.sqliteDb })
    : null;

  const resolveAuditService = (req: Request): AuditService => {
    const svc =
      explicitAuditService ??
      (req.app?.locals?.auditService as AuditService | undefined) ??
      fallbackAuditService;
    if (!svc) {
      throw new Error("AuditService is required when running HMIS router on PostgreSQL.");
    }
    return svc;
  };

  const recordAudit = async (
    req: Request,
    event: {
      action: string;
      resourceType: string;
      resourceId?: string | null;
      facilityId?: string | null;
      metadata?: Record<string, unknown>;
    }
  ) => {
    const reqCtx = extractRequestAuditContext(req);
    const audit = resolveAuditService(req);
    await audit.record({
      actorId: reqCtx.actorId,
      organizationId: reqCtx.organizationId,
      facilityId: event.facilityId ?? reqCtx.facilityId,
      action: event.action,
      resourceType: event.resourceType,
      resourceId: event.resourceId ?? null,
      ipAddress: reqCtx.ipAddress,
      userAgent: reqCtx.userAgent,
      metadata: event.metadata ?? {},
    });
  };

  router.get(
    "/api/hmis",
    guards.requireAuth,
    guards.requireTenant,
    guards.requireCapability("hmis:read"),
    async (req, res) => {
      try {
        const authContext = getAuthContext(res);
        const orgWide = hasOrgWideClientOverride(authContext);
        const rawRecords = await store.listHmisRecords(authContext, orgWide);
        const records = rawRecords.map(decryptHmisRow);

        await recordAudit(req, {
          action: "PHI_READ",
          resourceType: "hmis_record",
          metadata: {
            operation: "list",
            scope: orgWide ? "org_wide" : "caseload",
            count: records.length,
          },
        });

        return res.json(records);
      } catch (error) {
        return handleHmisError(res, error, "Failed to load HMIS records.");
      }
    }
  );

  /**
   * Clinical HMIS export endpoint gated behind `PHI_BAA_ENABLED` (`DEC-06`)
   * with caseload scoping and mandatory audit logging.
   */
  router.get(
    "/api/hmis/export",
    guards.requireAuth,
    guards.requireTenant,
    guards.requireCapability("hmis:read"),
    async (req, res) => {
      try {
        const authContext = getAuthContext(res);
        if (!(await isPhiEnabledAsync(store, authContext.organizationId))) {
          await recordAudit(req, {
            action: "PHI_EXPORT_BLOCKED",
            resourceType: "hmis_export",
            metadata: { reason: "PHI_NOT_ENABLED" },
          });
          return res.status(403).json({
            error: PHI_DISABLED_MESSAGE,
            code: "PHI_NOT_ENABLED",
          });
        }

        const orgWide = hasOrgWideClientOverride(authContext);
        const rawRecords = await store.listHmisRecords(authContext, orgWide);
        const records = rawRecords.map(decryptHmisRow);

        await recordAudit(req, {
          action: "PHI_READ",
          resourceType: "hmis_export",
          metadata: {
            operation: "export",
            scope: orgWide ? "org_wide" : "caseload",
            count: records.length,
          },
        });

        return res.json({
          exportedAt: new Date().toISOString(),
          organizationId: authContext.organizationId,
          count: records.length,
          records,
        });
      } catch (error) {
        return handleHmisError(res, error, "Failed to export HMIS records.");
      }
    }
  );

  router.post(
    "/api/hmis",
    guards.requireAuth,
    guards.requireTenant,
    guards.requireCapability("hmis:write"),
    validate({ body: createHmisPayloadSchema }),
    async (req, res) => {
      try {
        const authContext = getAuthContext(res);
        const { client_name, client_id, facility_id, is_clinical, data_json } = req.body as {
          client_name: string;
          client_id?: string | null;
          facility_id?: string | null;
          is_clinical?: boolean;
          data_json: Record<string, unknown> | string;
        };

        if (client_id) {
          const access = await store.verifyClientCaseloadAccess(
            authContext,
            client_id,
            hasOrgWideClientOverride(authContext)
          );
          if (!access.ok) {
            if (access.code === "FORBIDDEN_CASELOAD") {
              await recordAudit(req, {
                action: "PHI_ACCESS_DENIED",
                resourceType: "hmis_record",
                resourceId: client_id,
                metadata: { reason: "FORBIDDEN_CASELOAD" },
              });
            }
            return res.status(access.status ?? 403).json({
              error: access.error,
              code: access.code,
            });
          }
        }

        const hasClinicalPhi = Boolean(is_clinical) || containsClinicalHmisPhi(data_json);
        if (hasClinicalPhi && !(await isPhiEnabledAsync(store, authContext.organizationId))) {
          await recordAudit(req, {
            action: "PHI_WRITE_BLOCKED",
            resourceType: "hmis_record",
            resourceId: client_id ?? null,
            metadata: { reason: "PHI_NOT_ENABLED" },
          });
          return res.status(403).json({
            error: PHI_DISABLED_MESSAGE,
            code: "PHI_NOT_ENABLED",
          });
        }

        const id = crypto.randomUUID();
        const serialized = typeof data_json === "string" ? data_json : JSON.stringify(data_json);

        // Real authenticated AES-256-GCM encryption replacing reversible Base64
        const encryptedClientName = encryptField(client_name);
        const encryptedDataJson = encryptField(serialized);

        await store.createHmisRecord({
          id,
          organizationId: authContext.organizationId,
          clientId: client_id ?? null,
          facilityId: facility_id ?? authContext.facilityId ?? null,
          clientNameHash: encryptedClientName,
          dataJson: encryptedDataJson,
          encryptionKeyVersion: "v1",
          createdBy: authContext.userId,
        });

        await recordAudit(req, {
          action: "PHI_WRITE",
          resourceType: "hmis_record",
          resourceId: id,
          facilityId: facility_id ?? authContext.facilityId ?? null,
          metadata: {
            clientId: client_id ?? null,
            encrypted: true,
            keyVersion: "v1",
          },
        });

        return res.json({
          success: true,
          id,
          encrypted: true,
          keyVersion: "v1",
        });
      } catch (error) {
        return handleHmisError(res, error, "Failed to save HMIS record.");
      }
    }
  );

  return router;
}
