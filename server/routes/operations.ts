import crypto from "crypto";
import { Type } from "@google/genai";
import type Database from "better-sqlite3";
import { Router, type Request, type Response } from "express";
import type {
  ActionCommitResponse,
  ActionProposal,
  ActionProposeResponse,
  HrProposal,
  HrProposalCommitResponse,
  HrProposalResponse,
  HrStaffResponse,
  LogsResponse,
  ProposedActionTask,
  TaskPriority,
  TasksResponse,
} from "../../shared/contracts.js";
import {
  resolveOperationalStore,
  type OperationalStore,
} from "../db/operational-store.js";
import { isDatabaseConnectionError } from "../db/postgres.js";
import { getAuthContext, type AuthGuards } from "../middleware/auth.js";
import type { RateLimiters } from "../middleware/rate-limit.js";
import { extractRequestAuditContext } from "../middleware/request-context.js";
import { validate } from "../middleware/validate.js";
import { getAiClient } from "../services/ai.js";
import { createAuditService, type AuditService } from "../services/audit.js";
import {
  actionCommitSchema,
  actionProposeSchema,
  hrProposalCommitSchema,
  hrProposalSchema,
  hrStaffQuerySchema,
} from "../validation/operations.js";
import { logsQuerySchema, tasksQuerySchema } from "../validation/schemas.js";

const VALID_PRIORITIES = new Set<TaskPriority>(["Low", "Medium", "High", "Critical"]);

function normalizePriority(value: unknown): TaskPriority {
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (VALID_PRIORITIES.has(trimmed as TaskPriority)) {
      return trimmed as TaskPriority;
    }
  }
  return "Medium";
}

function resolveAuditService(
  req: Request,
  store: OperationalStore,
  injected?: AuditService
): AuditService {
  if (injected) return injected;
  const fromApp = req.app?.locals?.auditService as AuditService | undefined;
  if (fromApp) return fromApp;
  if (store.sqliteDb) return createAuditService({ sqliteDb: store.sqliteDb });
  throw new Error("AuditService is required when running operations router on PostgreSQL.");
}

export function createOperationsRouter(
  storeOrDb: OperationalStore | Database.Database,
  guards: AuthGuards,
  rateLimiters: RateLimiters,
  injectedAuditService?: AuditService
): Router {
  const store = resolveOperationalStore(storeOrDb);
  const router = Router();

  /**
   * Human-in-the-loop AI proposal handler (`DEC-08`, `API-02`).
   * Drafts a structured summary, tags, and proposed tasks without writing to
   * the database. Callers must review/edit and explicitly confirm via
   * `POST /api/action/commit`.
   */
  const handleActionPropose = async (req: Request, res: Response) => {
    try {
      const authContext = getAuthContext(res);
      const { text, site_id } = req.body as {
        text: string;
        site_id?: string | null;
      };

      const targetSiteId = site_id || authContext.facilityId || null;
      if (targetSiteId) {
        const facilityCheck = await store.verifyFacilityAccess(authContext, targetSiteId);
        if (!facilityCheck.ok) {
          return res.status(facilityCheck.status ?? 403).json({
            error: facilityCheck.error,
            code: facilityCheck.code,
          });
        }
      }

      const ai = getAiClient();
      if (!ai) {
        return res.status(503).json({
          error: "AI service is not configured (GEMINI_API_KEY is unset)",
          code: "AI_UNAVAILABLE",
          manualFallbackAllowed: true,
        });
      }

      const aiResponse = await ai.models.generateContent({
        model: "gemini-3-flash-preview",
        contents: `Analyze this nonprofit operations shift note and draft a structured proposal for human review before anything is saved.
Note: ${text}

Return a JSON object with:
- summary: concise operational summary (1-3 sentences)
- tags: up to 5 short routing tags (e.g. "Facilities", "Maintenance", "Safety", "Inventory", "HR")
- tasks: array of follow-up work orders only if genuinely actionable; each with description, assigned_to_role ("Facilities", "Director", "Case Manager", "HR", "Outreach"), priority ("Low", "Medium", "High", "Critical"), and category.`,
        config: {
          responseMimeType: "application/json",
          responseSchema: {
            type: Type.OBJECT,
            properties: {
              summary: { type: Type.STRING },
              tags: { type: Type.ARRAY, items: { type: Type.STRING } },
              tasks: {
                type: Type.ARRAY,
                items: {
                  type: Type.OBJECT,
                  properties: {
                    description: { type: Type.STRING },
                    assigned_to_role: { type: Type.STRING },
                    priority: { type: Type.STRING },
                    category: { type: Type.STRING },
                  },
                  required: ["description"],
                },
              },
            },
            required: ["summary"],
          },
        },
      });

      let parsed: {
        summary?: string;
        tags?: unknown[];
        tasks?: Array<{
          description?: string;
          assigned_to_role?: string;
          priority?: string;
          category?: string;
        }>;
      } = {};
      try {
        parsed = JSON.parse(aiResponse.text || "{}");
      } catch {
        parsed = { summary: aiResponse.text?.trim() || text };
      }

      const summary =
        typeof parsed.summary === "string" && parsed.summary.trim().length > 0
          ? parsed.summary.trim()
          : text.trim();

      const tags = Array.isArray(parsed.tags)
        ? parsed.tags
            .filter((t): t is string => typeof t === "string" && t.trim().length > 0)
            .map((t) => t.trim())
            .slice(0, 10)
        : [];

      const tasks: ProposedActionTask[] = Array.isArray(parsed.tasks)
        ? parsed.tasks
            .filter(
              (
                t
              ): t is {
                description: string;
                assigned_to_role?: string;
                priority?: string;
                category?: string;
              } => Boolean(t && typeof t.description === "string" && t.description.trim().length > 0)
            )
            .map((t) => ({
              description: t.description.trim(),
              assigned_to_role:
                typeof t.assigned_to_role === "string" && t.assigned_to_role.trim().length > 0
                  ? t.assigned_to_role.trim()
                  : "Facilities",
              priority: normalizePriority(t.priority),
              category:
                typeof t.category === "string" && t.category.trim().length > 0
                  ? t.category.trim()
                  : undefined,
            }))
        : [];

      const proposal: ActionProposal = {
        proposal_id: crypto.randomUUID(),
        raw_content: text.trim(),
        site_id: targetSiteId,
        summary,
        tags,
        tasks,
        source: "ai",
        requires_confirmation: true,
      };

      const payload: ActionProposeResponse = {
        success: true,
        proposal,
      };
      return res.json(payload);
    } catch (error) {
      if (isDatabaseConnectionError(error)) {
        return res.status(503).json({
          error: "Database is temporarily unavailable. Please try again shortly.",
          code: "DATABASE_UNREACHABLE",
        });
      }
      console.error("Action propose API error:", error);
      return res.status(503).json({
        error: "AI service failed to draft proposal. You can continue with manual entry.",
        code: "AI_UNAVAILABLE",
        manualFallbackAllowed: true,
      });
    }
  };

  router.post(
    "/api/action",
    rateLimiters.aiRateLimiter,
    guards.requireAuth,
    guards.requireTenant,
    guards.requireCapability("operations:write"),
    validate({ body: actionProposeSchema }),
    handleActionPropose
  );

  router.post(
    "/api/action/propose",
    rateLimiters.aiRateLimiter,
    guards.requireAuth,
    guards.requireTenant,
    guards.requireCapability("operations:write"),
    validate({ body: actionProposeSchema }),
    handleActionPropose
  );

  router.post(
    "/api/action/commit",
    guards.requireAuth,
    guards.requireTenant,
    guards.requireCapability("operations:write"),
    validate({ body: actionCommitSchema }),
    async (req, res) => {
      try {
        const authContext = getAuthContext(res);
        const { site_id, raw_content, summary, tags, source, proposal_id, tasks } = req.body as {
          site_id?: string | null;
          raw_content: string;
          summary: string;
          tags: string[];
          source: "ai_reviewed" | "manual";
          proposal_id?: string | null;
          tasks: ProposedActionTask[];
        };

        const targetSiteId = site_id || authContext.facilityId || null;
        if (targetSiteId) {
          const facilityCheck = await store.verifyFacilityAccess(authContext, targetSiteId);
          if (!facilityCheck.ok) {
            return res.status(facilityCheck.status ?? 403).json({
              error: facilityCheck.error,
              code: facilityCheck.code,
            });
          }
        }

        const committed = await store.commitActionPlan({
          organizationId: authContext.organizationId,
          userId: authContext.userId,
          siteId: targetSiteId,
          rawContent: raw_content,
          summary,
          tags: tags ?? [],
          tasks: (tasks ?? []).map((task) => ({
            id: crypto.randomUUID(),
            title: task.title ?? null,
            description: task.description,
            assigned_to: null,
            assigned_to_role: task.assigned_to_role || "Facilities",
            category: task.category ?? null,
            priority: normalizePriority(task.priority),
          })),
        });

        const auditCtx = extractRequestAuditContext(req);
        const auditService = resolveAuditService(req, store, injectedAuditService);
        await auditService.record({
          actorId: authContext.userId,
          organizationId: authContext.organizationId,
          facilityId: targetSiteId,
          resourceType: "activity_log",
          resourceId: committed.logId,
          action: "ACTION_LOG_COMMITTED",
          ipAddress: auditCtx.ipAddress,
          userAgent: auditCtx.userAgent,
          metadata: {
            source,
            proposal_id: proposal_id ?? null,
            task_count: committed.tasks.length,
            task_ids: committed.taskIds,
          },
        });

        const payload: ActionCommitResponse = {
          success: true,
          log_id: committed.logId,
          log: committed.log,
          tasks: committed.tasks,
          task_count: committed.tasks.length,
        };
        return res.status(201).json(payload);
      } catch (error) {
        if (isDatabaseConnectionError(error)) {
          return res.status(503).json({
            error: "Database is temporarily unavailable. Please try again shortly.",
            code: "DATABASE_UNREACHABLE",
          });
        }
        console.error("POST /api/action/commit error:", error);
        return res.status(500).json({
          error: "Failed to save operational action",
          code: "ACTION_COMMIT_ERROR",
        });
      }
    }
  );

  // ==========================================================================
  // HR Staff Directory & Propose/Confirm Onboarding Actions (API-01, DEC-08)
  // ==========================================================================

  router.get(
    "/api/hr/staff",
    guards.requireAuth,
    guards.requireTenant,
    guards.requireCapability("users:read"),
    validate({ query: hrStaffQuerySchema }),
    async (_req, res) => {
      try {
        const authContext = getAuthContext(res);
        const query = (res.locals.validatedQuery ?? {}) as {
          status?: "Active" | "Pending" | "Disabled";
          location_id?: string;
          search?: string;
        };

        if (query.location_id) {
          const facilityCheck = await store.verifyFacilityAccess(authContext, query.location_id);
          if (!facilityCheck.ok) {
            return res.status(facilityCheck.status ?? 403).json({
              error: facilityCheck.error,
              code: facilityCheck.code,
            });
          }
        }

        const users = await store.listHrStaff(authContext.organizationId, {
          status: query.status,
          locationId: query.location_id,
          search: query.search,
          isOrgWide: authContext.isOrgWide,
          facilityIds: authContext.facilityIds,
        });

        const payload: HrStaffResponse = {
          users,
          stats: {
            activeStaff: users.filter((u) => u.status === "Active").length,
            pendingUsers: users.filter((u) => u.status === "Pending").length,
            disabledUsers: users.filter((u) => u.status === "Disabled").length,
            totalUsers: users.length,
          },
          organization_id: authContext.organizationId,
        };
        return res.json(payload);
      } catch (error) {
        if (isDatabaseConnectionError(error)) {
          return res.status(503).json({
            error: "Database is temporarily unavailable. Please try again shortly.",
            code: "DATABASE_UNREACHABLE",
          });
        }
        console.error("GET /api/hr/staff error:", error);
        return res
          .status(500)
          .json({ error: "Failed to fetch HR staff directory", code: "HR_STAFF_ERROR" });
      }
    }
  );

  router.post(
    "/api/hr/proposals",
    rateLimiters.aiRateLimiter,
    guards.requireAuth,
    guards.requireTenant,
    guards.requireCapability("operations:write"),
    validate({ body: hrProposalSchema }),
    async (req, res) => {
      try {
        const authContext = getAuthContext(res);
        const { prompt, staff_user_id, site_id } = req.body as {
          prompt: string;
          staff_user_id?: string | null;
          site_id?: string | null;
        };

        const targetSiteId = site_id || authContext.facilityId || null;
        if (targetSiteId) {
          const facilityCheck = await store.verifyFacilityAccess(authContext, targetSiteId);
          if (!facilityCheck.ok) {
            return res.status(facilityCheck.status ?? 403).json({
              error: facilityCheck.error,
              code: facilityCheck.code,
            });
          }
        }

        let staffMemberName: string | null = null;
        const normalizedStaffId =
          typeof staff_user_id === "string" && staff_user_id.trim().length > 0
            ? staff_user_id.trim()
            : null;

        if (normalizedStaffId) {
          const staffLookup = await store.getOrganizationUserById(
            authContext.organizationId,
            normalizedStaffId
          );

          if (!staffLookup.exists) {
            return res.status(404).json({
              error: "Selected staff member was not found.",
              code: "NOT_FOUND",
            });
          }
          if (!staffLookup.inOrganization || !staffLookup.user) {
            return res.status(403).json({
              error: "Access denied: staff member belongs to a different organization.",
              code: "FORBIDDEN_TENANT",
            });
          }
          staffMemberName =
            [staffLookup.user.firstName, staffLookup.user.lastName]
              .filter(Boolean)
              .join(" ")
              .trim() || staffLookup.user.email;
        }

        const ai = getAiClient();
        if (!ai) {
          return res.status(503).json({
            error: "AI service is not configured (GEMINI_API_KEY is unset)",
            code: "AI_UNAVAILABLE",
            manualFallbackAllowed: true,
          });
        }

        const aiResponse = await ai.models.generateContent({
          model: "gemini-3-flash-preview",
          contents: `Draft an HR onboarding or staffing action checklist for human review before committing.
${staffMemberName ? `Staff member: ${staffMemberName}\n` : ""}Request: ${prompt}

Return JSON with:
- summary: concise summary of the HR action plan
- tasks: array of actionable onboarding/HR checklist items with title, description, assigned_to_role (default "HR"), priority ("Low", "Medium", "High", "Critical").`,
          config: {
            responseMimeType: "application/json",
            responseSchema: {
              type: Type.OBJECT,
              properties: {
                summary: { type: Type.STRING },
                tasks: {
                  type: Type.ARRAY,
                  items: {
                    type: Type.OBJECT,
                    properties: {
                      title: { type: Type.STRING },
                      description: { type: Type.STRING },
                      assigned_to_role: { type: Type.STRING },
                      priority: { type: Type.STRING },
                    },
                    required: ["description"],
                  },
                },
              },
              required: ["summary"],
            },
          },
        });

        let parsed: {
          summary?: string;
          tasks?: Array<{
            title?: string;
            description?: string;
            assigned_to_role?: string;
            priority?: string;
          }>;
        } = {};
        try {
          parsed = JSON.parse(aiResponse.text || "{}");
        } catch {
          parsed = { summary: aiResponse.text?.trim() || prompt };
        }

        const tasks: ProposedActionTask[] = Array.isArray(parsed.tasks)
          ? parsed.tasks
              .filter(
                (
                  t
                ): t is {
                  title?: string;
                  description: string;
                  assigned_to_role?: string;
                  priority?: string;
                } => Boolean(t && typeof t.description === "string" && t.description.trim().length > 0)
              )
              .map((t) => ({
                title: t.title?.trim() || undefined,
                description: t.description.trim(),
                assigned_to_role: t.assigned_to_role?.trim() || "HR",
                priority: normalizePriority(t.priority),
                category: "HR",
              }))
          : [];

        const proposal: HrProposal = {
          proposal_id: crypto.randomUUID(),
          prompt: prompt.trim(),
          site_id: targetSiteId,
          staff_user_id: normalizedStaffId,
          staff_member_name: staffMemberName,
          summary: parsed.summary?.trim() || prompt.trim(),
          tasks,
          source: "ai",
          requires_confirmation: true,
        };

        const payload: HrProposalResponse = {
          success: true,
          proposal,
        };
        return res.json(payload);
      } catch (error) {
        if (isDatabaseConnectionError(error)) {
          return res.status(503).json({
            error: "Database is temporarily unavailable. Please try again shortly.",
            code: "DATABASE_UNREACHABLE",
          });
        }
        console.error("POST /api/hr/proposals error:", error);
        return res.status(503).json({
          error: "AI service failed to draft HR proposal. You can continue with manual entry.",
          code: "AI_UNAVAILABLE",
          manualFallbackAllowed: true,
        });
      }
    }
  );

  router.post(
    "/api/hr/proposals/commit",
    guards.requireAuth,
    guards.requireTenant,
    guards.requireCapability("operations:write"),
    validate({ body: hrProposalCommitSchema }),
    async (req, res) => {
      try {
        const authContext = getAuthContext(res);
        const { raw_content, summary, site_id, staff_user_id, source, proposal_id, tasks } =
          req.body as {
            raw_content: string;
            summary: string;
            site_id?: string | null;
            staff_user_id?: string | null;
            source: "ai_reviewed" | "manual";
            proposal_id?: string | null;
            tasks: ProposedActionTask[];
          };

        const targetSiteId = site_id || authContext.facilityId || null;
        if (targetSiteId) {
          const facilityCheck = await store.verifyFacilityAccess(authContext, targetSiteId);
          if (!facilityCheck.ok) {
            return res.status(facilityCheck.status ?? 403).json({
              error: facilityCheck.error,
              code: facilityCheck.code,
            });
          }
        }

        const normalizedStaffId =
          typeof staff_user_id === "string" && staff_user_id.trim().length > 0
            ? staff_user_id.trim()
            : null;
        if (normalizedStaffId) {
          const staffLookup = await store.getOrganizationUserById(
            authContext.organizationId,
            normalizedStaffId
          );
          if (!staffLookup.exists) {
            return res.status(404).json({
              error: "Selected staff member was not found.",
              code: "NOT_FOUND",
            });
          }
          if (!staffLookup.inOrganization) {
            return res.status(403).json({
              error: "Access denied: staff member belongs to a different organization.",
              code: "FORBIDDEN_TENANT",
            });
          }
        }

        const committed = await store.commitActionPlan({
          organizationId: authContext.organizationId,
          userId: authContext.userId,
          siteId: targetSiteId,
          rawContent: raw_content,
          summary,
          tags: ["HR"],
          tasks: (tasks ?? []).map((task) => ({
            id: crypto.randomUUID(),
            title: task.title ?? null,
            description: task.description,
            assigned_to: normalizedStaffId,
            assigned_to_role: task.assigned_to_role || "HR",
            category: task.category || "HR",
            priority: normalizePriority(task.priority),
          })),
        });

        const auditCtx = extractRequestAuditContext(req);
        const auditService = resolveAuditService(req, store, injectedAuditService);
        await auditService.record({
          actorId: authContext.userId,
          organizationId: authContext.organizationId,
          facilityId: targetSiteId,
          resourceType: "hr_action",
          resourceId: committed.logId,
          action: "HR_PROPOSAL_COMMITTED",
          ipAddress: auditCtx.ipAddress,
          userAgent: auditCtx.userAgent,
          metadata: {
            source,
            proposal_id: proposal_id ?? null,
            staff_user_id: normalizedStaffId,
            task_count: committed.tasks.length,
            task_ids: committed.taskIds,
          },
        });

        const payload: HrProposalCommitResponse = {
          success: true,
          log_id: committed.logId,
          log: committed.log,
          tasks: committed.tasks,
          task_count: committed.tasks.length,
        };
        return res.status(201).json(payload);
      } catch (error) {
        if (isDatabaseConnectionError(error)) {
          return res.status(503).json({
            error: "Database is temporarily unavailable. Please try again shortly.",
            code: "DATABASE_UNREACHABLE",
          });
        }
        console.error("POST /api/hr/proposals/commit error:", error);
        return res.status(500).json({
          error: "Failed to commit HR action plan",
          code: "HR_COMMIT_ERROR",
        });
      }
    }
  );

  // ==========================================================================
  // Operational Logs & Tasks Feeds
  // ==========================================================================

  router.get(
    "/api/logs",
    guards.requireAuth,
    guards.requireTenant,
    guards.requireCapability("operations:read"),
    validate({ query: logsQuerySchema }),
    async (_req, res) => {
      try {
        const authContext = getAuthContext(res);
        const { site_id, limit } = (res.locals.validatedQuery ?? {}) as {
          site_id?: string;
          limit?: number;
        };

        if (site_id) {
          const facilityCheck = await store.verifyFacilityAccess(authContext, site_id);
          if (!facilityCheck.ok) {
            return res.status(facilityCheck.status ?? 403).json({
              error: facilityCheck.error,
              code: facilityCheck.code,
            });
          }
        }

        const logs = await store.listActivityLogs(authContext.organizationId, {
          siteId: site_id ?? null,
          limit: limit ?? 50,
          isOrgWide: authContext.isOrgWide,
          facilityIds: authContext.facilityIds,
        });
        return res.json({ logs } satisfies LogsResponse);
      } catch (error) {
        if (isDatabaseConnectionError(error)) {
          return res.status(503).json({
            error: "Database is temporarily unavailable. Please try again shortly.",
            code: "DATABASE_UNREACHABLE",
          });
        }
        console.error("GET /api/logs error:", error);
        return res.status(500).json({ error: "Failed to fetch logs", code: "LOGS_FETCH_ERROR" });
      }
    }
  );

  router.get(
    "/api/tasks",
    guards.requireAuth,
    guards.requireTenant,
    guards.requireCapability("operations:read"),
    validate({ query: tasksQuerySchema }),
    async (_req, res) => {
      try {
        const authContext = getAuthContext(res);
        const { site_id, status, assigned_to_role, limit } =
          (res.locals.validatedQuery ?? {}) as {
            site_id?: string;
            status?: string;
            assigned_to_role?: string;
            limit?: number;
          };

        if (site_id) {
          const facilityCheck = await store.verifyFacilityAccess(authContext, site_id);
          if (!facilityCheck.ok) {
            return res.status(facilityCheck.status ?? 403).json({
              error: facilityCheck.error,
              code: facilityCheck.code,
            });
          }
        }

        const tasks = await store.listTasks(authContext.organizationId, {
          siteId: site_id ?? null,
          status,
          assignedToRole: assigned_to_role,
          limit: limit ?? 50,
          isOrgWide: authContext.isOrgWide,
          facilityIds: authContext.facilityIds,
        });
        return res.json({ tasks } satisfies TasksResponse);
      } catch (error) {
        if (isDatabaseConnectionError(error)) {
          return res.status(503).json({
            error: "Database is temporarily unavailable. Please try again shortly.",
            code: "DATABASE_UNREACHABLE",
          });
        }
        console.error("GET /api/tasks error:", error);
        return res.status(500).json({ error: "Failed to fetch tasks", code: "TASKS_FETCH_ERROR" });
      }
    }
  );

  return router;
}
