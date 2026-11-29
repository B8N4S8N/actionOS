import crypto from "crypto";
import { Type } from "@google/genai";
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
import type { RateLimiters } from "../middleware/rate-limit.js";
import { extractRequestAuditContext } from "../middleware/request-context.js";
import { validate } from "../middleware/validate.js";
import { getAiClient } from "../services/ai.js";
import { createAuditService, type AuditService } from "../services/audit.js";
import {
  formatMinimalClientLookupRow,
  hasOrgWideClientOverride,
} from "../services/caseload.js";
import {
  decryptLegacyCompatible,
  detectPhiInText,
  encryptField,
  encryptNullable,
  findPresentClientPhiFields,
  isPhiEnabledAsync,
  PHI_DISABLED_MESSAGE,
  PhiCryptoError,
  sanitizeForAiPrompt,
} from "../services/crypto.js";
import {
  aiResourcesBodySchema,
  manualOutreachCreateSchema,
  outreachAiDraftSchema,
  outreachConfirmSchema,
} from "../validation/clients-outreach.js";

export interface ManualResourceRecommendation {
  category: string;
  title: string;
  description: string;
  contactHint: string;
}

const GENERAL_MANUAL_RESOURCES: readonly ManualResourceRecommendation[] = [
  {
    category: "Housing & Shelter",
    title: "Coordinated Entry & Emergency Shelter Directory",
    description:
      "Connect residents with local continuum-of-care coordinated entry, emergency beds, and transitional housing waitlists.",
    contactHint: "Dial 211 or check local Continuum of Care intake desk",
  },
  {
    category: "Food & Basic Needs",
    title: "Regional Food Pantry & Hygiene Supply Network",
    description:
      "Daily meal services, emergency food boxes, cold-weather gear, and personal hygiene kits.",
    contactHint: "Local food bank locator / 211 Community Resource Line",
  },
  {
    category: "Benefits & Identification",
    title: "Document Recovery & Benefits Navigation",
    description:
      "Assistance obtaining state ID vouchers, birth certificates, SNAP, Medicaid, and Social Security documentation.",
    contactHint: "County Human Services / Legal Aid Clinic",
  },
  {
    category: "Employment & Transit",
    title: "Workforce Readiness & Transit Pass Program",
    description:
      "Job placement referrals, resume support, work attire vouchers, and subsidized bus passes.",
    contactHint: "State Workforce Center / Municipal Transit Assistance",
  },
];

function selectManualResources(text: string, needs: string[]): ManualResourceRecommendation[] {
  const combined = `${text} ${needs.join(" ")}`.toLowerCase();
  const matched = GENERAL_MANUAL_RESOURCES.filter((r) => {
    const tokens = r.category.toLowerCase().split(/\W+/).filter((t) => t.length > 3);
    return tokens.some((tok) => combined.includes(tok));
  });
  return matched.length > 0 ? matched : [...GENERAL_MANUAL_RESOURCES];
}

function getAiModelName(): string {
  return process.env.GEMINI_MODEL?.trim() || "gemini-2.5-flash";
}

function normalizeStringList(value: string[] | string | null | undefined): string[] {
  if (!value) return [];
  if (Array.isArray(value)) {
    return value.map((item) => item.trim()).filter(Boolean);
  }
  return value
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
}

function handleOutreachError(res: Response, error: unknown, fallbackMessage: string): Response {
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
  console.error("[Outreach] Unexpected error:", error);
  return res.status(500).json({
    error: fallbackMessage,
    code: "OUTREACH_ERROR",
  });
}

export function createOutreachRouter(
  storeOrDb: OperationalStore | Database.Database,
  guards: AuthGuards,
  rateLimiters: RateLimiters,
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
      throw new Error("AuditService is required when running outreach router on PostgreSQL.");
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
   * Lists outreach interactions scoped to the caller's organization and caseload.
   */
  router.get(
    "/api/outreach",
    guards.requireAuth,
    guards.requireTenant,
    guards.requireCapability("outreach:read"),
    async (req, res) => {
      try {
        const authContext = getAuthContext(res);
        const orgWide = hasOrgWideClientOverride(authContext);

        const rawInteractions = await store.listOutreachInteractions(authContext, orgWide);

        const interactions = rawInteractions.map((row) => ({
          ...row,
          notes:
            typeof row.notes === "string"
              ? (decryptLegacyCompatible(row.notes).plaintext ?? "")
              : "",
        }));

        await recordAudit(req, {
          action: "PHI_READ",
          resourceType: "outreach_interaction",
          metadata: {
            operation: "list",
            scope: orgWide ? "org_wide" : "caseload",
            count: interactions.length,
          },
        });

        return res.json(interactions);
      } catch (error) {
        return handleOutreachError(res, error, "Failed to load outreach interactions.");
      }
    }
  );

  /**
   * Propose-only AI outreach draft generator (`DEC-08` & `DEC-06`).
   * NEVER writes to `Clients` or `Outreach_Interactions` until staff explicitly
   * review, edit, and call `POST /api/outreach/confirm`.
   * Mounted on both `/api/outreach/ai-draft` and `/api/outreach/ai-log` so legacy
   * clients cannot trigger silent auto-commits.
   */
  const handleOutreachAiDraft = async (req: Request, res: Response) => {
    try {
      const authContext = getAuthContext(res);
      const { note, location_desc } = req.body as {
        note: string;
        location_desc?: string | null;
      };

      if (!(await isPhiEnabledAsync(store, authContext.organizationId))) {
        await recordAudit(req, {
          action: "PHI_AI_BLOCKED",
          resourceType: "outreach_draft",
          metadata: { reason: "PHI_NOT_ENABLED" },
        });
        return res.status(403).json({
          error: PHI_DISABLED_MESSAGE,
          code: "PHI_NOT_ENABLED",
          manualFallbackAvailable: true,
          manualEndpoint: "/api/outreach",
        });
      }

      const ai = getAiClient();
      if (!ai) {
        return res.status(503).json({
          error:
            "AI outreach extraction is currently unavailable (GEMINI_API_KEY is not configured). Please review and save the outreach log manually.",
          code: "AI_UNAVAILABLE",
          manualFallbackAvailable: true,
          manualEndpoint: "/api/outreach",
        });
      }

      const prompt = `
        You are an AI drafting assistant for a homeless outreach team.
        Extract structured draft fields from the interaction note for human review.
        Do not invent facts; leave unmentioned fields null or empty.

        Note: "${note}"
      `;

      let extracted: Record<string, unknown>;
      try {
        const response = await ai.models.generateContent({
          model: getAiModelName(),
          contents: prompt,
          config: {
            responseMimeType: "application/json",
            responseSchema: {
              type: Type.OBJECT,
              properties: {
                firstName: { type: Type.STRING, description: "First name of the client" },
                lastName: { type: Type.STRING, description: "Last name of the client" },
                age: { type: Type.STRING, description: "Age or DOB of the client" },
                gender: { type: Type.STRING, description: "Gender of the client" },
                identity: { type: Type.STRING, description: "Identity or pronouns" },
                phone: { type: Type.STRING, description: "Phone number" },
                medical_issues: {
                  type: Type.STRING,
                  description: "Any medical issues or diseases mentioned",
                },
                addictions: { type: Type.STRING, description: "Any addictions mentioned" },
                medications: { type: Type.STRING, description: "Any medications mentioned" },
                services_provided: {
                  type: Type.ARRAY,
                  items: { type: Type.STRING },
                  description: "List of services provided (e.g., food, shower, kit)",
                },
                tags: {
                  type: Type.ARRAY,
                  items: { type: Type.STRING },
                  description: "Any relevant tags for the client",
                },
              },
            },
          },
        });
        extracted = JSON.parse(response.text || "{}") as Record<string, unknown>;
      } catch (aiError) {
        console.error("[Outreach] AI draft extraction failed:", aiError);
        return res.status(503).json({
          error:
            "AI outreach extraction failed temporarily. Your note has been preserved—please save it manually.",
          code: "AI_UNAVAILABLE",
          manualFallbackAvailable: true,
          manualEndpoint: "/api/outreach",
        });
      }

      // Return ONLY minimal non-PHI candidate client matches so unassigned PHI is never exposed
      let candidateMatches: ReturnType<typeof formatMinimalClientLookupRow>[] = [];
      const extractedFirst =
        typeof extracted.firstName === "string" ? extracted.firstName.trim() : "";
      const extractedLast =
        typeof extracted.lastName === "string" ? extracted.lastName.trim() : "";

      if (extractedFirst) {
        const rows = await store.lookupClientsMinimal(authContext, {
          firstName: extractedFirst,
          lastName: extractedLast || undefined,
          limit: 10,
        });
        candidateMatches = rows.map(formatMinimalClientLookupRow);
      }

      const draftId = crypto.randomUUID();
      await recordAudit(req, {
        action: "OUTREACH_AI_DRAFT_GENERATED",
        resourceType: "outreach_draft",
        resourceId: draftId,
        metadata: {
          committed: false,
          candidateMatchCount: candidateMatches.length,
        },
      });

      return res.json({
        success: true,
        requiresConfirmation: true,
        committed: false,
        draft: {
          draftId,
          status: "PENDING_REVIEW",
          committed: false,
          note,
          location_desc: location_desc || "",
          extracted: {
            firstName: extractedFirst || "",
            lastName: extractedLast || "",
            age: typeof extracted.age === "string" ? extracted.age : "",
            gender: typeof extracted.gender === "string" ? extracted.gender : "",
            identity: typeof extracted.identity === "string" ? extracted.identity : "",
            phone: typeof extracted.phone === "string" ? extracted.phone : "",
            medical_issues:
              typeof extracted.medical_issues === "string" ? extracted.medical_issues : "",
            addictions: typeof extracted.addictions === "string" ? extracted.addictions : "",
            medications: typeof extracted.medications === "string" ? extracted.medications : "",
            services_provided: normalizeStringList(
              extracted.services_provided as string[] | string | null | undefined
            ),
            tags: normalizeStringList(extracted.tags as string[] | string | null | undefined),
          },
          candidateMatches,
        },
      });
    } catch (error) {
      return handleOutreachError(res, error, "Failed to generate outreach AI draft.");
    }
  };

  router.post(
    "/api/outreach/ai-draft",
    rateLimiters.aiRateLimiter,
    guards.requireAuth,
    guards.requireTenant,
    guards.requireCapability("outreach:write"),
    validate({ body: outreachAiDraftSchema }),
    handleOutreachAiDraft
  );

  router.post(
    "/api/outreach/ai-log",
    rateLimiters.aiRateLimiter,
    guards.requireAuth,
    guards.requireTenant,
    guards.requireCapability("outreach:write"),
    validate({ body: outreachAiDraftSchema }),
    handleOutreachAiDraft
  );

  /**
   * Shared human-confirmed commit handler for both `POST /api/outreach/confirm`
   * (AI-assisted draft after review/edit) and `POST /api/outreach` (direct manual entry).
   */
  const commitOutreachLog = async (
    req: Request,
    res: Response,
    options: { aiAssisted: boolean; draftId?: string | null }
  ) => {
    try {
      const authContext = getAuthContext(res);
      const body = req.body as {
        note: string;
        location_desc?: string | null;
        services_provided?: string[] | string | null;
        clientAction?: "none" | "link" | "create";
        client_id?: string | null;
        clientData?: {
          firstName: string;
          lastName?: string | null;
          gender?: string | null;
          identity?: string | null;
          phone?: string | null;
          medical_issues?: string | null;
          addictions?: string | null;
          medications?: string | null;
          tags?: string[] | string | null;
        } | null;
      };

      const clientAction = body.clientAction ?? "none";
      const clientData = body.clientData ?? null;
      const phiEnabled = await isPhiEnabledAsync(store, authContext.organizationId);

      // Enforce non-PHI pilot gate if staff attempt to persist sensitive client PHI fields
      if (clientData) {
        const presentPhi = findPresentClientPhiFields(clientData as Record<string, unknown>);
        if (presentPhi.length > 0 && !phiEnabled) {
          await recordAudit(req, {
            action: "PHI_WRITE_BLOCKED",
            resourceType: "outreach_interaction",
            metadata: {
              blockedFields: presentPhi,
              reason: "PHI_NOT_ENABLED",
            },
          });
          return res.status(403).json({
            error: PHI_DISABLED_MESSAGE,
            code: "PHI_NOT_ENABLED",
            blockedFields: presentPhi,
          });
        }
      }

      let resolvedClientId: string | null = null;

      if (clientAction === "link" && body.client_id) {
        const existingClient = await store.getClientOrgStatus(
          authContext.organizationId,
          body.client_id
        );

        if (!existingClient.exists) {
          return res.status(404).json({ error: "Client not found.", code: "NOT_FOUND" });
        }
        if (!existingClient.inOrganization || !existingClient.id) {
          return res.status(403).json({
            error: "Access denied: client belongs to a different organization.",
            code: "FORBIDDEN_TENANT",
          });
        }

        resolvedClientId = existingClient.id;

        // If staff also requested updating the linked client's profile/PHI, enforce caseload isolation
        if (clientData) {
          const access = await store.verifyClientCaseloadAccess(
            authContext,
            existingClient.id,
            hasOrgWideClientOverride(authContext)
          );
          if (!access.ok) {
            await recordAudit(req, {
              action: "PHI_ACCESS_DENIED",
              resourceType: "client",
              resourceId: existingClient.id,
              metadata: { reason: "FORBIDDEN_CASELOAD", operation: "outreach_confirm_update" },
            });
            return res.status(access.status ?? 403).json({
              error: access.error,
              code: access.code,
            });
          }

          const patch: UpdateClientFields = {};
          let hasUpdates = false;
          if (clientData.gender) {
            patch.gender = clientData.gender;
            hasUpdates = true;
          }
          if (clientData.identity) {
            patch.identity = clientData.identity;
            hasUpdates = true;
          }
          if (clientData.phone) {
            patch.phone = encryptNullable(clientData.phone);
            hasUpdates = true;
          }
          if (clientData.medical_issues) {
            patch.medical_issues = encryptNullable(clientData.medical_issues);
            hasUpdates = true;
          }
          if (clientData.addictions) {
            patch.addictions = encryptNullable(clientData.addictions);
            hasUpdates = true;
          }
          if (clientData.medications) {
            patch.medications = encryptNullable(clientData.medications);
            hasUpdates = true;
          }
          const tags = normalizeStringList(clientData.tags);
          if (tags.length > 0) {
            patch.tags = tags.join(", ");
            hasUpdates = true;
          }

          if (hasUpdates) {
            await store.updateClient(authContext.organizationId, resolvedClientId, patch);

            await recordAudit(req, {
              action: "PHI_WRITE",
              resourceType: "client",
              resourceId: resolvedClientId,
              metadata: {
                operation: "outreach_confirm_update",
                aiAssisted: options.aiAssisted,
              },
            });
          }
        }
      } else if (clientAction === "create" && clientData) {
        resolvedClientId = crypto.randomUUID();
        const tags = normalizeStringList(clientData.tags);

        await store.createClient({
          id: resolvedClientId,
          organizationId: authContext.organizationId,
          firstName: clientData.firstName,
          lastName: clientData.lastName?.trim() || "Unknown",
          animalInfo: null,
          summary: null,
          dob: null,
          gender: clientData.gender || null,
          identity: clientData.identity || null,
          phone: encryptNullable(clientData.phone),
          email: null,
          medicalIssues: encryptNullable(clientData.medical_issues),
          addictions: encryptNullable(clientData.addictions),
          medications: encryptNullable(clientData.medications),
          hmisId: null,
          imageUrl: null,
          roiStatus: "None",
          tags: tags.length > 0 ? tags.join(", ") : null,
          assignedCaseManagerId: authContext.userId,
          primaryFacilityId: authContext.facilityId ?? null,
          status: "active",
          assignedBy: authContext.userId,
        });

        await recordAudit(req, {
          action: "PHI_WRITE",
          resourceType: "client",
          resourceId: resolvedClientId,
          metadata: {
            operation: "outreach_confirm_create",
            aiAssisted: options.aiAssisted,
          },
        });
      }

      const interactionId = crypto.randomUUID();
      const servicesList = normalizeStringList(body.services_provided);
      const encryptedNotes = encryptField(body.note);

      await store.createOutreachInteraction({
        id: interactionId,
        organizationId: authContext.organizationId,
        facilityId: authContext.facilityId ?? null,
        clientId: resolvedClientId,
        userId: authContext.userId,
        locationDesc: body.location_desc?.trim() || "Unknown Location",
        servicesProvided: servicesList.length > 0 ? servicesList.join(", ") : null,
        notes: encryptedNotes,
        aiAssisted: options.aiAssisted,
        confirmedBy: authContext.userId,
      });

      await recordAudit(req, {
        action: "OUTREACH_LOG_CONFIRMED",
        resourceType: "outreach_interaction",
        resourceId: interactionId,
        metadata: {
          aiAssisted: options.aiAssisted,
          draftId: options.draftId ?? null,
          clientAction,
          clientId: resolvedClientId,
          servicesCount: servicesList.length,
        },
      });

      return res.status(201).json({
        success: true,
        interaction_id: interactionId,
        client_id: resolvedClientId,
        ai_assisted: options.aiAssisted,
        confirmed_by: authContext.userId,
      });
    } catch (error) {
      return handleOutreachError(res, error, "Failed to save outreach log.");
    }
  };

  router.post(
    "/api/outreach/confirm",
    guards.requireAuth,
    guards.requireTenant,
    guards.requireCapability("outreach:write"),
    validate({ body: outreachConfirmSchema }),
    (req, res) =>
      commitOutreachLog(req, res, {
        aiAssisted: req.body.aiAssisted !== false,
        draftId: req.body.draftId ?? null,
      })
  );

  router.post(
    "/api/outreach",
    guards.requireAuth,
    guards.requireTenant,
    guards.requireCapability("outreach:write"),
    validate({ body: manualOutreachCreateSchema }),
    (req, res) =>
      commitOutreachLog(req, res, {
        aiAssisted: false,
      })
  );

  /**
   * Repaired AI Resource Matching endpoint (`API-03`, `DEC-06`, `DEC-08`).
   * - Validates payload with Zod
   * - Enforces caseload isolation when `clientId` is supplied
   * - Blocks third-party AI calls containing resident PHI when `PHI_BAA_ENABLED` is off (`403 PHI_NOT_ENABLED`)
   * - Strips direct identifiers (`sanitizeForAiPrompt`) before calling Gemini
   * - Degrades gracefully with `503 AI_UNAVAILABLE` + manual resource directory fallback
   */
  router.post(
    "/api/ai/resources",
    rateLimiters.aiRateLimiter,
    guards.requireAuth,
    guards.requireTenant,
    guards.requireCapability("client:read"),
    validate({ body: aiResourcesBodySchema }),
    async (req, res) => {
      try {
        const authContext = getAuthContext(res);
        const { clientId, caseNotes, needs, location, requestId } = req.body as {
          clientId?: string | null;
          caseNotes?: string | null;
          needs: string[];
          location?: string | null;
          requestId?: string | null;
        };

        const knownNames: string[] = [];

        if (clientId) {
          const access = await store.verifyClientCaseloadAccess(
            authContext,
            clientId,
            hasOrgWideClientOverride(authContext)
          );
          if (!access.ok || !access.client) {
            if (access.code === "FORBIDDEN_CASELOAD") {
              await recordAudit(req, {
                action: "PHI_ACCESS_DENIED",
                resourceType: "client_ai_resources",
                resourceId: clientId,
                metadata: { reason: "FORBIDDEN_CASELOAD" },
              });
            }
            return res.status(access.status ?? 403).json({
              error: access.error,
              code: access.code,
              requestId: requestId ?? null,
              clientId,
            });
          }

          knownNames.push(
            access.client.firstName,
            access.client.lastName,
            `${access.client.firstName} ${access.client.lastName}`
          );

          await recordAudit(req, {
            action: "PHI_READ",
            resourceType: "client_ai_resources",
            resourceId: clientId,
            metadata: { operation: "ai_resources_lookup" },
          });
        }

        const rawNotes = (caseNotes ?? "").trim();
        const manualResources = selectManualResources(rawNotes, needs);
        const phiCheck = detectPhiInText(rawNotes, knownNames);
        const phiEnabled = await isPhiEnabledAsync(store, authContext.organizationId);

        if (phiCheck.hasPhi && !phiEnabled) {
          await recordAudit(req, {
            action: "PHI_AI_BLOCKED",
            resourceType: "client_ai_resources",
            resourceId: clientId ?? null,
            metadata: {
              reason: "PHI_NOT_ENABLED",
              detectedCategories: phiCheck.reasons,
            },
          });

          return res.status(403).json({
            error: PHI_DISABLED_MESSAGE,
            code: "PHI_NOT_ENABLED",
            reasons: phiCheck.reasons,
            requestId: requestId ?? null,
            clientId: clientId ?? null,
            fallbackAvailable: true,
            manualResources,
          });
        }

        const sanitizedNotes = sanitizeForAiPrompt(rawNotes, knownNames);
        const ai = getAiClient();

        if (!ai) {
          return res.status(503).json({
            error:
              "AI resource matching is currently unavailable (GEMINI_API_KEY is not configured). Use the manual resource directory below.",
            code: "AI_UNAVAILABLE",
            requestId: requestId ?? null,
            clientId: clientId ?? null,
            fallbackAvailable: true,
            manualResources,
          });
        }

        const modelName = getAiModelName();
        const promptParts = [
          "You are a nonprofit case-management resource navigation assistant.",
          "Suggest practical community service categories, referral steps, and eligibility questions for staff to review.",
          "Never assume facts not stated below and do not output medical diagnoses.",
        ];
        if (location) {
          promptParts.push(`General service area: ${sanitizeForAiPrompt(location)}`);
        }
        if (needs.length > 0) {
          promptParts.push(`Service categories needed: ${needs.join(", ")}`);
        }
        if (sanitizedNotes) {
          promptParts.push(`De-identified case summary: ${sanitizedNotes}`);
        }

        try {
          const response = await ai.models.generateContent({
            model: modelName,
            contents: promptParts.join("\n\n"),
          });

          const recommendations = (response.text || "").trim();

          await recordAudit(req, {
            action: "AI_RESOURCE_RECOMMENDATION",
            resourceType: "client_ai_resources",
            resourceId: clientId ?? null,
            metadata: {
              sanitized: true,
              needsCount: needs.length,
              model: modelName,
            },
          });

          return res.json({
            recommendations:
              recommendations ||
              "No specific AI suggestions were generated. Review the manual resource directory below.",
            sanitized: true,
            requiresHumanReview: true,
            clientId: clientId ?? null,
            requestId: requestId ?? null,
            model: modelName,
            manualResources,
          });
        } catch (aiError) {
          console.error("[AI Resources] Gemini invocation failed:", aiError);
          return res.status(503).json({
            error:
              "AI resource matching failed temporarily. Use the manual resource directory below.",
            code: "AI_UNAVAILABLE",
            requestId: requestId ?? null,
            clientId: clientId ?? null,
            fallbackAvailable: true,
            manualResources,
          });
        }
      } catch (error) {
        return handleOutreachError(res, error, "Failed to match resources.");
      }
    }
  );

  return router;
}
