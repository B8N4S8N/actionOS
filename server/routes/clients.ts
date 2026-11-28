import crypto from "crypto";
import type Database from "better-sqlite3";
import { Router, type Request, type Response } from "express";
import {
  getAuthContext,
  verifyFacilityAccess,
  type AuthGuards,
} from "../middleware/auth.js";
import { extractRequestAuditContext } from "../middleware/request-context.js";
import { validate } from "../middleware/validate.js";
import { createAuditService, type AuditService } from "../services/audit.js";
import {
  assignClientToCaseload,
  decryptClientRecord,
  ensureCaseloadSchema,
  formatMinimalClientLookupRow,
  hasOrgWideClientOverride,
  verifyClientCaseloadAccess,
} from "../services/caseload.js";
import {
  decryptLegacyCompatible,
  encryptField,
  encryptNullable,
  findPresentClientPhiFields,
  getPhiGateStatus,
  isPhiEnabled,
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
  console.error("[Clients] Unexpected error:", error);
  return res.status(500).json({
    error: fallbackMessage,
    code: "CLIENT_ERROR",
  });
}

export function createClientsRouter(
  db: Database.Database,
  guards: AuthGuards,
  explicitAuditService?: AuditService
): Router {
  const router = Router();
  ensureCaseloadSchema(db);
  const fallbackAuditService = createAuditService({ sqliteDb: db });

  const resolveAuditService = (req: Request): AuditService =>
    explicitAuditService ??
    (req.app?.locals?.auditService as AuditService | undefined) ??
    fallbackAuditService;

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
    (_req, res) => {
      const authContext = getAuthContext(res);
      const status = getPhiGateStatus(db, authContext.organizationId);
      return res.json(status);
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

        const conditions: string[] = ["c.organization_id = ?"];
        const params: unknown[] = [
          authContext.organizationId,
          authContext.userId,
          authContext.userId,
          authContext.organizationId,
          authContext.organizationId,
        ];

        if (q) {
          conditions.push(
            "(LOWER(c.firstName) LIKE ? OR LOWER(c.lastName) LIKE ? OR LOWER(c.firstName || ' ' || c.lastName) LIKE ?)"
          );
          const pattern = `%${q.toLowerCase()}%`;
          params.push(pattern, pattern, pattern);
        }

        if (query.facility_id) {
          conditions.push("COALESCE(cr.location_id, c.primary_facility_id) = ?");
          params.push(query.facility_id);
        }

        params.push(limit);

        const rows = db
          .prepare(
            `
            SELECT
              c.id,
              c.firstName,
              c.lastName,
              COALESCE(c.status, 'active') as status,
              COALESCE(cr.location_id, c.primary_facility_id) as facility_id,
              l.name as facility_name,
              CASE
                WHEN c.assigned_case_manager_id = ? OR EXISTS (
                  SELECT 1 FROM Case_Assignments ca
                  WHERE ca.client_id = c.id
                    AND ca.organization_id = c.organization_id
                    AND ca.staff_user_id = ?
                    AND ca.active = 1
                ) THEN 1
                ELSE 0
              END as assigned_to_me
            FROM Clients c
            LEFT JOIN Client_Roster cr
              ON c.id = cr.client_id AND cr.check_out_date IS NULL AND cr.organization_id = ?
            LEFT JOIN Locations l
              ON COALESCE(cr.location_id, c.primary_facility_id) = l.id AND l.organization_id = ?
            WHERE ${conditions.join(" AND ")}
            ORDER BY c.created_at DESC
            LIMIT ?
          `
          )
          .all(...params) as Array<{
          id: string;
          firstName: string;
          lastName: string;
          status: string | null;
          facility_id: string | null;
          facility_name: string | null;
          assigned_to_me: number;
        }>;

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

        const conditions: string[] = ["c.organization_id = ?"];
        const params: unknown[] = [authContext.organizationId, authContext.organizationId];

        if (!orgWide) {
          conditions.push(
            `(c.assigned_case_manager_id = ? OR EXISTS (
              SELECT 1 FROM Case_Assignments ca
              WHERE ca.client_id = c.id
                AND ca.organization_id = c.organization_id
                AND ca.staff_user_id = ?
                AND ca.active = 1
            ))`
          );
          params.push(authContext.userId, authContext.userId);
        }

        if (query.search && query.search.trim().length > 0) {
          const pattern = `%${query.search.trim().toLowerCase()}%`;
          conditions.push(
            "(LOWER(c.firstName) LIKE ? OR LOWER(c.lastName) LIKE ? OR LOWER(c.firstName || ' ' || c.lastName) LIKE ?)"
          );
          params.push(pattern, pattern, pattern);
        }

        if (query.facility_id && query.facility_id.trim().length > 0) {
          conditions.push("COALESCE(cr.location_id, c.primary_facility_id) = ?");
          params.push(query.facility_id.trim());
        }

        const rawClients = db
          .prepare(
            `
            SELECT
              c.*,
              r.room_number,
              l.name as location_name,
              COALESCE(cr.location_id, c.primary_facility_id) as facility_id
            FROM Clients c
            LEFT JOIN Client_Roster cr
              ON c.id = cr.client_id AND cr.check_out_date IS NULL AND cr.organization_id = ?
            LEFT JOIN Rooms r ON cr.room_id = r.id
            LEFT JOIN Locations l ON COALESCE(cr.location_id, c.primary_facility_id) = l.id
            WHERE ${conditions.join(" AND ")}
            ORDER BY c.created_at DESC
          `
          )
          .all(...params) as Array<Record<string, unknown>>;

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
        const access = verifyClientCaseloadAccess(db, authContext, req.params.id);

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

        const roster = db
          .prepare(
            `
            SELECT cr.location_id, r.room_number, l.name as location_name
            FROM Client_Roster cr
            LEFT JOIN Rooms r ON cr.room_id = r.id
            LEFT JOIN Locations l ON cr.location_id = l.id
            WHERE cr.client_id = ? AND cr.organization_id = ? AND cr.check_out_date IS NULL
            LIMIT 1
          `
          )
          .get(req.params.id, authContext.organizationId) as
          | { location_id?: string | null; room_number?: string | null; location_name?: string | null }
          | undefined;

        const assignments = db
          .prepare(
            `
            SELECT ca.id, ca.staff_user_id, ca.role_in_case, ca.facility_id, ca.assigned_at,
                   u.firstName, u.lastName, u.email
            FROM Case_Assignments ca
            LEFT JOIN Users u ON ca.staff_user_id = u.id
            WHERE ca.client_id = ? AND ca.organization_id = ? AND ca.active = 1
            ORDER BY ca.assigned_at ASC
          `
          )
          .all(req.params.id, authContext.organizationId);

        const decrypted = decryptClientRecord({
          ...access.client,
          room_number: roster?.room_number ?? null,
          location_name: roster?.location_name ?? null,
          facility_id: roster?.location_id ?? access.client.primary_facility_id ?? null,
          assignments,
        });

        await recordAudit(req, {
          action: "PHI_READ",
          resourceType: "client",
          resourceId: access.client.id,
          metadata: {
            operation: "detail",
            scope: hasOrgWideClientOverride(authContext) ? "org_wide" : "caseload",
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

        if (phiFields.length > 0 && !isPhiEnabled(db, authContext.organizationId)) {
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
          const facilityCheck = verifyFacilityAccess(db, authContext, body.primary_facility_id);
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
          const targetStaff = db
            .prepare("SELECT id FROM Users WHERE id = ? AND organization_id = ?")
            .get(body.assigned_case_manager_id.trim(), authContext.organizationId) as
            | { id: string }
            | undefined;
          if (!targetStaff) {
            return res.status(404).json({
              error: "Assigned case manager was not found in this organization.",
              code: "STAFF_NOT_FOUND",
            });
          }
          assignedCaseManagerId = targetStaff.id;
        }

        const id = crypto.randomUUID();
        const emailVal =
          typeof body.email === "string" && body.email.trim().length > 0 ? body.email.trim() : null;

        db.prepare(
          `
          INSERT INTO Clients (
            id, organization_id, firstName, lastName, animal_info, summary,
            dob, gender, identity, phone, email, medical_issues,
            addictions, medications, hmis_id, image_url, roi_status,
            assigned_case_manager_id, primary_facility_id, status
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `
        ).run(
          id,
          authContext.organizationId,
          body.firstName as string,
          body.lastName as string,
          (body.animal_info as string | null) || null,
          encryptNullable(body.summary as string | null),
          encryptNullable(body.dob as string | null),
          (body.gender as string | null) || null,
          (body.identity as string | null) || null,
          encryptNullable(body.phone as string | null),
          encryptNullable(emailVal),
          encryptNullable(body.medical_issues as string | null),
          encryptNullable(body.addictions as string | null),
          encryptNullable(body.medications as string | null),
          encryptNullable(body.hmis_id as string | null),
          (body.image_url as string | null) || null,
          (body.roi_status as string | null) || "None",
          assignedCaseManagerId,
          primaryFacilityId,
          (body.status as string | null) || "active"
        );

        assignClientToCaseload(db, {
          organizationId: authContext.organizationId,
          clientId: id,
          staffUserId: assignedCaseManagerId,
          facilityId: primaryFacilityId,
          roleInCase: "primary",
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
        const access = verifyClientCaseloadAccess(db, authContext, req.params.id);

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

        if (phiFields.length > 0 && !isPhiEnabled(db, authContext.organizationId)) {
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

        const updates: string[] = [];
        const params: unknown[] = [];
        const updatedFields: string[] = [];

        for (const col of plainColumns) {
          if (body[col] !== undefined) {
            updates.push(`${col} = ?`);
            params.push(body[col] === "" ? null : body[col]);
            updatedFields.push(col);
          }
        }

        for (const col of SENSITIVE_CLIENT_PHI_FIELDS) {
          if (body[col] !== undefined) {
            updates.push(`${col} = ?`);
            params.push(encryptNullable(body[col] as string | null));
            updatedFields.push(col);
          }
        }

        if (updates.length > 0) {
          params.push(req.params.id, authContext.organizationId);
          db.prepare(
            `UPDATE Clients SET ${updates.join(", ")} WHERE id = ? AND organization_id = ?`
          ).run(...params);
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
        const access = verifyClientCaseloadAccess(db, authContext, req.params.id);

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

        const targetStaff = db
          .prepare("SELECT id FROM Users WHERE id = ? AND organization_id = ?")
          .get(staff_user_id, authContext.organizationId) as { id: string } | undefined;

        if (!targetStaff) {
          return res.status(404).json({
            error: "Target staff user not found in this organization.",
            code: "STAFF_NOT_FOUND",
          });
        }

        const assignmentId = assignClientToCaseload(db, {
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

        const access = verifyClientCaseloadAccess(db, authContext, client_id);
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

        if (location_id) {
          const facilityCheck = verifyFacilityAccess(db, authContext, location_id);
          if (!facilityCheck.ok) {
            return res.status(facilityCheck.status ?? 403).json({
              error: facilityCheck.error,
              code: facilityCheck.code,
            });
          }
        }

        if (room_id) {
          const room = db
            .prepare("SELECT id, organization_id, location_id FROM Rooms WHERE id = ?")
            .get(room_id) as
            | { id: string; organization_id: string; location_id: string }
            | undefined;
          if (!room) {
            return res.status(404).json({ error: "Room not found", code: "NOT_FOUND" });
          }
          if (room.organization_id !== authContext.organizationId) {
            return res.status(403).json({
              error: "Access denied: room belongs to a different organization.",
              code: "FORBIDDEN_TENANT",
            });
          }
          if (location_id && room.location_id !== location_id) {
            return res.status(400).json({
              error: "Room does not belong to the specified facility.",
              code: "VALIDATION_ERROR",
            });
          }
        }

        const id = crypto.randomUUID();

        db.prepare(
          "UPDATE Client_Roster SET check_out_date = CURRENT_TIMESTAMP WHERE client_id = ? AND organization_id = ? AND check_out_date IS NULL"
        ).run(client_id, authContext.organizationId);

        if (location_id && room_id) {
          db.prepare(
            "INSERT INTO Client_Roster (id, organization_id, client_id, location_id, room_id) VALUES (?, ?, ?, ?, ?)"
          ).run(id, authContext.organizationId, client_id, location_id, room_id);
          db.prepare(
            "UPDATE Rooms SET status = 'Occupied' WHERE id = ? AND organization_id = ?"
          ).run(room_id, authContext.organizationId);
          db.prepare(
            "UPDATE Clients SET primary_facility_id = ? WHERE id = ? AND organization_id = ?"
          ).run(location_id, client_id, authContext.organizationId);
        }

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
        const access = verifyClientCaseloadAccess(db, authContext, req.params.id);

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

        const rawNotes = db
          .prepare(
            `
            SELECT cn.*, u.firstName, u.lastName
            FROM Case_Notes cn
            LEFT JOIN Users u ON cn.author_id = u.id
            WHERE cn.client_id = ? AND cn.organization_id = ?
            ORDER BY cn.created_at DESC
          `
          )
          .all(req.params.id, authContext.organizationId) as Array<
          Record<string, unknown> & { note?: string }
        >;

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

        const access = verifyClientCaseloadAccess(db, authContext, client_id);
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

        if (contains_phi && !isPhiEnabled(db, authContext.organizationId)) {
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

        db.prepare(
          "INSERT INTO Case_Notes (id, organization_id, client_id, author_id, note) VALUES (?, ?, ?, ?, ?)"
        ).run(id, authContext.organizationId, client_id, authContext.userId, encryptedNote);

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
