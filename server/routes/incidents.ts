import crypto from "crypto";
import type Database from "better-sqlite3";
import { Router, type Request, type Response } from "express";
import {
  resolveOperationalStore,
  type OperationalStore,
  type StoredSosIncidentRow,
} from "../db/operational-store.js";
import { isDatabaseConnectionError } from "../db/postgres.js";
import {
  getAuthContext,
  type AuthenticatedContext,
  type AuthGuards,
} from "../middleware/auth.js";
import { extractRequestAuditContext } from "../middleware/request-context.js";
import { validate } from "../middleware/validate.js";
import {
  createAlertDispatcher,
  type AlertDispatcher,
  type DeliveryReceipt,
} from "../services/alerts.js";
import { createAuditService, type AuditService } from "../services/audit.js";
import {
  acknowledgeSosBodySchema,
  createSosBodySchema,
  listSosQuerySchema,
  normalizeStoredDeliveryStatus,
  normalizeStoredLifecycleStatus,
  normalizeStoredSeverity,
  resolveSosBodySchema,
  sosIdParamSchema,
  type AcknowledgeSosBody,
  type AlertDeliveryStatus,
  type CreateSosBody,
  type ListSosQuery,
  type ResolveSosBody,
  type SosLifecycleStatus,
  type SosSeverity,
} from "../validation/incidents.js";

export interface IncidentsRouterOptions {
  auditService?: AuditService;
  alertDispatcher?: AlertDispatcher;
}

export interface DeliverySummary {
  total: number;
  sent: number;
  failed: number;
  channels_sent: string[];
  channels_failed: string[];
}

export interface SosIncidentRecord {
  id: string;
  organization_id: string;
  facility_id: string | null;
  site_id: string | null;
  facility_name: string | null;
  reported_by: string;
  triggered_by: string;
  staff_id: string;
  reported_by_name: string | null;
  severity: SosSeverity;
  location_note: string;
  location_description: string;
  description: string | null;
  status: SosLifecycleStatus;
  lifecycle_status: SosLifecycleStatus;
  triggered_at: string;
  created_at: string;
  acknowledged_by: string | null;
  acknowledged_by_name: string | null;
  acknowledged_at: string | null;
  acknowledgment_note: string | null;
  resolved_by: string | null;
  resolved_by_name: string | null;
  resolved_at: string | null;
  resolution_notes: string | null;
  response_notes: string | null;
  delivery_status: AlertDeliveryStatus;
  delivery_receipts: DeliveryReceipt[];
  delivery_summary: DeliverySummary;
  delivery_warning: string | null;
}

const SOS_EXTRA_COLUMNS: ReadonlyArray<{ name: string; definition: string }> = [
  { name: "facility_id", definition: "facility_id TEXT" },
  { name: "reported_by", definition: "reported_by TEXT" },
  { name: "location_note", definition: "location_note TEXT" },
  { name: "description", definition: "description TEXT" },
  { name: "lifecycle_status", definition: "lifecycle_status TEXT DEFAULT 'ACTIVE'" },
  { name: "acknowledged_by", definition: "acknowledged_by TEXT" },
  { name: "acknowledged_at", definition: "acknowledged_at DATETIME" },
  { name: "acknowledgment_note", definition: "acknowledgment_note TEXT" },
  { name: "resolved_by", definition: "resolved_by TEXT" },
  { name: "resolution_notes", definition: "resolution_notes TEXT" },
  {
    name: "delivery_status",
    definition: "delivery_status TEXT NOT NULL DEFAULT 'unconfigured'",
  },
  {
    name: "delivery_receipts_json",
    definition: "delivery_receipts_json TEXT NOT NULL DEFAULT '[]'",
  },
  { name: "delivery_warning", definition: "delivery_warning TEXT" },
];

/**
 * Idempotently upgrades SQLite `Incidents_SOS` with verified SOS lifecycle,
 * responder acknowledgment/resolution, and delivery receipt columns without
 * modifying shared bootstrap schema files.
 */
export function ensureSosColumns(db: Database.Database): void {
  const columns = db
    .prepare("PRAGMA table_info(Incidents_SOS)")
    .all() as Array<{ name: string }>;
  const existing = new Set(columns.map((col) => col.name));

  for (const col of SOS_EXTRA_COLUMNS) {
    if (!existing.has(col.name)) {
      try {
        db.exec(`ALTER TABLE Incidents_SOS ADD COLUMN ${col.definition}`);
      } catch {
        // Column may have been added concurrently
      }
    }
  }

  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_incidents_sos_org_status
      ON Incidents_SOS(organization_id, status, triggered_at);
  `);
}

function formatDisplayName(
  firstName: string | null | undefined,
  lastName: string | null | undefined,
  email: string | null | undefined
): string | null {
  const full = [firstName?.trim(), lastName?.trim()].filter(Boolean).join(" ").trim();
  if (full) return full;
  if (email && email.trim()) return email.trim();
  return null;
}

function parseDeliveryReceipts(raw: string | null | undefined): DeliveryReceipt[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (item): item is DeliveryReceipt =>
        Boolean(item) &&
        typeof item === "object" &&
        typeof (item as DeliveryReceipt).channel === "string" &&
        typeof (item as DeliveryReceipt).target === "string" &&
        ((item as DeliveryReceipt).status === "sent" ||
          (item as DeliveryReceipt).status === "failed")
    );
  } catch {
    return [];
  }
}

function buildDeliverySummary(receipts: DeliveryReceipt[]): DeliverySummary {
  const channelsSent: string[] = [];
  const channelsFailed: string[] = [];

  for (const receipt of receipts) {
    if (receipt.status === "sent") {
      channelsSent.push(receipt.channel);
    } else {
      channelsFailed.push(receipt.channel);
    }
  }

  return {
    total: receipts.length,
    sent: channelsSent.length,
    failed: channelsFailed.length,
    channels_sent: channelsSent,
    channels_failed: channelsFailed,
  };
}

function serializeIncidentRow(row: StoredSosIncidentRow): SosIncidentRecord {
  const facilityId = row.facility_id ?? row.site_id ?? null;
  const reportedBy = row.reported_by ?? row.triggered_by;
  const locationNote =
    row.location_note ?? row.location_description ?? "Unspecified location";
  const status = normalizeStoredLifecycleStatus(row.lifecycle_status ?? row.status);
  const severity = normalizeStoredSeverity(row.severity);
  const resolutionNotes = row.resolution_notes ?? row.response_notes ?? null;
  const deliveryReceipts = parseDeliveryReceipts(row.delivery_receipts_json);
  const deliveryStatus = normalizeStoredDeliveryStatus(row.delivery_status);
  const triggeredAt = row.triggered_at ?? new Date().toISOString();

  return {
    id: row.id,
    organization_id: row.organization_id,
    facility_id: facilityId,
    site_id: facilityId,
    facility_name: row.facility_name ?? null,
    reported_by: reportedBy,
    triggered_by: reportedBy,
    staff_id: reportedBy,
    reported_by_name: formatDisplayName(
      row.reported_first_name,
      row.reported_last_name,
      row.reported_email
    ),
    severity,
    location_note: locationNote,
    location_description: locationNote,
    description: row.description ?? null,
    status,
    lifecycle_status: status,
    triggered_at: triggeredAt,
    created_at: triggeredAt,
    acknowledged_by: row.acknowledged_by ?? null,
    acknowledged_by_name: formatDisplayName(
      row.acknowledged_first_name,
      row.acknowledged_last_name,
      row.acknowledged_email
    ),
    acknowledged_at: row.acknowledged_at ?? null,
    acknowledgment_note: row.acknowledgment_note ?? null,
    resolved_by: row.resolved_by ?? null,
    resolved_by_name: formatDisplayName(
      row.resolved_first_name,
      row.resolved_last_name,
      row.resolved_email
    ),
    resolved_at: row.resolved_at ?? null,
    resolution_notes: resolutionNotes,
    response_notes: resolutionNotes,
    delivery_status: deliveryStatus,
    delivery_receipts: deliveryReceipts,
    delivery_summary: buildDeliverySummary(deliveryReceipts),
    delivery_warning: row.delivery_warning ?? null,
  };
}

function buildHonestTriggerMessage(deliveryStatus: AlertDeliveryStatus): string {
  switch (deliveryStatus) {
    case "delivered":
      return "SOS incident logged and verified alert sent to configured responder channels.";
    case "partial":
      return "SOS incident logged. Alert delivered on some channels, but one or more channels failed — confirm responder coverage or call 911 immediately for life-threatening emergencies.";
    case "failed":
      return "SOS incident logged internally ONLY. External alert delivery FAILED — responders were NOT automatically notified. Call 911 or contact emergency dispatch directly immediately.";
    case "unconfigured":
    default:
      return "SOS incident logged internally ONLY. No external alert channels are configured — responders were NOT automatically notified. Call 911 or contact emergency dispatch directly immediately.";
  }
}

async function verifyIncidentAccess(
  store: OperationalStore,
  authContext: AuthenticatedContext,
  row: StoredSosIncidentRow
): Promise<{ status: number; code: string; error: string } | null> {
  if (row.organization_id !== authContext.organizationId) {
    return {
      status: 403,
      code: "FORBIDDEN_TENANT",
      error: "Access denied for this organization's incident.",
    };
  }

  const incidentFacilityId = row.facility_id ?? row.site_id;
  if (incidentFacilityId && !authContext.isOrgWide) {
    const facilityCheck = await store.verifyFacilityAccess(authContext, incidentFacilityId);
    if (!facilityCheck.ok) {
      return {
        status: facilityCheck.status,
        code: facilityCheck.code,
        error: facilityCheck.error,
      };
    }
  }

  return null;
}

export function createIncidentsRouter(
  storeOrDb: OperationalStore | Database.Database,
  guards: AuthGuards,
  options: IncidentsRouterOptions = {}
): Router {
  const store = resolveOperationalStore(storeOrDb);
  const router = Router();
  const fallbackAuditService = store.sqliteDb
    ? createAuditService({ sqliteDb: store.sqliteDb })
    : null;
  const defaultAlertDispatcher = createAlertDispatcher();

  const resolveAuditService = (req: Request): AuditService => {
    const svc =
      options.auditService ??
      (req.app?.locals?.auditService as AuditService | undefined) ??
      fallbackAuditService;
    if (!svc) {
      throw new Error("AuditService is required when running incidents router on PostgreSQL.");
    }
    return svc;
  };

  const resolveAlertDispatcher = (req: Request): AlertDispatcher =>
    options.alertDispatcher ??
    (req.app?.locals?.alertDispatcher as AlertDispatcher | undefined) ??
    defaultAlertDispatcher;

  const handleCreateSos = async (req: Request, res: Response) => {
    try {
      const authContext = getAuthContext(res);
      const body = req.body as CreateSosBody;

      const targetFacilityId = body.facility_id || body.site_id || authContext.facilityId || null;
      let facilityName: string | null = null;

      if (targetFacilityId) {
        const facilityCheck = await store.verifyFacilityAccess(authContext, targetFacilityId);
        if (!facilityCheck.ok) {
          return res.status(facilityCheck.status).json({
            error: facilityCheck.error,
            code: facilityCheck.code,
          });
        }

        facilityName = await store.getFacilityName(authContext.organizationId, targetFacilityId);
      }

      const id = crypto.randomUUID();
      const severity: SosSeverity = body.severity ?? body.severity_level ?? "high";
      const locationNote =
        body.location_note?.trim() ||
        body.location_description?.trim() ||
        "Unspecified location";
      const description = body.description?.trim() || null;
      const triggeredAt = new Date().toISOString();
      const reportedByName = formatDisplayName(
        authContext.firstName,
        authContext.lastName,
        authContext.email
      );

      // Persist the incident BEFORE attempting external dispatch so nothing is lost on transport errors.
      await store.createSosAlert({
        id,
        organizationId: authContext.organizationId,
        facilityId: targetFacilityId,
        triggeredBy: authContext.userId,
        severity,
        locationNote,
        description,
        triggeredAt,
      });

      const alertDispatcher = resolveAlertDispatcher(req);
      const dispatchResult = await alertDispatcher.dispatch({
        incidentId: id,
        organizationId: authContext.organizationId,
        facilityId: targetFacilityId,
        facilityName,
        severity,
        locationNote,
        description,
        reportedBy: authContext.userId,
        reportedByName,
        triggeredAt,
      });

      const savedRow = await store.updateSosDeliveryResult({
        organizationId: authContext.organizationId,
        alertId: id,
        deliveryStatus: dispatchResult.delivery_status,
        deliveryReceiptsJson: JSON.stringify(dispatchResult.delivery_receipts),
        deliveryWarning: dispatchResult.warning,
      });

      const reqAudit = extractRequestAuditContext(req);
      const auditService = resolveAuditService(req);
      await auditService.record({
        actorId: authContext.userId,
        organizationId: authContext.organizationId,
        facilityId: targetFacilityId,
        resourceType: "incident_sos",
        resourceId: id,
        action: "SOS_TRIGGERED",
        ipAddress: reqAudit.ipAddress,
        userAgent: reqAudit.userAgent,
        metadata: {
          severity,
          location_note: locationNote,
          has_description: Boolean(description),
          delivery_status: dispatchResult.delivery_status,
          receipt_count: dispatchResult.delivery_receipts.length,
          sent_count: dispatchResult.delivery_receipts.filter((r) => r.status === "sent").length,
          failed_count: dispatchResult.delivery_receipts.filter((r) => r.status === "failed")
            .length,
        },
      });

      const incident = savedRow
        ? serializeIncidentRow(savedRow)
        : {
            id,
            organization_id: authContext.organizationId,
            facility_id: targetFacilityId,
            site_id: targetFacilityId,
            facility_name: facilityName,
            reported_by: authContext.userId,
            triggered_by: authContext.userId,
            staff_id: authContext.userId,
            reported_by_name: reportedByName,
            severity,
            location_note: locationNote,
            location_description: locationNote,
            description,
            status: "ACTIVE" as const,
            lifecycle_status: "ACTIVE" as const,
            triggered_at: triggeredAt,
            created_at: triggeredAt,
            acknowledged_by: null,
            acknowledged_by_name: null,
            acknowledged_at: null,
            acknowledgment_note: null,
            resolved_by: null,
            resolved_by_name: null,
            resolved_at: null,
            resolution_notes: null,
            response_notes: null,
            delivery_status: dispatchResult.delivery_status,
            delivery_receipts: dispatchResult.delivery_receipts,
            delivery_summary: buildDeliverySummary(dispatchResult.delivery_receipts),
            delivery_warning: dispatchResult.warning,
          };

      return res.json({
        success: true,
        id: incident.id,
        status: incident.status,
        lifecycle_status: incident.lifecycle_status,
        severity: incident.severity,
        delivery_status: incident.delivery_status,
        delivery_receipts: incident.delivery_receipts,
        delivery_summary: incident.delivery_summary,
        delivery_warning: incident.delivery_warning,
        warning: incident.delivery_warning,
        message: buildHonestTriggerMessage(incident.delivery_status),
        incident,
      });
    } catch (error) {
      if (isDatabaseConnectionError(error)) {
        return res.status(503).json({
          error: "Database is temporarily unavailable. Please try again shortly.",
          code: "DATABASE_UNREACHABLE",
        });
      }
      console.error("SOS endpoint error:", error);
      return res.status(500).json({
        error: "Failed to trigger SOS alert. Call 911 immediately for life-threatening emergencies.",
        code: "SOS_TRIGGER_ERROR",
      });
    }
  };

  const handleListSos = async (_req: Request, res: Response) => {
    try {
      const authContext = getAuthContext(res);
      const query = (res.locals.validatedQuery ?? {}) as ListSosQuery;
      const targetFacilityId = query.facility_id || query.site_id;

      if (targetFacilityId) {
        const facilityCheck = await store.verifyFacilityAccess(authContext, targetFacilityId);
        if (!facilityCheck.ok) {
          return res.status(facilityCheck.status).json({
            error: facilityCheck.error,
            code: facilityCheck.code,
          });
        }
      }

      const rows = await store.listSosAlerts(authContext.organizationId, {
        facilityId: targetFacilityId ?? null,
        status: query.status,
        severity: query.severity,
        limit: query.limit ?? 50,
        isOrgWide: authContext.isOrgWide,
        facilityIds: authContext.facilityIds,
      });
      const incidents = rows.map(serializeIncidentRow);
      return res.json({ incidents });
    } catch (error) {
      if (isDatabaseConnectionError(error)) {
        return res.status(503).json({
          error: "Database is temporarily unavailable. Please try again shortly.",
          code: "DATABASE_UNREACHABLE",
        });
      }
      console.error("GET /api/sos error:", error);
      return res.status(500).json({
        error: "Failed to fetch SOS incidents.",
        code: "SOS_LIST_ERROR",
      });
    }
  };

  router.post(
    "/api/sos",
    guards.requireAuth,
    guards.requireTenant,
    guards.requireCapability("incidents:write"),
    validate({ body: createSosBodySchema }),
    handleCreateSos
  );

  router.post(
    "/api/incidents/sos",
    guards.requireAuth,
    guards.requireTenant,
    guards.requireCapability("incidents:write"),
    validate({ body: createSosBodySchema }),
    handleCreateSos
  );

  router.get(
    "/api/sos",
    guards.requireAuth,
    guards.requireTenant,
    guards.requireCapability("incidents:read"),
    validate({ query: listSosQuerySchema }),
    handleListSos
  );

  router.get(
    "/api/incidents",
    guards.requireAuth,
    guards.requireTenant,
    guards.requireCapability("incidents:read"),
    validate({ query: listSosQuerySchema }),
    handleListSos
  );

  router.get(
    "/api/sos/:id",
    guards.requireAuth,
    guards.requireTenant,
    guards.requireCapability("incidents:read"),
    validate({ params: sosIdParamSchema }),
    async (req, res) => {
      try {
        const authContext = getAuthContext(res);
        const { id } = req.params as { id: string };
        const lookup = await store.getSosAlertById(authContext.organizationId, id);
        if (!lookup.exists) {
          return res.status(404).json({
            error: "SOS incident not found.",
            code: "INCIDENT_NOT_FOUND",
          });
        }
        if (!lookup.inOrganization || !lookup.incident) {
          return res.status(403).json({
            error: "Access denied for this organization's incident.",
            code: "FORBIDDEN_TENANT",
          });
        }

        const accessDenied = await verifyIncidentAccess(store, authContext, lookup.incident);
        if (accessDenied) {
          return res.status(accessDenied.status).json({
            error: accessDenied.error,
            code: accessDenied.code,
          });
        }

        return res.json({ incident: serializeIncidentRow(lookup.incident) });
      } catch (error) {
        if (isDatabaseConnectionError(error)) {
          return res.status(503).json({
            error: "Database is temporarily unavailable. Please try again shortly.",
            code: "DATABASE_UNREACHABLE",
          });
        }
        console.error("GET /api/sos/:id error:", error);
        return res.status(500).json({
          error: "Failed to fetch SOS incident.",
          code: "SOS_GET_ERROR",
        });
      }
    }
  );

  router.post(
    "/api/sos/:id/acknowledge",
    guards.requireAuth,
    guards.requireTenant,
    guards.requireCapability("incidents:write"),
    validate({ params: sosIdParamSchema, body: acknowledgeSosBodySchema }),
    async (req, res) => {
      try {
        const authContext = getAuthContext(res);
        const { id } = req.params as { id: string };
        const body = (req.body ?? {}) as AcknowledgeSosBody;

        const lookup = await store.getSosAlertById(authContext.organizationId, id);
        if (!lookup.exists) {
          return res.status(404).json({
            error: "SOS incident not found.",
            code: "INCIDENT_NOT_FOUND",
          });
        }
        if (!lookup.inOrganization || !lookup.incident) {
          return res.status(403).json({
            error: "Access denied for this organization's incident.",
            code: "FORBIDDEN_TENANT",
          });
        }

        const row = lookup.incident;
        const accessDenied = await verifyIncidentAccess(store, authContext, row);
        if (accessDenied) {
          return res.status(accessDenied.status).json({
            error: accessDenied.error,
            code: accessDenied.code,
          });
        }

        const currentStatus = normalizeStoredLifecycleStatus(
          row.lifecycle_status ?? row.status
        );
        if (currentStatus !== "ACTIVE") {
          return res.status(409).json({
            error: `Cannot acknowledge SOS incident in ${currentStatus} state. Only ACTIVE incidents can be acknowledged.`,
            code: "INVALID_STATE_TRANSITION",
            current_status: currentStatus,
            target_status: "ACKNOWLEDGED",
          });
        }

        const acknowledgedAt = new Date().toISOString();
        const note =
          body.note?.trim() ||
          body.responder_note?.trim() ||
          body.acknowledgment_note?.trim() ||
          null;

        const ackResult = await store.acknowledgeSosAlert({
          organizationId: authContext.organizationId,
          alertId: id,
          actorUserId: authContext.userId,
          acknowledgedAt,
          note,
        });

        if (!ackResult.updated) {
          return res.status(409).json({
            error: "SOS incident state changed concurrently and could not be acknowledged.",
            code: "INVALID_STATE_TRANSITION",
            target_status: "ACKNOWLEDGED",
          });
        }

        const facilityId = row.facility_id ?? row.site_id ?? null;
        const reqAudit = extractRequestAuditContext(req);
        const auditService = resolveAuditService(req);
        await auditService.record({
          actorId: authContext.userId,
          organizationId: authContext.organizationId,
          facilityId,
          resourceType: "incident_sos",
          resourceId: id,
          action: "SOS_ACKNOWLEDGED",
          ipAddress: reqAudit.ipAddress,
          userAgent: reqAudit.userAgent,
          metadata: {
            previous_status: currentStatus,
            next_status: "ACKNOWLEDGED",
            note,
          },
        });

        const incident = ackResult.incident ? serializeIncidentRow(ackResult.incident) : null;

        return res.json({
          success: true,
          id,
          status: "ACKNOWLEDGED",
          lifecycle_status: "ACKNOWLEDGED",
          incident,
        });
      } catch (error) {
        if (isDatabaseConnectionError(error)) {
          return res.status(503).json({
            error: "Database is temporarily unavailable. Please try again shortly.",
            code: "DATABASE_UNREACHABLE",
          });
        }
        console.error("POST /api/sos/:id/acknowledge error:", error);
        return res.status(500).json({
          error: "Failed to acknowledge SOS incident.",
          code: "SOS_ACKNOWLEDGE_ERROR",
        });
      }
    }
  );

  router.post(
    "/api/sos/:id/resolve",
    guards.requireAuth,
    guards.requireTenant,
    guards.requireCapability("incidents:write"),
    validate({ params: sosIdParamSchema, body: resolveSosBodySchema }),
    async (req, res) => {
      try {
        const authContext = getAuthContext(res);
        const { id } = req.params as { id: string };
        const body = req.body as ResolveSosBody;

        const lookup = await store.getSosAlertById(authContext.organizationId, id);
        if (!lookup.exists) {
          return res.status(404).json({
            error: "SOS incident not found.",
            code: "INCIDENT_NOT_FOUND",
          });
        }
        if (!lookup.inOrganization || !lookup.incident) {
          return res.status(403).json({
            error: "Access denied for this organization's incident.",
            code: "FORBIDDEN_TENANT",
          });
        }

        const row = lookup.incident;
        const accessDenied = await verifyIncidentAccess(store, authContext, row);
        if (accessDenied) {
          return res.status(accessDenied.status).json({
            error: accessDenied.error,
            code: accessDenied.code,
          });
        }

        const currentStatus = normalizeStoredLifecycleStatus(
          row.lifecycle_status ?? row.status
        );
        if (currentStatus !== "ACTIVE" && currentStatus !== "ACKNOWLEDGED") {
          return res.status(409).json({
            error: `Cannot resolve SOS incident in ${currentStatus} state. Incident is already resolved.`,
            code: "INVALID_STATE_TRANSITION",
            current_status: currentStatus,
            target_status: "RESOLVED",
          });
        }

        const resolvedAt = new Date().toISOString();
        const resolutionNotes = body.resolution_notes.trim();

        const resolveResult = await store.resolveSosAlert({
          organizationId: authContext.organizationId,
          alertId: id,
          actorUserId: authContext.userId,
          resolvedAt,
          resolutionNotes,
        });

        if (!resolveResult.updated) {
          return res.status(409).json({
            error: "SOS incident state changed concurrently and could not be resolved.",
            code: "INVALID_STATE_TRANSITION",
            target_status: "RESOLVED",
          });
        }

        const facilityId = row.facility_id ?? row.site_id ?? null;
        const reqAudit = extractRequestAuditContext(req);
        const auditService = resolveAuditService(req);
        await auditService.record({
          actorId: authContext.userId,
          organizationId: authContext.organizationId,
          facilityId,
          resourceType: "incident_sos",
          resourceId: id,
          action: "SOS_RESOLVED",
          ipAddress: reqAudit.ipAddress,
          userAgent: reqAudit.userAgent,
          metadata: {
            previous_status: currentStatus,
            next_status: "RESOLVED",
            resolution_notes: resolutionNotes,
          },
        });

        const incident = resolveResult.incident
          ? serializeIncidentRow(resolveResult.incident)
          : null;

        return res.json({
          success: true,
          id,
          status: "RESOLVED",
          lifecycle_status: "RESOLVED",
          incident,
        });
      } catch (error) {
        if (isDatabaseConnectionError(error)) {
          return res.status(503).json({
            error: "Database is temporarily unavailable. Please try again shortly.",
            code: "DATABASE_UNREACHABLE",
          });
        }
        console.error("POST /api/sos/:id/resolve error:", error);
        return res.status(500).json({
          error: "Failed to resolve SOS incident.",
          code: "SOS_RESOLVE_ERROR",
        });
      }
    }
  );

  return router;
}
