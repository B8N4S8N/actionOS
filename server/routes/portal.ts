import crypto from "crypto";
import type Database from "better-sqlite3";
import { Router, type Request } from "express";
import {
  resolveOperationalStore,
  type OperationalStore,
} from "../db/operational-store.js";
import { isDatabaseConnectionError } from "../db/postgres.js";
import { getAuthContext, type AuthGuards } from "../middleware/auth.js";
import { extractRequestAuditContext } from "../middleware/request-context.js";
import { validate } from "../middleware/validate.js";
import type { AuditService } from "../services/audit.js";
import {
  createPortalUploadService,
  PortalUploadError,
  type PortalUploadService,
} from "../services/portal-uploads.js";
import {
  createPortalMessageSchema,
  createPortalRequestSchema,
  createPortalUploadUrlSchema,
  listPortalDocumentsQuerySchema,
  listPortalMessagesQuerySchema,
  listPortalRequestsQuerySchema,
  portalResourceIdParamSchema,
  registerPortalDocumentSchema,
  updatePortalPreferencesSchema,
  type CreatePortalMessageInput,
  type CreatePortalRequestInput,
  type CreatePortalUploadUrlInput,
  type ListPortalDocumentsQuery,
  type ListPortalMessagesQuery,
  type ListPortalRequestsQuery,
  type PortalLanguage,
  type PortalRequestStatus,
  type RegisterPortalDocumentInput,
  type UpdatePortalPreferencesInput,
} from "../validation/portal.js";

export interface PortalRequestRecord {
  id: string;
  organization_id: string;
  user_id: string;
  facility_id: string | null;
  category: string;
  title: string;
  description: string;
  preferred_time: string | null;
  priority: string;
  status: PortalRequestStatus;
  created_at: string;
  updated_at: string;
}

export interface PortalMessageRecord {
  id: string;
  organization_id: string;
  user_id: string;
  request_id: string | null;
  sender_type: string;
  sender_id: string;
  subject: string | null;
  body: string;
  created_at: string;
}

export interface PortalDocumentRecord {
  id: string;
  organization_id: string;
  user_id: string;
  facility_id: string | null;
  category: string;
  contains_phi: boolean;
  file_name: string;
  mime_type: string;
  file_size_bytes: number;
  storage_bucket: string;
  storage_key: string;
  upload_status: string;
  notes: string | null;
  created_at: string;
}

/**
 * Idempotently provisions resident portal tables inside the active SQLite
 * database without touching core schema files owned by parallel workstreams.
 */
export function ensurePortalTables(db: Database.Database): void {
  db.exec(`
  CREATE TABLE IF NOT EXISTS Portal_Preferences (
    organization_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    language TEXT NOT NULL DEFAULT 'en',
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (organization_id, user_id),
    FOREIGN KEY (organization_id) REFERENCES Organizations(id) ON DELETE CASCADE,
    FOREIGN KEY (user_id) REFERENCES Users(id) ON DELETE CASCADE
  );

  CREATE TABLE IF NOT EXISTS Portal_Requests (
    id TEXT PRIMARY KEY,
    organization_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    facility_id TEXT,
    category TEXT NOT NULL,
    title TEXT NOT NULL,
    description TEXT NOT NULL,
    preferred_time TEXT,
    priority TEXT NOT NULL DEFAULT 'normal',
    status TEXT NOT NULL DEFAULT 'submitted',
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (organization_id) REFERENCES Organizations(id) ON DELETE CASCADE,
    FOREIGN KEY (user_id) REFERENCES Users(id) ON DELETE CASCADE,
    FOREIGN KEY (facility_id) REFERENCES Locations(id) ON DELETE SET NULL
  );

  CREATE INDEX IF NOT EXISTS idx_portal_requests_org_user
    ON Portal_Requests(organization_id, user_id, created_at DESC);

  CREATE TABLE IF NOT EXISTS Portal_Messages (
    id TEXT PRIMARY KEY,
    organization_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    request_id TEXT,
    sender_type TEXT NOT NULL DEFAULT 'resident',
    sender_id TEXT NOT NULL,
    subject TEXT,
    body TEXT NOT NULL,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (organization_id) REFERENCES Organizations(id) ON DELETE CASCADE,
    FOREIGN KEY (user_id) REFERENCES Users(id) ON DELETE CASCADE,
    FOREIGN KEY (request_id) REFERENCES Portal_Requests(id) ON DELETE SET NULL
  );

  CREATE INDEX IF NOT EXISTS idx_portal_messages_org_user
    ON Portal_Messages(organization_id, user_id, created_at DESC);

  CREATE TABLE IF NOT EXISTS Portal_Documents (
    id TEXT PRIMARY KEY,
    organization_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    facility_id TEXT,
    category TEXT NOT NULL,
    contains_phi INTEGER NOT NULL DEFAULT 0,
    file_name TEXT NOT NULL,
    mime_type TEXT NOT NULL,
    file_size_bytes INTEGER NOT NULL,
    storage_bucket TEXT NOT NULL,
    storage_key TEXT UNIQUE NOT NULL,
    upload_status TEXT NOT NULL DEFAULT 'uploaded',
    notes TEXT,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (organization_id) REFERENCES Organizations(id) ON DELETE CASCADE,
    FOREIGN KEY (user_id) REFERENCES Users(id) ON DELETE CASCADE,
    FOREIGN KEY (facility_id) REFERENCES Locations(id) ON DELETE SET NULL
  );

  CREATE INDEX IF NOT EXISTS idx_portal_documents_org_user
    ON Portal_Documents(organization_id, user_id, created_at DESC);
  `);
}

export function createPortalRouter(
  storeOrDb: OperationalStore | Database.Database,
  auditService: AuditService,
  guards: AuthGuards,
  defaultUploadService?: PortalUploadService
): Router {
  const store = resolveOperationalStore(storeOrDb);
  const router = Router();
  const fallbackUploadService = defaultUploadService ?? createPortalUploadService();

  const resolveUploadService = (req: Request): PortalUploadService =>
    (req.app.locals.portalUploadService as PortalUploadService | undefined) ??
    fallbackUploadService;

  // Enforce verified authentication and tenant membership on every portal route.
  router.use("/api/portal", guards.requireAuth, guards.requireTenant);

  /**
   * GET /api/portal/me
   * Returns the authenticated resident's own safe portal profile and self-only
   * counts — never exposes staff records or other residents' data.
   */
  router.get("/api/portal/me", async (req, res) => {
    try {
      const auth = getAuthContext(res);
      const uploadService = resolveUploadService(req);
      const portalMe = await store.getPortalMe(auth);
      const uploadStatus = uploadService.getStatus();

      return res.json({
        user: {
          id: auth.userId,
          firstName: auth.firstName,
          lastName: auth.lastName,
        },
        organization: portalMe.organization,
        facility: portalMe.facility,
        language: (portalMe.language as PortalLanguage) || "en",
        counts: portalMe.counts,
        capabilities: {
          storageConfigured: uploadStatus.storageConfigured,
          phiUploadsEnabled: uploadStatus.phiUploadsEnabled,
          maxFileSizeBytes: uploadStatus.maxFileSizeBytes,
          allowedMimeTypes: uploadStatus.allowedMimeTypes,
        },
      });
    } catch (error) {
      if (isDatabaseConnectionError(error)) {
        return res.status(503).json({
          error: "Database is temporarily unavailable. Please try again shortly.",
          code: "DATABASE_UNREACHABLE",
        });
      }
      console.error("[Portal] GET /api/portal/me error:", error);
      return res.status(500).json({
        error: "Failed to load resident portal profile.",
        code: "INTERNAL_ERROR",
      });
    }
  });

  /**
   * PATCH /api/portal/me
   * Persists the authenticated resident's own language preference.
   */
  router.patch(
    "/api/portal/me",
    validate({ body: updatePortalPreferencesSchema }),
    async (req, res) => {
      try {
        const auth = getAuthContext(res);
        const body = req.body as UpdatePortalPreferencesInput;
        const now = new Date().toISOString();

        await store.upsertPortalLanguage(auth.organizationId, auth.userId, body.language, now);

        const auditCtx = extractRequestAuditContext(req);
        await auditService.record({
          actorId: auth.actorId,
          organizationId: auth.organizationId,
          facilityId: auth.facilityId,
          resourceType: "portal_preferences",
          resourceId: auth.userId,
          action: "PORTAL_PREFERENCES_UPDATED",
          ipAddress: auditCtx.ipAddress,
          userAgent: auditCtx.userAgent,
          metadata: { language: body.language },
        });

        return res.json({ language: body.language, updated_at: now });
      } catch (error) {
        if (isDatabaseConnectionError(error)) {
          return res.status(503).json({
            error: "Database is temporarily unavailable. Please try again shortly.",
            code: "DATABASE_UNREACHABLE",
          });
        }
        console.error("[Portal] PATCH /api/portal/me error:", error);
        return res.status(500).json({
          error: "Failed to update portal preferences.",
          code: "INTERNAL_ERROR",
        });
      }
    }
  );

  /**
   * GET /api/portal/requests
   * Lists strictly the authenticated resident's own requests in their active org.
   */
  router.get(
    "/api/portal/requests",
    validate({ query: listPortalRequestsQuerySchema }),
    async (_req, res) => {
      try {
        const auth = getAuthContext(res);
        const query = (res.locals.validatedQuery ?? {}) as ListPortalRequestsQuery;

        const requests = (await store.listPortalRequests(auth.organizationId, auth.userId, {
          status: query.status,
          category: query.category,
          limit: query.limit ?? 50,
        })) as PortalRequestRecord[];

        return res.json({ requests });
      } catch (error) {
        if (isDatabaseConnectionError(error)) {
          return res.status(503).json({
            error: "Database is temporarily unavailable. Please try again shortly.",
            code: "DATABASE_UNREACHABLE",
          });
        }
        console.error("[Portal] GET /api/portal/requests error:", error);
        return res.status(500).json({
          error: "Failed to fetch portal requests.",
          code: "INTERNAL_ERROR",
        });
      }
    }
  );

  /**
   * GET /api/portal/requests/:id
   * Self-only fetch of a single request (returns 404 for another user's or org's record).
   */
  router.get(
    "/api/portal/requests/:id",
    validate({ params: portalResourceIdParamSchema }),
    async (req, res) => {
      try {
        const auth = getAuthContext(res);
        const requestRecord = (await store.getPortalRequestById(
          auth.organizationId,
          auth.userId,
          req.params.id
        )) as PortalRequestRecord | null;

        if (!requestRecord) {
          return res.status(404).json({
            error: "Portal request not found.",
            code: "NOT_FOUND",
          });
        }

        return res.json({ request: requestRecord });
      } catch (error) {
        if (isDatabaseConnectionError(error)) {
          return res.status(503).json({
            error: "Database is temporarily unavailable. Please try again shortly.",
            code: "DATABASE_UNREACHABLE",
          });
        }
        console.error("[Portal] GET /api/portal/requests/:id error:", error);
        return res.status(500).json({
          error: "Failed to load portal request.",
          code: "INTERNAL_ERROR",
        });
      }
    }
  );

  /**
   * POST /api/portal/requests
   * Submits a new self-scoped service/support/maintenance/supply request.
   */
  router.post(
    "/api/portal/requests",
    validate({ body: createPortalRequestSchema }),
    async (req, res) => {
      try {
        const auth = getAuthContext(res);
        const body = req.body as CreatePortalRequestInput;
        const id = crypto.randomUUID();
        const now = new Date().toISOString();

        const created = (await store.createPortalRequest({
          id,
          organizationId: auth.organizationId,
          userId: auth.userId,
          facilityId: auth.facilityId ?? null,
          category: body.category,
          title: body.title,
          description: body.description,
          preferredTime: body.preferred_time ?? null,
          priority: body.priority,
          now,
        })) as PortalRequestRecord;

        const auditCtx = extractRequestAuditContext(req);
        await auditService.record({
          actorId: auth.actorId,
          organizationId: auth.organizationId,
          facilityId: auth.facilityId,
          resourceType: "portal_request",
          resourceId: id,
          action: "PORTAL_REQUEST_CREATED",
          ipAddress: auditCtx.ipAddress,
          userAgent: auditCtx.userAgent,
          metadata: {
            category: body.category,
            priority: body.priority,
            status: "submitted",
          },
        });

        return res.status(201).json({ request: created });
      } catch (error) {
        if (isDatabaseConnectionError(error)) {
          return res.status(503).json({
            error: "Database is temporarily unavailable. Please try again shortly.",
            code: "DATABASE_UNREACHABLE",
          });
        }
        console.error("[Portal] POST /api/portal/requests error:", error);
        return res.status(500).json({
          error: "Failed to submit portal request.",
          code: "INTERNAL_ERROR",
        });
      }
    }
  );

  /**
   * GET /api/portal/messages
   * Lists strictly the authenticated resident's own messages in their active org.
   */
  router.get(
    "/api/portal/messages",
    validate({ query: listPortalMessagesQuerySchema }),
    async (_req, res) => {
      try {
        const auth = getAuthContext(res);
        const query = (res.locals.validatedQuery ?? {}) as ListPortalMessagesQuery;

        const messages = (await store.listPortalMessages(auth.organizationId, auth.userId, {
          requestId: query.request_id ?? null,
          limit: query.limit ?? 50,
        })) as PortalMessageRecord[];

        return res.json({ messages });
      } catch (error) {
        if (isDatabaseConnectionError(error)) {
          return res.status(503).json({
            error: "Database is temporarily unavailable. Please try again shortly.",
            code: "DATABASE_UNREACHABLE",
          });
        }
        console.error("[Portal] GET /api/portal/messages error:", error);
        return res.status(500).json({
          error: "Failed to fetch portal messages.",
          code: "INTERNAL_ERROR",
        });
      }
    }
  );

  /**
   * POST /api/portal/messages
   * Sends a self-scoped message from the resident to their care/support team.
   */
  router.post(
    "/api/portal/messages",
    validate({ body: createPortalMessageSchema }),
    async (req, res) => {
      try {
        const auth = getAuthContext(res);
        const body = req.body as CreatePortalMessageInput;

        if (body.request_id) {
          const ownedRequest = await store.getPortalRequestById(
            auth.organizationId,
            auth.userId,
            body.request_id
          );

          if (!ownedRequest) {
            return res.status(404).json({
              error: "Referenced portal request not found.",
              code: "NOT_FOUND",
            });
          }
        }

        const id = crypto.randomUUID();
        const now = new Date().toISOString();

        const created = (await store.createPortalMessage({
          id,
          organizationId: auth.organizationId,
          userId: auth.userId,
          requestId: body.request_id ?? null,
          senderType: "resident",
          senderId: auth.userId,
          subject: body.subject ?? null,
          body: body.body,
          now,
        })) as PortalMessageRecord;

        const auditCtx = extractRequestAuditContext(req);
        await auditService.record({
          actorId: auth.actorId,
          organizationId: auth.organizationId,
          facilityId: auth.facilityId,
          resourceType: "portal_message",
          resourceId: id,
          action: "PORTAL_MESSAGE_SENT",
          ipAddress: auditCtx.ipAddress,
          userAgent: auditCtx.userAgent,
          metadata: {
            requestId: body.request_id ?? null,
            hasSubject: Boolean(body.subject),
          },
        });

        return res.status(201).json({ message: created });
      } catch (error) {
        if (isDatabaseConnectionError(error)) {
          return res.status(503).json({
            error: "Database is temporarily unavailable. Please try again shortly.",
            code: "DATABASE_UNREACHABLE",
          });
        }
        console.error("[Portal] POST /api/portal/messages error:", error);
        return res.status(500).json({
          error: "Failed to send message.",
          code: "INTERNAL_ERROR",
        });
      }
    }
  );

  /**
   * GET /api/portal/documents
   * Lists strictly the authenticated resident's own documents in their active org.
   */
  router.get(
    "/api/portal/documents",
    validate({ query: listPortalDocumentsQuerySchema }),
    async (req, res) => {
      try {
        const auth = getAuthContext(res);
        const query = (res.locals.validatedQuery ?? {}) as ListPortalDocumentsQuery;
        const uploadService = resolveUploadService(req);
        const status = uploadService.getStatus();

        const documents = (await store.listPortalDocuments(auth.organizationId, auth.userId, {
          category: query.category ?? null,
          limit: query.limit ?? 50,
        })) as PortalDocumentRecord[];

        return res.json({
          documents,
          storageConfigured: status.storageConfigured,
          phiUploadsEnabled: status.phiUploadsEnabled,
        });
      } catch (error) {
        if (isDatabaseConnectionError(error)) {
          return res.status(503).json({
            error: "Database is temporarily unavailable. Please try again shortly.",
            code: "DATABASE_UNREACHABLE",
          });
        }
        console.error("[Portal] GET /api/portal/documents error:", error);
        return res.status(500).json({
          error: "Failed to fetch portal documents.",
          code: "INTERNAL_ERROR",
        });
      }
    }
  );

  /**
   * POST /api/portal/documents/upload-url
   * Generates a tenant+user-scoped private signed upload URL after validating
   * MIME allowlist, file size limit, DEC-06 PHI pilot gate, and storage config.
   */
  router.post(
    "/api/portal/documents/upload-url",
    validate({ body: createPortalUploadUrlSchema }),
    async (req, res) => {
      const auth = getAuthContext(res);
      const body = req.body as CreatePortalUploadUrlInput;
      const uploadService = resolveUploadService(req);
      const auditCtx = extractRequestAuditContext(req);

      try {
        const grant = await uploadService.createSignedUploadUrl({
          organizationId: auth.organizationId,
          userId: auth.userId,
          fileName: body.file_name,
          mimeType: body.mime_type,
          fileSizeBytes: body.file_size_bytes,
          category: body.category,
          containsPhi: body.contains_phi,
        });

        await auditService.record({
          actorId: auth.actorId,
          organizationId: auth.organizationId,
          facilityId: auth.facilityId,
          resourceType: "portal_document",
          resourceId: grant.storageKey,
          action: "PORTAL_DOCUMENT_UPLOAD_URL_ISSUED",
          ipAddress: auditCtx.ipAddress,
          userAgent: auditCtx.userAgent,
          metadata: {
            category: body.category,
            mimeType: body.mime_type,
            fileSizeBytes: body.file_size_bytes,
            bucket: grant.bucket,
          },
        });

        return res.json(grant);
      } catch (error) {
        if (error instanceof PortalUploadError) {
          if (error.code === "PHI_NOT_ENABLED") {
            await auditService.record({
              actorId: auth.actorId,
              organizationId: auth.organizationId,
              facilityId: auth.facilityId,
              resourceType: "portal_document",
              resourceId: null,
              action: "PORTAL_DOCUMENT_PHI_BLOCKED",
              ipAddress: auditCtx.ipAddress,
              userAgent: auditCtx.userAgent,
              metadata: {
                category: body.category,
                mimeType: body.mime_type,
              },
            });
          }

          return res.status(error.status).json({
            error: error.message,
            code: error.code,
          });
        }

        if (isDatabaseConnectionError(error)) {
          return res.status(503).json({
            error: "Database is temporarily unavailable. Please try again shortly.",
            code: "DATABASE_UNREACHABLE",
          });
        }

        console.error("[Portal] POST /api/portal/documents/upload-url error:", error);
        return res.status(500).json({
          error: "Failed to prepare document upload.",
          code: "INTERNAL_ERROR",
        });
      }
    }
  );

  /**
   * POST /api/portal/documents
   * Registers a private document uploaded to the resident's own scoped object key.
   */
  router.post(
    "/api/portal/documents",
    validate({ body: registerPortalDocumentSchema }),
    async (req, res) => {
      const auth = getAuthContext(res);
      const body = req.body as RegisterPortalDocumentInput;
      const uploadService = resolveUploadService(req);
      const auditCtx = extractRequestAuditContext(req);

      try {
        const validated = uploadService.validateDocumentUpload({
          mimeType: body.mime_type,
          fileSizeBytes: body.file_size_bytes,
          category: body.category,
          containsPhi: body.contains_phi,
        });

        if (
          !uploadService.isValidScopedObjectKey(
            body.storage_key,
            auth.organizationId,
            auth.userId
          )
        ) {
          return res.status(403).json({
            error: "Storage key is outside your authorized portal namespace.",
            code: "FORBIDDEN_STORAGE_KEY",
          });
        }

        const bucket = uploadService.getBucketName();
        if (!bucket) {
          return res.status(503).json({
            error: "Private document storage bucket is not configured.",
            code: "STORAGE_NOT_CONFIGURED",
          });
        }

        const exists = await store.hasPortalDocumentWithStorageKey(
          auth.organizationId,
          body.storage_key
        );

        if (exists) {
          return res.status(409).json({
            error: "A document with this storage key has already been registered.",
            code: "DUPLICATE_DOCUMENT",
          });
        }

        const id = crypto.randomUUID();
        const now = new Date().toISOString();

        const created = (await store.createPortalDocument({
          id,
          organizationId: auth.organizationId,
          userId: auth.userId,
          facilityId: auth.facilityId ?? null,
          category: body.category,
          containsPhi: validated.containsPhi,
          fileName: body.file_name,
          mimeType: validated.mimeType,
          fileSizeBytes: body.file_size_bytes,
          storageBucket: bucket,
          storageKey: body.storage_key,
          notes: body.notes ?? null,
          now,
        })) as PortalDocumentRecord;

        await auditService.record({
          actorId: auth.actorId,
          organizationId: auth.organizationId,
          facilityId: auth.facilityId,
          resourceType: "portal_document",
          resourceId: id,
          action: "PORTAL_DOCUMENT_REGISTERED",
          ipAddress: auditCtx.ipAddress,
          userAgent: auditCtx.userAgent,
          metadata: {
            category: body.category,
            containsPhi: validated.containsPhi,
            mimeType: validated.mimeType,
            fileSizeBytes: body.file_size_bytes,
            storageKey: body.storage_key,
          },
        });

        return res.status(201).json({ document: created });
      } catch (error) {
        if (error instanceof PortalUploadError) {
          if (error.code === "PHI_NOT_ENABLED") {
            await auditService.record({
              actorId: auth.actorId,
              organizationId: auth.organizationId,
              facilityId: auth.facilityId,
              resourceType: "portal_document",
              resourceId: null,
              action: "PORTAL_DOCUMENT_PHI_BLOCKED",
              ipAddress: auditCtx.ipAddress,
              userAgent: auditCtx.userAgent,
              metadata: {
                category: body.category,
                mimeType: body.mime_type,
              },
            });
          }

          return res.status(error.status).json({
            error: error.message,
            code: error.code,
          });
        }

        if (isDatabaseConnectionError(error)) {
          return res.status(503).json({
            error: "Database is temporarily unavailable. Please try again shortly.",
            code: "DATABASE_UNREACHABLE",
          });
        }

        console.error("[Portal] POST /api/portal/documents error:", error);
        return res.status(500).json({
          error: "Failed to register portal document.",
          code: "INTERNAL_ERROR",
        });
      }
    }
  );

  return router;
}
