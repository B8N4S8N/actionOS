import crypto from "crypto";
import type Database from "better-sqlite3";
import { Router, type Request, type Response } from "express";
import {
  OperationalStoreError,
  resolveOperationalStore,
  type OperationalStore,
  type UpdateClientFields,
} from "../db/operational-store.js";
import { isDatabaseConnectionError } from "../db/postgres.js";
import { getAuthContext, type AuthGuards } from "../middleware/auth.js";
import { extractRequestAuditContext } from "../middleware/request-context.js";
import { validate } from "../middleware/validate.js";
import { createAuditService, type AuditService } from "../services/audit.js";
import {
  decryptClientRecord,
  formatMinimalClientLookupRow,
  hasOrgWideClientOverride,
} from "../services/caseload.js";
import {
  decryptLegacyCompatible,
  encryptField,
  encryptNullable,
  findPresentClientPhiFields,
  getPhiGateStatusAsync,
  isPhiEnabledAsync,
  PHI_DISABLED_MESSAGE,
  PhiCryptoError,
  SENSITIVE_CLIENT_PHI_FIELDS,
} from "../services/crypto.js";
import {
  assignCaseloadSchema,
  clientListQuerySchema,
  clientLookupQuerySchema,
  createCaseNotePayloadSchema,
  createClientPayloadSchema,
  updateClientPayloadSchema,
} from "../validation/clients-outreach.js";
import { assignClientSchema, idParamSchema } from "../validation/schemas.js";

function handleRouteCryptoError(res: Response, error: unknown, fallbackMessage: string): Response {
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
  console.error("[Clients] Unexpected error:", error);
  return res.status(500).json({
    error: fallbackMessage,
    code: "CLIENT_ERROR",
  });
}

export function createClientsRouter(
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
      throw new Error("AuditService is required when running clients router on PostgreSQL.");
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

  /**
   * Returns current PHI pilot compliance gate status for the caller's organization (`DEC-06`).
   */
  router.get(
    "/api/clients/phi-status",
    guards.requireAuth,
    guards.requireTenant,
    guards.requireCapability("client:read"),
    async (_req, res) => {
      try {
        const authContext = getAuthContext(res);
        const status = await getPhiGateStatusAsync(store, authContext.organizationId);
        return res.json(status);
      } catch (error) {
        return handleRouteCryptoError(res, error, "Failed to load PHI status.");
      }
    }
  );

  /**
   * Permission-gated minimal org-wide intake lookup (`DEC-09`).
   * Returns ONLY non-PHI minimal matching fields (`id`, `display_name`,
   * `initials`, `status`, `facility_id`, `facility_name`, `assigned_to_me`)
   * so intake staff can avoid duplicate client creation without exposing
   * medical history, contact info, or case notes.
   */
  router.get(
    "/api/clients/lookup",
    guards.requireAuth,
    guards.requireTenant,
    guards.requireCapability("client:read"),
    validate({ query: clientLookupQuerySchema }),
    async (req, res) => {
      try {
        const authContext = getAuthContext(res);
        const query = (res.locals.validatedQuery ?? {}) as {
          q?: string;
          facility_id?: string;
          limit?: number;
        };
        const q = (query.q ?? "").trim();
        const limit = Math.min(Math.max(Number(query.limit) || 25, 1), 50);

        const rows = await store.lookupClientsMinimal(authContext, {
          query: q || undefined,
          facilityId: query.facility_id ?? null,
          limit,
        });

        const minimalResults = rows.map(formatMinimalClientLookupRow);

        await recordAudit(req, {
          action: "CLIENT_INTAKE_LOOKUP",
          resourceType: "client_lookup",
          metadata: {
            queryLength: q.length,
            facilityFilter: query.facility_id ?? null,
            resultCount: minimalResults.length,
          },
        });

        return res.json(minimalResults);
      } catch (error) {
        return handleRouteCryptoError(res, error, "Failed to perform intake lookup.");
      }
    }
  );

  /**
   * Caseload-scoped client list (`DEC-09`).
   * Case managers and outreach workers only see clients assigned to their
   * active caseload unless they hold an org-wide override (`admin`/`director`).
   */
  router.get(
    "/api/clients",
    guards.requireAuth,
    guards.requireTenant,
    guards.requireCapability("client:read"),
    validate({ query: clientListQuerySchema }),
    async (req, res) => {
      try {
        const authContext = getAuthContext(res);
        const query = (res.locals.validatedQuery ?? {}) as {
          search?: string;
          facility_id?: string;
        };
        const orgWide = hasOrgWideClientOverride(authContext);

        const rawClients = await store.listClients(authContext, orgWide, {
          search: query.search,
          facilityId: query.facility_id ?? null,
        });

        const clients = rawClients.map((row) => decryptClientRecord(row));

        await recordAudit(req, {
          action: "PHI_READ",
          resourceType: "client",
          metadata: {
            operation: "list",
            scope: orgWide ? "org_wide" : "caseload",
            count: clients.length,
            clientIds: clients.slice(0, 50).map((c) => c.id),
          },
        });

        return res.json(clients);
      } catch (error) {
        return handleRouteCryptoError(res, error, "Failed to load clients.");
      }
    }
  );

  /**
   * Caseload-scoped single client detail read with mandatory PHI_READ audit log.
   */
  router.get(
    "/api/clients/:id",
    guards.requireAuth,
    guards.requireTenant,
    guards.requireCapability("client:read"),
    validate({ params: idParamSchema }),
    async (req, res) => {
      try {
        const authContext = getAuthContext(res);
        const orgWide = hasOrgWideClientOverride(authContext);
        const access = await store.verifyClientCaseloadAccess(
          authContext,
          req.params.id,
          orgWide
        );

        if (!access.ok || !access.client) {
          if (access.code === "FORBIDDEN_CASELOAD") {
            await recordAudit(req, {
              action: "PHI_ACCESS_DENIED",
              resourceType: "client",
              resourceId: req.params.id,
              metadata: { reason: "FORBIDDEN_CASELOAD" },
            });
          }
          return res.status(access.status ?? 403).json({
            error: access.error,
            code: access.code,
          });
        }

        const extra = await store.getClientDetailExtra(
          authContext.organizationId,
          req.params.id,
          access.client.primary_facility_id ?? null
        );

        const decrypted = decryptClientRecord({
          ...access.client,
          room_number: extra.room_number,
          location_name: extra.location_name,
          facility_id: extra.facility_id,
          assignments: extra.assignments,
        });

        await recordAudit(req, {
          action: "PHI_READ",
          resourceType: "client",
          resourceId: access.client.id,
          metadata: {
            operation: "detail",
            scope: orgWide ? "org_wide" : "caseload",
          },
        });

        return res.json(decrypted);
      } catch (error) {
        return handleRouteCryptoError(res, error, "Failed to read client record.");
      }
    }
  );

  /**
   * Creates a client record, enforcing the non-PHI pilot gate (`DEC-06`),
   * AES-256-GCM encryption for all sensitive PHI fields, automatic caseload
   * assignment to the creator/designated case manager (`DEC-09`), and audit logging.
   */
  router.post(
    "/api/clients",
    guards.requireAuth,
    guards.requireTenant,
    guards.requireCapability("client:write"),
    validate({ body: createClientPayloadSchema }),
    async (req, res) => {
      try {
        const authContext = getAuthContext(res);
        const body = req.body as Record<string, unknown>;
        const phiFields = findPresentClientPhiFields(body);

        if (phiFields.length > 0 && !(await isPhiEnabledAsync(store, authContext.organizationId))) {
          await recordAudit(req, {
            action: "PHI_WRITE_BLOCKED",
            resourceType: "client",
            metadata: {
              operation: "create",
              blockedFields: phiFields,
              reason: "PHI_NOT_ENABLED",
            },
          });
          return res.status(403).json({
            error: PHI_DISABLED_MESSAGE,
            code: "PHI_NOT_ENABLED",
            blockedFields: phiFields,
          });
        }

        const primaryFacilityId =
          (typeof body.primary_facility_id === "string" && body.primary_facility_id.trim()) ||
          authContext.facilityId ||
          null;

        if (typeof body.primary_facility_id === "string" && body.primary_facility_id.trim()) {
          const facilityCheck = await store.verifyFacilityAccess(
            authContext,
            body.primary_facility_id
          );
          if (!facilityCheck.ok) {
            return res.status(facilityCheck.status ?? 403).json({
              error: facilityCheck.error,
              code: facilityCheck.code,
            });
          }
        }

        let assignedCaseManagerId = authContext.userId;
        if (
          typeof body.assigned_case_manager_id === "string" &&
          body.assigned_case_manager_id.trim() &&
          hasOrgWideClientOverride(authContext)
        ) {
          const targetStaff = await store.getOrganizationUserById(
            authContext.organizationId,
            body.assigned_case_manager_id.trim()
          );
          if (!targetStaff.exists || !targetStaff.inOrganization || !targetStaff.user) {
            return res.status(404).json({
              error: "Assigned case manager was not found in this organization.",
              code: "STAFF_NOT_FOUND",
            });
          }
          assignedCaseManagerId = targetStaff.user.id;
        }

        const id = crypto.randomUUID();
        const emailVal =
          typeof body.email === "string" && body.email.trim().length > 0 ? body.email.trim() : null;

        await store.createClient({
          id,
          organizationId: authContext.organizationId,
          firstName: body.firstName as string,
          lastName: body.lastName as string,
          animalInfo: (body.animal_info as string | null) || null,
          summary: encryptNullable(body.summary as string | null),
          dob: encryptNullable(body.dob as string | null),
          gender: (body.gender as string | null) || null,
          identity: (body.identity as string | null) || null,
          phone: encryptNullable(body.phone as string | null),
          email: encryptNullable(emailVal),
          medicalIssues: encryptNullable(body.medical_issues as string | null),
          addictions: encryptNullable(body.addictions as string | null),
          medications: encryptNullable(body.medications as string | null),
          hmisId: encryptNullable(body.hmis_id as string | null),
          imageUrl: (body.image_url as string | null) || null,
          roiStatus: (body.roi_status as string | null) || "None",
          tags: (body.tags as string | null) || null,
          assignedCaseManagerId,
          primaryFacilityId,
          status: (body.status as string | null) || "active",
          assignedBy: authContext.userId,
        });

        await recordAudit(req, {
          action: "PHI_WRITE",
          resourceType: "client",
          resourceId: id,
          facilityId: primaryFacilityId,
          metadata: {
            operation: "create",
            phiFieldsWritten: phiFields,
            encrypted: phiFields.length > 0,
            assignedCaseManagerId,
          },
        });

        return res.json({
          success: true,
          id,
          assigned_case_manager_id: assignedCaseManagerId,
        });
      } catch (error) {
        return handleRouteCryptoError(res, error, "Failed to create client record.");
      }
    }
  );

  /**
   * Updates a client record within caseload/tenant bounds with AES-256-GCM encryption
   * and PHI pilot gate enforcement.
   */
  router.put(
    "/api/clients/:id",
    guards.requireAuth,
    guards.requireTenant,
    guards.requireCapability("client:write"),
    validate({ params: idParamSchema, body: updateClientPayloadSchema }),
    async (req, res) => {
      try {
        const authContext = getAuthContext(res);
        const access = await store.verifyClientCaseloadAccess(
          authContext,
          req.params.id,
          hasOrgWideClientOverride(authContext)
        );

        if (!access.ok || !access.client) {
          if (access.code === "FORBIDDEN_CASELOAD") {
            await recordAudit(req, {
              action: "PHI_ACCESS_DENIED",
              resourceType: "client",
              resourceId: req.params.id,
              metadata: { reason: "FORBIDDEN_CASELOAD", operation: "update" },
            });
          }
          return res.status(access.status ?? 403).json({
            error: access.error,
            code: access.code,
          });
        }

        const body = req.body as Record<string, unknown>;
        const phiFields = findPresentClientPhiFields(body);

        if (phiFields.length > 0 && !(await isPhiEnabledAsync(store, authContext.organizationId))) {
          await recordAudit(req, {
            action: "PHI_WRITE_BLOCKED",
            resourceType: "client",
            resourceId: req.params.id,
            metadata: {
              operation: "update",
              blockedFields: phiFields,
              reason: "PHI_NOT_ENABLED",
            },
          });
          return res.status(403).json({
            error: PHI_DISABLED_MESSAGE,
            code: "PHI_NOT_ENABLED",
            blockedFields: phiFields,
          });
        }

        const plainColumns = [
          "firstName",
          "lastName",
          "animal_info",
          "gender",
          "identity",
          "image_url",
          "roi_status",
          "status",
        ] as const;

        const patch: UpdateClientFields = {};
        const updatedFields: string[] = [];

        for (const col of plainColumns) {
          if (body[col] !== undefined) {
            (patch as Record<string, unknown>)[col] = body[col] === "" ? null : body[col];
            updatedFields.push(col);
          }
        }

        for (const col of SENSITIVE_CLIENT_PHI_FIELDS) {
          if (body[col] !== undefined) {
            (patch as Record<string, unknown>)[col] = encryptNullable(body[col] as string | null);
            updatedFields.push(col);
          }
        }

        if (updatedFields.length > 0) {
          await store.updateClient(authContext.organizationId, req.params.id, patch);
        }

        await recordAudit(req, {
          action: "PHI_WRITE",
          resourceType: "client",
          resourceId: req.params.id,
          metadata: {
            operation: "update",
            updatedFields,
            phiFieldsWritten: phiFields,
          },
        });

        return res.json({ success: true, id: req.params.id });
      } catch (error) {
        return handleRouteCryptoError(res, error, "Failed to update client record.");
      }
    }
  );

  /**
   * Assigns or transfers a client to a case manager's caseload (`Case_Assignments`).
   */
  router.post(
    "/api/clients/:id/caseload",
    guards.requireAuth,
    guards.requireTenant,
    guards.requireCapability("client:write"),
    validate({ params: idParamSchema, body: assignCaseloadSchema }),
    async (req, res) => {
      try {
        const authContext = getAuthContext(res);
        const access = await store.verifyClientCaseloadAccess(
          authContext,
          req.params.id,
          hasOrgWideClientOverride(authContext)
        );

        if (!access.ok || !access.client) {
          if (access.code === "FORBIDDEN_CASELOAD") {
            await recordAudit(req, {
              action: "PHI_ACCESS_DENIED",
              resourceType: "client",
              resourceId: req.params.id,
              metadata: { reason: "FORBIDDEN_CASELOAD", operation: "caseload_assign" },
            });
          }
          return res.status(access.status ?? 403).json({
            error: access.error,
            code: access.code,
          });
        }

        const { staff_user_id, role_in_case, facility_id, replace_primary } = req.body as {
          staff_user_id: string;
          role_in_case: string;
          facility_id?: string | null;
          replace_primary: boolean;
        };

        const targetStaff = await store.getOrganizationUserById(
          authContext.organizationId,
          staff_user_id
        );

        if (!targetStaff.exists || !targetStaff.inOrganization) {
          return res.status(404).json({
            error: "Target staff user not found in this organization.",
            code: "STAFF_NOT_FOUND",
          });
        }

        const assignmentId = await store.assignClientToCaseload({
          organizationId: authContext.organizationId,
          clientId: req.params.id,
          staffUserId: staff_user_id,
          facilityId: facility_id ?? null,
          roleInCase: role_in_case,
          assignedBy: authContext.userId,
          replacePrimary: replace_primary,
        });

        await recordAudit(req, {
          action: "CASELOAD_ASSIGNED",
          resourceType: "client",
          resourceId: req.params.id,
          facilityId: facility_id ?? null,
          metadata: {
            assignmentId,
            staffUserId: staff_user_id,
            roleInCase: role_in_case,
            replacePrimary: replace_primary,
          },
        });

        return res.json({
          success: true,
          assignment_id: assignmentId,
          client_id: req.params.id,
          staff_user_id,
        });
      } catch (error) {
        return handleRouteCryptoError(res, error, "Failed to update caseload assignment.");
      }
    }
  );

  router.post(
    "/api/clients/:id/assign",
    guards.requireAuth,
    guards.requireTenant,
    guards.requireCapability("client:write"),
    validate({ params: idParamSchema, body: assignClientSchema }),
    async (req, res) => {
      try {
        const authContext = getAuthContext(res);
        const { location_id, room_id } = req.body as {
          location_id?: string | null;
          room_id?: string | null;
        };
        const client_id = req.params.id;

        const access = await store.verifyClientCaseloadAccess(
          authContext,
          client_id,
          hasOrgWideClientOverride(authContext)
        );
        if (!access.ok || !access.client) {
          if (access.code === "FORBIDDEN_CASELOAD") {
            await recordAudit(req, {
              action: "PHI_ACCESS_DENIED",
              resourceType: "client",
              resourceId: client_id,
              metadata: { reason: "FORBIDDEN_CASELOAD", operation: "assign_room" },
            });
          }
          return res.status(access.status ?? 403).json({
            error: access.error,
            code: access.code,
          });
        }

        await store.assignClientRoom({
          authContext,
          organizationId: authContext.organizationId,
          clientId: client_id,
          locationId: location_id ?? null,
          roomId: room_id ?? null,
        });

        await recordAudit(req, {
          action: "PHI_WRITE",
          resourceType: "client",
          resourceId: client_id,
          facilityId: location_id ?? null,
          metadata: {
            operation: "assign_room",
            location_id: location_id ?? null,
            room_id: room_id ?? null,
          },
        });

        return res.json({ success: true });
      } catch (error) {
        return handleRouteCryptoError(res, error, "Failed to assign client room.");
      }
    }
  );

  router.get(
    "/api/clients/:id/notes",
    guards.requireAuth,
    guards.requireTenant,
    guards.requireCapability("client:read"),
    validate({ params: idParamSchema }),
    async (req, res) => {
      try {
        const authContext = getAuthContext(res);
        const access = await store.verifyClientCaseloadAccess(
          authContext,
          req.params.id,
          hasOrgWideClientOverride(authContext)
        );

        if (!access.ok || !access.client) {
          if (access.code === "FORBIDDEN_CASELOAD") {
            await recordAudit(req, {
              action: "PHI_ACCESS_DENIED",
              resourceType: "case_note",
              resourceId: req.params.id,
              metadata: { reason: "FORBIDDEN_CASELOAD" },
            });
          }
          return res.status(access.status ?? 403).json({
            error: access.error,
            code: access.code,
          });
        }

        const rawNotes = await store.listClientNotes(authContext.organizationId, req.params.id);

        const notes = rawNotes.map((row) => ({
          ...row,
          note:
            typeof row.note === "string"
              ? (decryptLegacyCompatible(row.note).plaintext ?? "")
              : "",
        }));

        await recordAudit(req, {
          action: "PHI_READ",
          resourceType: "case_note",
          resourceId: req.params.id,
          metadata: {
            operation: "list_notes",
            count: notes.length,
          },
        });

        return res.json(notes);
      } catch (error) {
        return handleRouteCryptoError(res, error, "Failed to read case notes.");
      }
    }
  );

  router.post(
    "/api/clients/:id/notes",
    guards.requireAuth,
    guards.requireTenant,
    guards.requireCapability("client:write"),
    validate({ params: idParamSchema, body: createCaseNotePayloadSchema }),
    async (req, res) => {
      try {
        const authContext = getAuthContext(res);
        const { note, contains_phi } = req.body as {
          note: string;
          contains_phi?: boolean;
        };
        const client_id = req.params.id;

        const access = await store.verifyClientCaseloadAccess(
          authContext,
          client_id,
          hasOrgWideClientOverride(authContext)
        );
        if (!access.ok || !access.client) {
          if (access.code === "FORBIDDEN_CASELOAD") {
            await recordAudit(req, {
              action: "PHI_ACCESS_DENIED",
              resourceType: "case_note",
              resourceId: client_id,
              metadata: { reason: "FORBIDDEN_CASELOAD", operation: "write_note" },
            });
          }
          return res.status(access.status ?? 403).json({
            error: access.error,
            code: access.code,
          });
        }

        if (contains_phi && !(await isPhiEnabledAsync(store, authContext.organizationId))) {
          await recordAudit(req, {
            action: "PHI_WRITE_BLOCKED",
            resourceType: "case_note",
            resourceId: client_id,
            metadata: { reason: "PHI_NOT_ENABLED" },
          });
          return res.status(403).json({
            error: PHI_DISABLED_MESSAGE,
            code: "PHI_NOT_ENABLED",
          });
        }

        const id = crypto.randomUUID();
        const encryptedNote = encryptField(note);

        await store.createClientNote({
          id,
          organizationId: authContext.organizationId,
          clientId: client_id,
          facilityId: access.client.primary_facility_id ?? authContext.facilityId ?? null,
          authorId: authContext.userId,
          noteEncrypted: encryptedNote,
        });

        await recordAudit(req, {
          action: "PHI_WRITE",
          resourceType: "case_note",
          resourceId: id,
          metadata: {
            clientId: client_id,
            encrypted: true,
          },
        });

        return res.json({ success: true, id, encrypted: true });
      } catch (error) {
        return handleRouteCryptoError(res, error, "Failed to save case note.");
      }
    }
  );

  return router;
}
