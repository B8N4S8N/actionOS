import crypto from "crypto";
import { Type } from "@google/genai";
import { getAiClient } from "./ai.js";
import type { InventoryItemRecord } from "./inventory.js";

export type ProfileConfidence = "high" | "medium" | "low";
export type ProfileMatchStatus = "new_product" | "existing_restock";
export type ProfileAction = "create_new" | "restock_existing";

export interface GenerativeAiClient {
  models: {
    generateContent: (params: {
      model: string;
      contents: unknown;
      config?: Record<string, unknown>;
    }) => Promise<{ text?: string | null }>;
  };
}

export interface Stage1DetectedProduct {
  raw_label_text: string;
  product_name_guess: string;
  brand_guess: string | null;
  barcode_digits: string | null;
  pack_or_unit_size: string | null;
  condition_or_expiry_cues: string | null;
  visible_quantity: number;
  visual_cues: string;
  extraction_confidence: ProfileConfidence;
}

export interface Stage1VisionResult {
  scene_summary: string;
  products: Stage1DetectedProduct[];
}

export interface ProposedProductProfile {
  temp_id: string;
  action: ProfileAction;
  match_status: ProfileMatchStatus;
  matched_item_id: string | null;
  matched_item_name: string | null;
  matched_current_quantity: number | null;
  match_reason: string | null;
  name: string;
  brand: string;
  category: string;
  sku_upc: string;
  unit: string;
  unit_size: string;
  suggested_min_threshold: number;
  storage_notes: string;
  description: string;
  tags: string[];
  estimated_quantity: number;
  confidence: ProfileConfidence;
  agent_reasoning: string;
  condition_notes: string | null;
}

export interface ProposeProductProfilesInput {
  imageBase64: string;
  mimeType?: string;
  facilityId: string | null;
  barcode?: string | null;
  staffNotes?: string | null;
  source?: "ai_camera" | "ai_upload";
  existingCatalog: InventoryItemRecord[];
  /**
   * Optional injectable AI client for deterministic tests.
   * When omitted, resolves via `getAiClient()`.
   */
  aiClient?: GenerativeAiClient | null;
}

export interface ProposeProductProfilesSuccess {
  ok: true;
  status: 200;
  payload: {
    status: "proposal";
    requires_confirmation: true;
    facility_id: string | null;
    pipeline: {
      stages_completed: string[];
      detected_count: number;
      matched_existing_count: number;
      new_profile_count: number;
      model: string;
      scene_summary: string;
    };
    profiles: ProposedProductProfile[];
  };
}

export interface ProposeProductProfilesUnavailable {
  ok: false;
  status: 503;
  payload: {
    error: string;
    code: "AI_UNAVAILABLE";
    manualFallbackAllowed: true;
    fallback: "manual";
    facility_id: string | null;
    draft_profiles: ProposedProductProfile[];
  };
}

export type ProposeProductProfilesOutcome =
  | ProposeProductProfilesSuccess
  | ProposeProductProfilesUnavailable;

function getProfileAgentModelName(): string {
  return (
    process.env.GEMINI_VISION_MODEL?.trim() ||
    process.env.GEMINI_MODEL?.trim() ||
    "gemini-2.5-flash"
  );
}

export function normalizeCatalogText(value: string | null | undefined): string {
  if (!value) return "";
  return value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
    .replace(/\s+/g, " ");
}

export function normalizeSkuCode(value: string | null | undefined): string {
  if (!value) return "";
  return value.toLowerCase().replace(/[^a-z0-9]/g, "");
}

function tokenizeNormalized(value: string): string[] {
  return normalizeCatalogText(value)
    .split(" ")
    .filter((token) => token.length >= 2);
}

function computeTokenSimilarity(a: string, b: string): number {
  const tokensA = new Set(tokenizeNormalized(a));
  const tokensB = new Set(tokenizeNormalized(b));
  if (tokensA.size === 0 || tokensB.size === 0) return 0;
  let overlap = 0;
  for (const token of tokensA) {
    if (tokensB.has(token)) overlap += 1;
  }
  const union = new Set([...tokensA, ...tokensB]).size;
  return union > 0 ? overlap / union : 0;
}

export interface CatalogMatchResult {
  item: InventoryItemRecord;
  reason: string;
}

export function findCatalogMatch(
  catalog: InventoryItemRecord[],
  candidate: {
    matched_item_id?: string | null;
    sku_upc?: string | null;
    name?: string | null;
    brand?: string | null;
  }
): CatalogMatchResult | null {
  // 1. Verify an AI-proposed item ID exists in the tenant/facility-scoped catalog
  if (candidate.matched_item_id) {
    const byId = catalog.find((item) => item.id === candidate.matched_item_id);
    if (byId) {
      return { item: byId, reason: "Matched existing catalog item" };
    }
  }

  // 2. Exact SKU / UPC / QR code match
  const normalizedSku = normalizeSkuCode(candidate.sku_upc);
  if (normalizedSku.length >= 4) {
    const bySku = catalog.find(
      (item) =>
        normalizeSkuCode(item.sku_upc) === normalizedSku ||
        normalizeSkuCode(item.qr_data) === normalizedSku
    );
    if (bySku) {
      return {
        item: bySku,
        reason: `Exact SKU/UPC match (${bySku.sku_upc ?? bySku.qr_data})`,
      };
    }
  }

  // 3. Normalized name match (exact or strong brand+name overlap)
  const normCandidateName = normalizeCatalogText(candidate.name);
  const normCandidateWithBrand = normalizeCatalogText(
    [candidate.brand, candidate.name].filter(Boolean).join(" ")
  );

  if (normCandidateName.length >= 2) {
    for (const item of catalog) {
      const normItemName = normalizeCatalogText(item.item_name);
      const normItemWithBrand = normalizeCatalogText(
        [item.brand, item.item_name].filter(Boolean).join(" ")
      );

      if (
        normItemName === normCandidateName ||
        (normCandidateWithBrand && normItemName === normCandidateWithBrand) ||
        (normItemWithBrand && normItemWithBrand === normCandidateName) ||
        (normItemWithBrand &&
          normCandidateWithBrand &&
          normItemWithBrand === normCandidateWithBrand)
      ) {
        return {
          item,
          reason: `Normalized name match with "${item.item_name}"`,
        };
      }
    }

    // High token similarity (>= 0.8) for multi-word product titles
    let bestMatch: { item: InventoryItemRecord; score: number } | null = null;
    for (const item of catalog) {
      const score = Math.max(
        computeTokenSimilarity(normCandidateName, item.item_name),
        normCandidateWithBrand
          ? computeTokenSimilarity(normCandidateWithBrand, `${item.brand ?? ""} ${item.item_name}`)
          : 0
      );
      if (score >= 0.8 && (!bestMatch || score > bestMatch.score)) {
        bestMatch = { item, score };
      }
    }
    if (bestMatch) {
      return {
        item: bestMatch.item,
        reason: `Strong catalog name match with "${bestMatch.item.item_name}"`,
      };
    }
  }

  return null;
}

function parseImagePayload(
  imageBase64: string,
  explicitMimeType?: string
): { data: string; mimeType: string } {
  const dataUrlMatch = /^data:([a-zA-Z0-9/+.-]+);base64,([\s\S]+)$/.exec(
    imageBase64.trim()
  );
  const rawMime = explicitMimeType || dataUrlMatch?.[1] || "image/jpeg";
  const normalizedMime = rawMime.toLowerCase() === "image/jpg" ? "image/jpeg" : rawMime.toLowerCase();
  const rawData = dataUrlMatch ? dataUrlMatch[2] : imageBase64.trim();
  return {
    data: rawData.replace(/\s+/g, ""),
    mimeType: normalizedMime,
  };
}

function sanitizeConfidence(value: unknown): ProfileConfidence {
  if (value === "high" || value === "medium" || value === "low") {
    return value;
  }
  return "medium";
}

function sanitizeTags(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const clean: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string") continue;
    const trimmed = item.trim();
    if (!trimmed) continue;
    const key = trimmed.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      clean.push(trimmed.slice(0, 50));
    }
    if (clean.length >= 10) break;
  }
  return clean;
}

export function buildManualFallbackDrafts(params: {
  existingCatalog: InventoryItemRecord[];
  barcode?: string | null;
  staffNotes?: string | null;
  reason: string;
}): ProposedProductProfile[] {
  const barcode = params.barcode?.trim() || "";
  const staffNotes = params.staffNotes?.trim() || "";

  if (barcode) {
    const barcodeMatch = findCatalogMatch(params.existingCatalog, { sku_upc: barcode });
    if (barcodeMatch) {
      const item = barcodeMatch.item;
      return [
        {
          temp_id: `draft_${crypto.randomUUID().slice(0, 8)}`,
          action: "restock_existing",
          match_status: "existing_restock",
          matched_item_id: item.id,
          matched_item_name: item.item_name,
          matched_current_quantity: item.quantity,
          match_reason: barcodeMatch.reason,
          name: item.item_name,
          brand: item.brand ?? "",
          category: item.category || "Facility",
          sku_upc: item.sku_upc ?? barcode,
          unit: item.unit || "pcs",
          unit_size: item.unit_size ?? "",
          suggested_min_threshold: item.low_stock_limit ?? 10,
          storage_notes: item.storage_notes ?? "",
          description: staffNotes || item.description || "",
          tags: item.tags ?? [],
          estimated_quantity: 1,
          confidence: "low",
          agent_reasoning: `${params.reason} Matched existing catalog item "${item.item_name}" using provided barcode (${barcode}) for manual verification.`,
          condition_notes: null,
        },
      ];
    }
  }

  return [
    {
      temp_id: `draft_${crypto.randomUUID().slice(0, 8)}`,
      action: "create_new",
      match_status: "new_product",
      matched_item_id: null,
      matched_item_name: null,
      matched_current_quantity: null,
      match_reason: null,
      name: "",
      brand: "",
      category: "Facility",
      sku_upc: barcode,
      unit: "pcs",
      unit_size: "",
      suggested_min_threshold: 10,
      storage_notes: "",
      description: staffNotes,
      tags: [],
      estimated_quantity: 1,
      confidence: "low",
      agent_reasoning: `${params.reason} Pre-seeded a manual product profile template so you can complete and save it directly.`,
      condition_notes: null,
    },
  ];
}

const STAGE1_RESPONSE_SCHEMA = {
  type: Type.OBJECT,
  properties: {
    scene_summary: { type: Type.STRING },
    products: {
      type: Type.ARRAY,
      items: {
        type: Type.OBJECT,
        properties: {
          raw_label_text: { type: Type.STRING },
          product_name_guess: { type: Type.STRING },
          brand_guess: { type: Type.STRING },
          barcode_digits: { type: Type.STRING },
          pack_or_unit_size: { type: Type.STRING },
          condition_or_expiry_cues: { type: Type.STRING },
          visible_quantity: { type: Type.NUMBER },
          visual_cues: { type: Type.STRING },
          extraction_confidence: { type: Type.STRING },
        },
      },
    },
  },
};

const STAGE2_RESPONSE_SCHEMA = {
  type: Type.OBJECT,
  properties: {
    profiles: {
      type: Type.ARRAY,
      items: {
        type: Type.OBJECT,
        properties: {
          action: { type: Type.STRING },
          matched_item_id: { type: Type.STRING },
          match_reason: { type: Type.STRING },
          name: { type: Type.STRING },
          brand: { type: Type.STRING },
          category: { type: Type.STRING },
          sku_upc: { type: Type.STRING },
          unit: { type: Type.STRING },
          unit_size: { type: Type.STRING },
          suggested_min_threshold: { type: Type.NUMBER },
          storage_notes: { type: Type.STRING },
          description: { type: Type.STRING },
          tags: {
            type: Type.ARRAY,
            items: { type: Type.STRING },
          },
          estimated_quantity: { type: Type.NUMBER },
          confidence: { type: Type.STRING },
          agent_reasoning: { type: Type.STRING },
          condition_notes: { type: Type.STRING },
        },
      },
    },
  },
};

/**
 * Multi-stage agentic product profile synthesizer (DEC-16, DEC-08).
 *
 * Stage 1 (Vision Extraction): Inspects image to extract visible products, brand,
 * label text, barcode/UPC digits, pack/unit size, condition/expiration cues, and visible count.
 *
 * Stage 2 (Profile Enrichment & Deduplication): Matches detections against the
 * tenant's existing catalog (SKU/UPC or normalized name) and synthesizes full
 * structured product profiles ready for human review/edit before commit.
 *
 * Strictly propose-only: performs ZERO database mutations.
 */
export async function proposeProductProfiles(
  input: ProposeProductProfilesInput
): Promise<ProposeProductProfilesOutcome> {
  const ai = input.aiClient !== undefined ? input.aiClient : getAiClient();

  if (!ai) {
    return {
      ok: false,
      status: 503,
      payload: {
        error:
          "AI Product Profile Maker is not configured (GEMINI_API_KEY is unset). Complete the manual product profile draft below.",
        code: "AI_UNAVAILABLE",
        manualFallbackAllowed: true,
        fallback: "manual",
        facility_id: input.facilityId,
        draft_profiles: buildManualFallbackDrafts({
          existingCatalog: input.existingCatalog,
          barcode: input.barcode,
          staffNotes: input.staffNotes,
          reason: "AI vision service is not configured.",
        }),
      },
    };
  }

  const model = getProfileAgentModelName();
  const imagePayload = parseImagePayload(input.imageBase64, input.mimeType);
  const providedBarcode = input.barcode?.trim() || "";
  const staffNotes = input.staffNotes?.trim() || "";

  try {
    // -------------------------------------------------------------------------
    // Stage 1: Vision Extraction
    // -------------------------------------------------------------------------
    const stage1Prompt = [
      "You are Stage 1 (Vision Extraction) of an inventory Product Profile Maker for a nonprofit shelter and community operations facility.",
      "Carefully inspect the image and identify every distinct visible supply/product group.",
      "For each distinct product group, extract:",
      "- raw_label_text: literal visible text from packaging/labels",
      "- product_name_guess: concise product name",
      "- brand_guess: brand/manufacturer name if visible, else empty string",
      "- barcode_digits: visible UPC/EAN/SKU digits if readable, else empty string",
      "- pack_or_unit_size: pack count or container size (e.g., '24-pack / 16.9 oz bottles', '100-count box', '64 fl oz jug')",
      "- condition_or_expiry_cues: visible expiration/best-by dates, damaged box, sealed case, etc., else empty string",
      "- visible_quantity: integer count of visible units/packs/cases (>= 1)",
      "- visual_cues: brief visual description of packaging, color, or grouping",
      "- extraction_confidence: 'high', 'medium', or 'low'",
      providedBarcode ? `Staff also provided barcode/UPC context: "${providedBarcode}".` : "",
      staffNotes ? `Staff notes: "${staffNotes}".` : "",
      "Return ONLY valid JSON matching the schema. Do not invent products that are not visible.",
    ]
      .filter(Boolean)
      .join("\n");

    const stage1Response = await ai.models.generateContent({
      model,
      contents: [
        {
          role: "user",
          parts: [
            {
              inlineData: {
                data: imagePayload.data,
                mimeType: imagePayload.mimeType,
              },
            },
            { text: stage1Prompt },
          ],
        },
      ],
      config: {
        responseMimeType: "application/json",
        responseSchema: STAGE1_RESPONSE_SCHEMA,
      },
    });

    let stage1Parsed: Partial<Stage1VisionResult>;
    try {
      stage1Parsed = JSON.parse(stage1Response.text || "{}") as Partial<Stage1VisionResult>;
    } catch {
      throw new Error("Stage 1 vision extraction returned unreadable JSON.");
    }

    const rawProducts = Array.isArray(stage1Parsed.products) ? stage1Parsed.products : [];
    const stage1Detections: Stage1DetectedProduct[] = rawProducts
      .filter(
        (entry) =>
          entry &&
          ((typeof entry.product_name_guess === "string" && entry.product_name_guess.trim().length > 0) ||
            (typeof entry.raw_label_text === "string" && entry.raw_label_text.trim().length > 0))
      )
      .map((entry) => {
        const rawQty = Number(entry.visible_quantity ?? 1);
        return {
          raw_label_text: String(entry.raw_label_text ?? "").trim(),
          product_name_guess:
            String(entry.product_name_guess ?? "").trim() ||
            String(entry.raw_label_text ?? "").trim(),
          brand_guess:
            typeof entry.brand_guess === "string" && entry.brand_guess.trim()
              ? entry.brand_guess.trim()
              : null,
          barcode_digits:
            typeof entry.barcode_digits === "string" && entry.barcode_digits.trim()
              ? entry.barcode_digits.trim()
              : null,
          pack_or_unit_size:
            typeof entry.pack_or_unit_size === "string" && entry.pack_or_unit_size.trim()
              ? entry.pack_or_unit_size.trim()
              : null,
          condition_or_expiry_cues:
            typeof entry.condition_or_expiry_cues === "string" &&
            entry.condition_or_expiry_cues.trim()
              ? entry.condition_or_expiry_cues.trim()
              : null,
          visible_quantity: Number.isFinite(rawQty) && rawQty > 0 ? Math.round(rawQty) : 1,
          visual_cues: String(entry.visual_cues ?? "").trim(),
          extraction_confidence: sanitizeConfidence(entry.extraction_confidence),
        };
      });

    const sceneSummary =
      typeof stage1Parsed.scene_summary === "string" && stage1Parsed.scene_summary.trim()
        ? stage1Parsed.scene_summary.trim()
        : stage1Detections.length > 0
          ? `Detected ${stage1Detections.length} product group(s) in photo.`
          : "No distinct inventory products were clearly visible in the photo.";

    if (stage1Detections.length === 0) {
      return {
        ok: true,
        status: 200,
        payload: {
          status: "proposal",
          requires_confirmation: true,
          facility_id: input.facilityId,
          pipeline: {
            stages_completed: ["vision_extraction"],
            detected_count: 0,
            matched_existing_count: 0,
            new_profile_count: 0,
            model,
            scene_summary: sceneSummary,
          },
          profiles: [],
        },
      };
    }

    // -------------------------------------------------------------------------
    // Stage 2: Profile Enrichment & Catalog Deduplication
    // -------------------------------------------------------------------------
    const compactCatalog = input.existingCatalog.slice(0, 100).map((item) => ({
      id: item.id,
      item_name: item.item_name,
      brand: item.brand,
      category: item.category,
      sku_upc: item.sku_upc ?? item.qr_data,
      unit: item.unit,
      unit_size: item.unit_size,
      quantity: item.quantity,
      low_stock_limit: item.low_stock_limit,
    }));

    const stage2Prompt = [
      "You are Stage 2 (Profile Enrichment & Deduplication) of an inventory Product Profile Maker.",
      "Given the Stage 1 vision detections and the organization's existing inventory catalog below, build complete, clean, standardized product profiles.",
      "Rules:",
      "1. Deduplicate against Existing Catalog by SKU/UPC or normalized product name. If an item matches an existing catalog record, set action='restock_existing' and matched_item_id to that exact catalog item's id. Otherwise set action='create_new' and matched_item_id=''.",
      "2. Choose practical nonprofit operations categories such as 'Food', 'Facility', 'Donation', 'Hygiene', 'Medical', 'Clothing', or 'Cleaning'.",
      "3. Provide clear unit (e.g., 'cases', 'packs', 'bottles', 'boxes', 'pcs') and unit_size (e.g., '24-pack / 16.9 oz bottles').",
      "4. Suggest a realistic suggested_min_threshold (low-stock alert integer) and concise storage_notes (e.g., 'Keep dry, ambient temp' or 'Refrigerate after opening').",
      "5. Include 2-5 concise lowercase tags and a short plain-English agent_reasoning explaining how you derived the profile and match decision.",
      "6. Never fabricate a matched_item_id that is not present in Existing Catalog.",
      "",
      `Stage 1 Detections: ${JSON.stringify(stage1Detections)}`,
      `Provided Barcode Context: ${JSON.stringify(providedBarcode || null)}`,
      `Staff Notes: ${JSON.stringify(staffNotes || null)}`,
      `Existing Catalog: ${JSON.stringify(compactCatalog)}`,
      "",
      "Return ONLY valid JSON matching the schema.",
    ].join("\n");

    const stage2Response = await ai.models.generateContent({
      model,
      contents: stage2Prompt,
      config: {
        responseMimeType: "application/json",
        responseSchema: STAGE2_RESPONSE_SCHEMA,
      },
    });

    let stage2Parsed: { profiles?: Array<Record<string, unknown>> };
    try {
      stage2Parsed = JSON.parse(stage2Response.text || "{}") as {
        profiles?: Array<Record<string, unknown>>;
      };
    } catch {
      throw new Error("Stage 2 profile enrichment returned unreadable JSON.");
    }

    const rawProfiles = Array.isArray(stage2Parsed.profiles) ? stage2Parsed.profiles : [];
    if (rawProfiles.length === 0) {
      throw new Error("Stage 2 profile enrichment returned no product profiles.");
    }

    // Server-side deterministic verification & catalog reconciliation
    const synthesizedProfiles: ProposedProductProfile[] = rawProfiles
      .filter((entry) => entry && typeof entry.name === "string" && entry.name.trim().length > 0)
      .map((entry, idx) => {
        const detectionFallback = stage1Detections[idx];
        const rawName = String(entry.name).trim();
        const rawBrand =
          typeof entry.brand === "string" && entry.brand.trim()
            ? entry.brand.trim()
            : detectionFallback?.brand_guess ?? "";
        const rawSku =
          typeof entry.sku_upc === "string" && entry.sku_upc.trim()
            ? entry.sku_upc.trim()
            : detectionFallback?.barcode_digits ?? (idx === 0 ? providedBarcode : "");
        const candidateMatchedId =
          typeof entry.matched_item_id === "string" && entry.matched_item_id.trim()
            ? entry.matched_item_id.trim()
            : null;

        const verifiedMatch = findCatalogMatch(input.existingCatalog, {
          matched_item_id: candidateMatchedId,
          sku_upc: rawSku,
          name: rawName,
          brand: rawBrand,
        });

        const isExisting = Boolean(verifiedMatch);
        const matchedItem = verifiedMatch?.item ?? null;
        const aiMatchReason =
          typeof entry.match_reason === "string" && entry.match_reason.trim()
            ? entry.match_reason.trim()
            : null;

        const rawEstQty = Number(
          entry.estimated_quantity ?? detectionFallback?.visible_quantity ?? 1
        );
        const estimatedQuantity =
          Number.isFinite(rawEstQty) && rawEstQty > 0 ? Math.round(rawEstQty) : 1;

        const rawThreshold = Number(
          entry.suggested_min_threshold ?? matchedItem?.low_stock_limit ?? 10
        );
        const suggestedMinThreshold =
          Number.isFinite(rawThreshold) && rawThreshold >= 0 ? Math.round(rawThreshold) : 10;

        const rawReasoning =
          typeof entry.agent_reasoning === "string" && entry.agent_reasoning.trim()
            ? entry.agent_reasoning.trim()
            : isExisting && matchedItem
              ? `Matched visible item to existing catalog entry "${matchedItem.item_name}" (${verifiedMatch?.reason}).`
              : `Synthesized new product profile from extracted label cues${rawBrand ? ` (${rawBrand})` : ""}.`;

        const conditionNotes =
          typeof entry.condition_notes === "string" && entry.condition_notes.trim()
            ? entry.condition_notes.trim()
            : detectionFallback?.condition_or_expiry_cues ?? null;

        return {
          temp_id: `profile_${crypto.randomUUID().slice(0, 8)}`,
          action: isExisting ? "restock_existing" : "create_new",
          match_status: isExisting ? "existing_restock" : "new_product",
          matched_item_id: matchedItem?.id ?? null,
          matched_item_name: matchedItem?.item_name ?? null,
          matched_current_quantity: matchedItem?.quantity ?? null,
          match_reason: isExisting ? aiMatchReason ?? verifiedMatch?.reason ?? null : null,
          name: rawName,
          brand: rawBrand || matchedItem?.brand || "",
          category:
            typeof entry.category === "string" && entry.category.trim()
              ? entry.category.trim()
              : matchedItem?.category || "Facility",
          sku_upc: rawSku || matchedItem?.sku_upc || "",
          unit:
            typeof entry.unit === "string" && entry.unit.trim()
              ? entry.unit.trim()
              : matchedItem?.unit || "pcs",
          unit_size:
            typeof entry.unit_size === "string" && entry.unit_size.trim()
              ? entry.unit_size.trim()
              : detectionFallback?.pack_or_unit_size || matchedItem?.unit_size || "",
          suggested_min_threshold: suggestedMinThreshold,
          storage_notes:
            typeof entry.storage_notes === "string" && entry.storage_notes.trim()
              ? entry.storage_notes.trim()
              : matchedItem?.storage_notes || "",
          description:
            typeof entry.description === "string" && entry.description.trim()
              ? entry.description.trim()
              : matchedItem?.description || staffNotes || "",
          tags: sanitizeTags(entry.tags),
          estimated_quantity: estimatedQuantity,
          confidence: sanitizeConfidence(
            entry.confidence ?? detectionFallback?.extraction_confidence
          ),
          agent_reasoning: rawReasoning,
          condition_notes: conditionNotes,
        };
      });

    const matchedExistingCount = synthesizedProfiles.filter(
      (p) => p.match_status === "existing_restock"
    ).length;

    return {
      ok: true,
      status: 200,
      payload: {
        status: "proposal",
        requires_confirmation: true,
        facility_id: input.facilityId,
        pipeline: {
          stages_completed: ["vision_extraction", "profile_enrichment_dedup"],
          detected_count: synthesizedProfiles.length,
          matched_existing_count: matchedExistingCount,
          new_profile_count: synthesizedProfiles.length - matchedExistingCount,
          model,
          scene_summary: sceneSummary,
        },
        profiles: synthesizedProfiles,
      },
    };
  } catch (error) {
    console.error("[ProductProfileAgent] AI synthesis failed:", error);
    const reason =
      error instanceof Error && error.message
        ? error.message
        : "AI product profile synthesis failed.";
    return {
      ok: false,
      status: 503,
      payload: {
        error:
          "AI Product Profile Maker is temporarily unavailable. Complete the pre-seeded product profile manually below.",
        code: "AI_UNAVAILABLE",
        manualFallbackAllowed: true,
        fallback: "manual",
        facility_id: input.facilityId,
        draft_profiles: buildManualFallbackDrafts({
          existingCatalog: input.existingCatalog,
          barcode: input.barcode,
          staffNotes: input.staffNotes,
          reason: `AI synthesis unavailable (${reason}).`,
        }),
      },
    };
  }
}
