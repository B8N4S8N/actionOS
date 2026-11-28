import crypto from "crypto";
import { Type } from "@google/genai";
import type Database from "better-sqlite3";
import { Router, type Request, type Response } from "express";
import type {
  ActionCommitResponse,
  ActionProposal,
  ActionProposeResponse,
  ActivityLogItem,
  HrProposal,
  HrProposalCommitResponse,
  HrProposalResponse,
  HrStaffAssignment,
  HrStaffMember,
  HrStaffResponse,
  LogsResponse,
  ProposedActionTask,
  TaskPriority,
  TasksResponse,
  WorkOrderTaskItem,
} from "../../shared/contracts.js";
import {
  getAuthContext,
  verifyFacilityAccess,
  type AuthGuards,
} from "../middleware/auth.js";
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
  db: Database.Database,
  injected?: AuditService
): AuditService {
  if (injected) return injected;
  const fromApp = req.app?.locals?.auditService as AuditService | undefined;
  if (fromApp) return fromApp;
  return createAuditService({ sqliteDb: db });
}

interface RawHrStaffRow {
  id: string;
  organization_id: string;
  email: string;
  firstName: string | null;
  lastName: string | null;
  status: string;
  role_id: string | null;
  role_name: string | null;
  location_id: string | null;
  location_name: string | null;
}

export function createOperationsRouter(
  db: Database.Database,
  guards: AuthGuards,
  rateLimiters: RateLimiters,
  injectedAuditService?: AuditService
): Router {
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
        const facilityCheck = verifyFacilityAccess(db, authContext, targetSiteId);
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
              (t): t is { description: string; assigned_to_role?: string; priority?: string; category?: string } =>
                Boolean(t && typeof t.description === "string" && t.description.trim().length > 0)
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
          const facilityCheck = verifyFacilityAccess(db, authContext, targetSiteId);
          if (!facilityCheck.ok) {
            return res.status(facilityCheck.status ?? 403).json({
              error: facilityCheck.error,
              code: facilityCheck.code,
            });
          }
        }

        const committed = db.transaction(() => {
          const logId = crypto.randomUUID();
          db.prepare(
            `
            INSERT INTO Logs (
              id, organization_id, user_id, site_id, raw_content, ai_summary, tags, needs_sync
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
          `
          ).run(
            logId,
            authContext.organizationId,
            authContext.userId,
            targetSiteId,
            raw_content,
            summary,
            JSON.stringify(tags ?? []),
            0
          );

          const createdTaskIds: string[] = [];
          const insertTask = db.prepare(
            `
            INSERT INTO Tasks_WorkOrders (
              id, organization_id, created_by, site_id, assigned_to_role, category, priority, title, description, status, linked_log_id
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          `
          );

          for (const task of tasks ?? []) {
            const taskId = crypto.randomUUID();
            insertTask.run(
              taskId,
              authContext.organizationId,
              authContext.userId,
              targetSiteId,
              task.assigned_to_role || "Facilities",
              task.category ?? null,
              normalizePriority(task.priority),
              task.title ?? null,
              task.description,
              "Open",
              logId
            );
            createdTaskIds.push(taskId);
          }

          const logRow = db
            .prepare("SELECT * FROM Logs WHERE id = ? AND organization_id = ?")
            .get(logId, authContext.organizationId) as ActivityLogItem;

          const taskRows =
            createdTaskIds.length > 0
              ? (db
                  .prepare(
                    "SELECT * FROM Tasks_WorkOrders WHERE linked_log_id = ? AND organization_id = ? ORDER BY rowid ASC"
                  )
                  .all(logId, authContext.organizationId) as WorkOrderTaskItem[])
              : [];

          return { logId, logRow, taskRows, createdTaskIds };
        })();

        const auditCtx = extractRequestAuditContext(req);
        const auditService = resolveAuditService(req, db, injectedAuditService);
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
            task_count: committed.taskRows.length,
            task_ids: committed.createdTaskIds,
          },
        });

        const payload: ActionCommitResponse = {
          success: true,
          log_id: committed.logId,
          log: committed.logRow,
          tasks: committed.taskRows,
          task_count: committed.taskRows.length,
        };
        return res.status(201).json(payload);
      } catch (error) {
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
    (_req, res) => {
      try {
        const authContext = getAuthContext(res);
        const query = (res.locals.validatedQuery ?? {}) as {
          status?: "Active" | "Pending" | "Disabled";
          location_id?: string;
          search?: string;
        };

        if (query.location_id) {
          const facilityCheck = verifyFacilityAccess(db, authContext, query.location_id);
          if (!facilityCheck.ok) {
            return res.status(facilityCheck.status ?? 403).json({
              error: facilityCheck.error,
              code: facilityCheck.code,
            });
          }
        }

        const rows = db
          .prepare(
            `
            SELECT
              u.id,
              u.organization_id,
              u.email,
              u.firstName,
              u.lastName,
              u.status,
              ua.role_id,
              r.name as role_name,
              ua.location_id,
              l.name as location_name
            FROM Users u
            LEFT JOIN User_Access ua
              ON u.id = ua.user_id AND ua.organization_id = ?
            LEFT JOIN Roles r
              ON ua.role_id = r.id
            LEFT JOIN Locations l
              ON ua.location_id = l.id AND l.organization_id = ?
            WHERE u.organization_id = ?
            ORDER BY COALESCE(u.lastName, u.email) ASC, COALESCE(u.firstName, '') ASC
          `
          )
          .all(
            authContext.organizationId,
            authContext.organizationId,
            authContext.organizationId
          ) as RawHrStaffRow[];

        const staffMap = new Map<string, HrStaffMember>();
        for (const row of rows) {
          let member = staffMap.get(row.id);
          if (!member) {
            member = {
              id: row.id,
              organization_id: row.organization_id,
              email: row.email,
              firstName: row.firstName ?? null,
              lastName: row.lastName ?? null,
              status: row.status || "Pending",
              role_id: null,
              role_name: null,
              location_id: null,
              location_name: null,
              assignments: [],
            };
            staffMap.set(row.id, member);
          }

          if (row.role_id && row.location_id) {
            const exists = member.assignments.some(
              (a) => a.role_id === row.role_id && a.location_id === row.location_id
            );
            if (!exists) {
              const assignment: HrStaffAssignment = {
                role_id: row.role_id,
                role_name: row.role_name ?? row.role_id,
                location_id: row.location_id,
                location_name: row.location_name ?? row.location_id,
              };
              member.assignments.push(assignment);
            }
          }
        }

        let users = Array.from(staffMap.values()).map((member) => {
          const primary = member.assignments[0] ?? null;
          return {
            ...member,
            role_id: primary?.role_id ?? null,
            role_name: primary?.role_name ?? null,
            location_id: primary?.location_id ?? null,
            location_name: primary?.location_name ?? null,
          };
        });

        if (!authContext.isOrgWide) {
          const allowedFacilities = new Set(authContext.facilityIds);
          users = users.filter(
            (u) =>
              u.assignments.length === 0 ||
              u.assignments.some((a) => allowedFacilities.has(a.location_id))
          );
        }

        if (query.location_id) {
          users = users.filter((u) =>
            u.assignments.some((a) => a.location_id === query.location_id)
          );
        }

        if (query.status) {
          users = users.filter((u) => u.status === query.status);
        }

        if (query.search && query.search.trim().length > 0) {
          const needle = query.search.trim().toLowerCase();
          users = users.filter((u) => {
            const haystack = [
              u.firstName,
              u.lastName,
              u.email,
              u.role_name,
              u.location_name,
              ...u.assignments.map((a) => `${a.role_name} ${a.location_name}`),
            ]
              .filter(Boolean)
              .join(" ")
              .toLowerCase();
            return haystack.includes(needle);
          });
        }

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
        res.json(payload);
      } catch (error) {
        console.error("GET /api/hr/staff error:", error);
        res.status(500).json({ error: "Failed to fetch HR staff directory", code: "HR_STAFF_ERROR" });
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
          const facilityCheck = verifyFacilityAccess(db, authContext, targetSiteId);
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
          const staffRow = db
            .prepare(
              "SELECT id, organization_id, firstName, lastName, email FROM Users WHERE id = ?"
            )
            .get(normalizedStaffId) as
            | {
                id: string;
                organization_id: string;
                firstName: string | null;
                lastName: string | null;
                email: string;
              }
            | undefined;

          if (!staffRow) {
            return res.status(404).json({
              error: "Selected staff member was not found.",
              code: "NOT_FOUND",
            });
          }
          if (staffRow.organization_id !== authContext.organizationId) {
            return res.status(403).json({
              error: "Access denied: staff member belongs to a different organization.",
              code: "FORBIDDEN_TENANT",
            });
          }
          staffMemberName =
            [staffRow.firstName, staffRow.lastName].filter(Boolean).join(" ").trim() ||
            staffRow.email;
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
                (t): t is { title?: string; description: string; assigned_to_role?: string; priority?: string } =>
                  Boolean(t && typeof t.description === "string" && t.description.trim().length > 0)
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
          const facilityCheck = verifyFacilityAccess(db, authContext, targetSiteId);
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
          const staffRow = db
            .prepare("SELECT id, organization_id FROM Users WHERE id = ?")
            .get(normalizedStaffId) as { id: string; organization_id: string } | undefined;
          if (!staffRow) {
            return res.status(404).json({
              error: "Selected staff member was not found.",
              code: "NOT_FOUND",
            });
          }
          if (staffRow.organization_id !== authContext.organizationId) {
            return res.status(403).json({
              error: "Access denied: staff member belongs to a different organization.",
              code: "FORBIDDEN_TENANT",
            });
          }
        }

        const committed = db.transaction(() => {
          const logId = crypto.randomUUID();
          db.prepare(
            `
            INSERT INTO Logs (
              id, organization_id, user_id, site_id, raw_content, ai_summary, tags, needs_sync
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
          `
          ).run(
            logId,
            authContext.organizationId,
            authContext.userId,
            targetSiteId,
            raw_content,
            summary,
            JSON.stringify(["HR"]),
            0
          );

          const createdTaskIds: string[] = [];
          const insertTask = db.prepare(
            `
            INSERT INTO Tasks_WorkOrders (
              id, organization_id, created_by, assigned_to, assigned_to_role, site_id, category, priority, title, description, status, linked_log_id
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          `
          );

          for (const task of tasks ?? []) {
            const taskId = crypto.randomUUID();
            insertTask.run(
              taskId,
              authContext.organizationId,
              authContext.userId,
              normalizedStaffId,
              task.assigned_to_role || "HR",
              targetSiteId,
              task.category || "HR",
              normalizePriority(task.priority),
              task.title ?? null,
              task.description,
              "Open",
              logId
            );
            createdTaskIds.push(taskId);
          }

          const logRow = db
            .prepare("SELECT * FROM Logs WHERE id = ? AND organization_id = ?")
            .get(logId, authContext.organizationId) as ActivityLogItem;

          const taskRows =
            createdTaskIds.length > 0
              ? (db
                  .prepare(
                    "SELECT * FROM Tasks_WorkOrders WHERE linked_log_id = ? AND organization_id = ? ORDER BY rowid ASC"
                  )
                  .all(logId, authContext.organizationId) as WorkOrderTaskItem[])
              : [];

          return { logId, logRow, taskRows, createdTaskIds };
        })();

        const auditCtx = extractRequestAuditContext(req);
        const auditService = resolveAuditService(req, db, injectedAuditService);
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
            task_count: committed.taskRows.length,
            task_ids: committed.createdTaskIds,
          },
        });

        const payload: HrProposalCommitResponse = {
          success: true,
          log_id: committed.logId,
          log: committed.logRow,
          tasks: committed.taskRows,
          task_count: committed.taskRows.length,
        };
        return res.status(201).json(payload);
      } catch (error) {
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
    (_req, res) => {
      try {
        const authContext = getAuthContext(res);
        const { site_id, limit } = (res.locals.validatedQuery ?? {}) as {
          site_id?: string;
          limit?: number;
        };

        if (site_id) {
          const facilityCheck = verifyFacilityAccess(db, authContext, site_id);
          if (!facilityCheck.ok) {
            return res.status(facilityCheck.status ?? 403).json({
              error: facilityCheck.error,
              code: facilityCheck.code,
            });
          }
        }

        const conditions: string[] = ["organization_id = ?"];
        const params: unknown[] = [authContext.organizationId];

        if (site_id) {
          conditions.push("site_id = ?");
          params.push(site_id);
        } else if (!authContext.isOrgWide) {
          if (authContext.facilityIds.length === 0) {
            return res.json({ logs: [] } satisfies LogsResponse);
          }
          const placeholders = authContext.facilityIds.map(() => "?").join(", ");
          conditions.push(`site_id IN (${placeholders})`);
          params.push(...authContext.facilityIds);
        }

        const query = `SELECT * FROM Logs WHERE ${conditions.join(" AND ")} ORDER BY created_at DESC, rowid DESC LIMIT ?`;
        params.push(limit ?? 50);

        const logs = db.prepare(query).all(...params) as ActivityLogItem[];
        res.json({ logs } satisfies LogsResponse);
      } catch (error) {
        console.error("GET /api/logs error:", error);
        res.status(500).json({ error: "Failed to fetch logs", code: "LOGS_FETCH_ERROR" });
      }
    }
  );

  router.get(
    "/api/tasks",
    guards.requireAuth,
    guards.requireTenant,
    guards.requireCapability("operations:read"),
    validate({ query: tasksQuerySchema }),
    (_req, res) => {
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
          const facilityCheck = verifyFacilityAccess(db, authContext, site_id);
          if (!facilityCheck.ok) {
            return res.status(facilityCheck.status ?? 403).json({
              error: facilityCheck.error,
              code: facilityCheck.code,
            });
          }
        }

        const conditions: string[] = ["organization_id = ?"];
        const params: unknown[] = [authContext.organizationId];

        if (site_id) {
          conditions.push("site_id = ?");
          params.push(site_id);
        } else if (!authContext.isOrgWide) {
          if (authContext.facilityIds.length === 0) {
            return res.json({ tasks: [] } satisfies TasksResponse);
          }
          const placeholders = authContext.facilityIds.map(() => "?").join(", ");
          conditions.push(`site_id IN (${placeholders})`);
          params.push(...authContext.facilityIds);
        }
        if (status) {
          conditions.push("status = ?");
          params.push(status);
        }
        if (assigned_to_role) {
          conditions.push("assigned_to_role = ?");
          params.push(assigned_to_role);
        }

        const query = `SELECT * FROM Tasks_WorkOrders WHERE ${conditions.join(" AND ")} ORDER BY created_at DESC, rowid DESC LIMIT ?`;
        params.push(limit ?? 50);

        const tasks = db.prepare(query).all(...params) as WorkOrderTaskItem[];
        res.json({ tasks } satisfies TasksResponse);
      } catch (error) {
        console.error("GET /api/tasks error:", error);
        res.status(500).json({ error: "Failed to fetch tasks", code: "TASKS_FETCH_ERROR" });
      }
    }
  );

  return router;
}
