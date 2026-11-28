import React, { useEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  Barcode,
  Box,
  CheckCircle2,
  Info,
  Loader2,
  PackagePlus,
  Plus,
  RefreshCw,
  ShieldCheck,
  Sparkles,
  Tag,
  Trash2,
  X,
} from 'lucide-react';

export type ProductProfileConfidence = 'high' | 'medium' | 'low';
export type ProductProfileAction = 'create_new' | 'restock_existing';
export type ProductProfileMatchStatus = 'new_product' | 'existing_restock';

export interface CatalogItemSummary {
  id: string;
  item_name: string;
  brand?: string | null;
  category: string;
  quantity: number;
  unit: string;
  unit_size?: string | null;
  sku_upc?: string | null;
  low_stock_limit?: number;
  storage_notes?: string | null;
  description?: string | null;
  tags?: string[];
}

export interface ProposedProfileDraft {
  temp_id: string;
  action: ProductProfileAction;
  match_status: ProductProfileMatchStatus;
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
  confidence: ProductProfileConfidence;
  agent_reasoning: string;
  condition_notes?: string | null;
}

export interface EditableProductProfile extends ProposedProfileDraft {
  quantity: number;
  tagsInput: string;
  enrich_existing: boolean;
  profile_source: 'ai_camera' | 'ai_upload' | 'manual';
}

export interface ProfilePipelineSummary {
  stages_completed?: string[];
  detected_count: number;
  matched_existing_count: number;
  new_profile_count: number;
  model?: string;
  scene_summary?: string;
}

export interface ProfileCommitPayload {
  facility_id: string;
  use_case: string | null;
  brought_by: string | null;
  source: 'ai_camera' | 'ai_upload' | 'manual';
  profiles: Array<{
    action: ProductProfileAction;
    matched_item_id: string | null;
    enrich_existing: boolean;
    name: string;
    brand: string | null;
    category: string;
    sku_upc: string | null;
    unit: string;
    unit_size: string | null;
    suggested_min_threshold: number;
    storage_notes: string | null;
    description: string | null;
    tags: string[];
    quantity: number;
    profile_source: 'ai_camera' | 'ai_upload' | 'manual';
    agent_reasoning: string | null;
  }>;
}

export interface ProductProfileReviewProps {
  mode: 'ai_proposal' | 'manual_fallback';
  source: 'ai_camera' | 'ai_upload' | 'manual';
  facilityId: string;
  facilityName?: string;
  notice: string | null;
  pipelineSummary?: ProfilePipelineSummary | null;
  initialProfiles: ProposedProfileDraft[];
  existingItems: CatalogItemSummary[];
  isSubmitting: boolean;
  error: string | null;
  onClose: () => void;
  onConfirmCommit: (payload: ProfileCommitPayload) => Promise<void> | void;
}

const DEFAULT_CATEGORIES = [
  'Facility',
  'Food',
  'Donation',
  'Hygiene',
  'Medical',
  'Clothing',
  'Cleaning',
];

function makeCardKey(): string {
  return `profile_card_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
}

function parseTagsText(raw: string): string[] {
  const seen = new Set<string>();
  const tags: string[] = [];
  for (const part of raw.split(',')) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const key = trimmed.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      tags.push(trimmed.slice(0, 50));
    }
    if (tags.length >= 15) break;
  }
  return tags;
}

function toEditableProfile(
  draft: ProposedProfileDraft,
  defaultSource: 'ai_camera' | 'ai_upload' | 'manual'
): EditableProductProfile {
  const tags = Array.isArray(draft.tags) ? draft.tags : [];
  return {
    ...draft,
    temp_id: draft.temp_id || makeCardKey(),
    quantity: Math.max(1, Math.round(Number(draft.estimated_quantity) || 1)),
    suggested_min_threshold: Math.max(
      0,
      Math.round(Number(draft.suggested_min_threshold ?? 10))
    ),
    tags,
    tagsInput: tags.join(', '),
    enrich_existing: true,
    profile_source: defaultSource,
  };
}

function createBlankManualProfile(): EditableProductProfile {
  return {
    temp_id: makeCardKey(),
    action: 'create_new',
    match_status: 'new_product',
    matched_item_id: null,
    matched_item_name: null,
    matched_current_quantity: null,
    match_reason: null,
    name: '',
    brand: '',
    category: 'Facility',
    sku_upc: '',
    unit: 'pcs',
    unit_size: '',
    suggested_min_threshold: 10,
    storage_notes: '',
    description: '',
    tags: [],
    tagsInput: '',
    estimated_quantity: 1,
    quantity: 1,
    confidence: 'low',
    agent_reasoning: 'Added manually by staff.',
    condition_notes: null,
    enrich_existing: true,
    profile_source: 'manual',
  };
}

function confidenceBadgeStyle(confidence: ProductProfileConfidence): string {
  if (confidence === 'high') {
    return 'bg-emerald-100 text-emerald-800 border-emerald-200';
  }
  if (confidence === 'medium') {
    return 'bg-amber-100 text-amber-800 border-amber-200';
  }
  return 'bg-zinc-100 text-zinc-700 border-zinc-200';
}

export default function ProductProfileReview({
  mode,
  source,
  facilityId,
  facilityName,
  notice,
  pipelineSummary,
  initialProfiles,
  existingItems,
  isSubmitting,
  error,
  onClose,
  onConfirmCommit,
}: ProductProfileReviewProps) {
  const [profiles, setProfiles] = useState<EditableProductProfile[]>(() =>
    initialProfiles.length > 0
      ? initialProfiles.map((p) =>
          toEditableProfile(p, mode === 'manual_fallback' ? 'manual' : source)
        )
      : [createBlankManualProfile()]
  );
  const [useCase, setUseCase] = useState(
    mode === 'manual_fallback'
      ? 'Manual product profile intake'
      : 'AI Product Profile intake'
  );
  const [broughtBy, setBroughtBy] = useState('');
  const [localError, setLocalError] = useState<string | null>(null);
  const isInitialMountRef = useRef(true);

  useEffect(() => {
    if (isInitialMountRef.current) {
      isInitialMountRef.current = false;
      return;
    }
    setProfiles(
      initialProfiles.length > 0
        ? initialProfiles.map((p) =>
            toEditableProfile(p, mode === 'manual_fallback' ? 'manual' : source)
          )
        : [createBlankManualProfile()]
    );
    setLocalError(null);
  }, [initialProfiles, mode, source]);

  const updateProfile = (
    tempId: string,
    patch: Partial<EditableProductProfile>
  ) => {
    setProfiles((prev) =>
      prev.map((profile) =>
        profile.temp_id === tempId ? { ...profile, ...patch } : profile
      )
    );
  };

  const removeProfile = (tempId: string) => {
    setProfiles((prev) => prev.filter((profile) => profile.temp_id !== tempId));
  };

  const addManualCard = () => {
    setProfiles((prev) => [...prev, createBlankManualProfile()]);
  };

  const switchActionMode = (
    profile: EditableProductProfile,
    nextAction: ProductProfileAction
  ) => {
    if (nextAction === 'create_new') {
      updateProfile(profile.temp_id, {
        action: 'create_new',
        match_status: 'new_product',
        matched_item_id: null,
        matched_item_name: null,
        matched_current_quantity: null,
        match_reason: null,
      });
      return;
    }

    const fallbackItem =
      (profile.matched_item_id
        ? existingItems.find((i) => i.id === profile.matched_item_id)
        : undefined) ?? existingItems[0];

    if (!fallbackItem) {
      setLocalError('No existing items in this facility to restock yet.');
      return;
    }

    updateProfile(profile.temp_id, {
      action: 'restock_existing',
      match_status: 'existing_restock',
      matched_item_id: fallbackItem.id,
      matched_item_name: fallbackItem.item_name,
      matched_current_quantity: fallbackItem.quantity,
      match_reason: 'Selected by staff for existing item restock',
      name: profile.name || fallbackItem.item_name,
      brand: profile.brand || fallbackItem.brand || '',
      category: profile.category || fallbackItem.category || 'Facility',
      unit: profile.unit || fallbackItem.unit || 'pcs',
      unit_size: profile.unit_size || fallbackItem.unit_size || '',
      sku_upc: profile.sku_upc || fallbackItem.sku_upc || '',
      storage_notes: profile.storage_notes || fallbackItem.storage_notes || '',
    });
  };

  const handleSelectMatchedItem = (
    profile: EditableProductProfile,
    itemId: string
  ) => {
    const picked = existingItems.find((i) => i.id === itemId);
    if (!picked) {
      updateProfile(profile.temp_id, {
        matched_item_id: null,
        matched_item_name: null,
        matched_current_quantity: null,
      });
      return;
    }
    updateProfile(profile.temp_id, {
      action: 'restock_existing',
      match_status: 'existing_restock',
      matched_item_id: picked.id,
      matched_item_name: picked.item_name,
      matched_current_quantity: picked.quantity,
      match_reason: `Matched to "${picked.item_name}"`,
      name: picked.item_name,
      brand: profile.brand || picked.brand || '',
      category: picked.category || profile.category,
      unit: picked.unit || profile.unit,
      unit_size: profile.unit_size || picked.unit_size || '',
      sku_upc: profile.sku_upc || picked.sku_upc || '',
      storage_notes: profile.storage_notes || picked.storage_notes || '',
    });
  };

  const handleConfirm = async () => {
    setLocalError(null);

    if (!facilityId) {
      setLocalError('Select a target facility before saving product profiles.');
      return;
    }
    if (profiles.length === 0) {
      setLocalError('Add at least one product profile before saving.');
      return;
    }

    for (let i = 0; i < profiles.length; i += 1) {
      const p = profiles[i];
      if (!p.name.trim()) {
        setLocalError(`Profile #${i + 1} requires a product name.`);
        return;
      }
      if (p.action === 'restock_existing' && !p.matched_item_id) {
        setLocalError(
          `Profile "${p.name.trim()}" is marked as Existing Restock — select a catalog item or switch to New Product Profile.`
        );
        return;
      }
      if (p.action === 'restock_existing' && (!Number.isFinite(p.quantity) || p.quantity <= 0)) {
        setLocalError(`Profile "${p.name.trim()}" requires a positive restock quantity.`);
        return;
      }
      if (!Number.isFinite(p.quantity) || p.quantity < 0) {
        setLocalError(`Profile "${p.name.trim()}" cannot have a negative quantity.`);
        return;
      }
    }

    const payload: ProfileCommitPayload = {
      facility_id: facilityId,
      use_case: useCase.trim() || null,
      brought_by: broughtBy.trim() || null,
      source: mode === 'manual_fallback' ? 'manual' : source,
      profiles: profiles.map((p) => {
        const parsedTags = parseTagsText(p.tagsInput);
        return {
          action: p.action,
          matched_item_id: p.action === 'restock_existing' ? p.matched_item_id : null,
          enrich_existing: p.enrich_existing,
          name: p.name.trim(),
          brand: p.brand.trim() || null,
          category: p.category.trim() || 'Facility',
          sku_upc: p.sku_upc.trim() || null,
          unit: p.unit.trim() || 'pcs',
          unit_size: p.unit_size.trim() || null,
          suggested_min_threshold: Math.max(0, Math.round(Number(p.suggested_min_threshold) || 0)),
          storage_notes: p.storage_notes.trim() || null,
          description: p.description.trim() || null,
          tags: parsedTags,
          quantity: Number(p.quantity),
          profile_source: p.profile_source,
          agent_reasoning: p.agent_reasoning.trim() || null,
        };
      }),
    };

    await onConfirmCommit(payload);
  };

  const newCount = profiles.filter((p) => p.action === 'create_new').length;
  const restockCount = profiles.filter((p) => p.action === 'restock_existing').length;
  const displayError = localError || error;

  return (
    <div
      className="fixed inset-0 bg-black/55 backdrop-blur-sm z-50 flex items-center justify-center p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby="product-profile-review-title"
    >
      <div className="bg-white rounded-3xl shadow-2xl max-w-4xl w-full max-h-[92vh] flex flex-col overflow-hidden border border-zinc-200">
        {/* Header */}
        <div className="px-6 py-5 border-b border-zinc-100 bg-gradient-to-r from-indigo-50/80 via-white to-purple-50/70 flex items-start justify-between gap-4">
          <div>
            <div className="flex flex-wrap items-center gap-2 mb-1">
              <span className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full text-xs font-bold bg-indigo-100 text-indigo-800">
                <Sparkles className="w-3.5 h-3.5" />
                {mode === 'ai_proposal'
                  ? 'AI Product Profile Maker'
                  : 'Manual Product Profile Builder'}
              </span>
              {facilityName && (
                <span className="px-2.5 py-0.5 rounded-full text-xs font-semibold bg-zinc-100 text-zinc-700">
                  {facilityName}
                </span>
              )}
              <span className="px-2.5 py-0.5 rounded-full text-xs font-semibold bg-emerald-100 text-emerald-800">
                {newCount} New
              </span>
              <span className="px-2.5 py-0.5 rounded-full text-xs font-semibold bg-purple-100 text-purple-800">
                {restockCount} Restock
              </span>
            </div>
            <h3
              id="product-profile-review-title"
              className="text-xl font-bold text-zinc-900"
            >
              {mode === 'ai_proposal'
                ? 'Review & Edit Proposed Product Profiles'
                : 'Complete Product Profile Manually'}
            </h3>
            <p className="text-xs text-zinc-600 mt-1 flex items-center gap-1.5">
              <ShieldCheck className="w-3.5 h-3.5 text-emerald-600 shrink-0" />
              Human-in-the-loop safeguard: nothing is written to inventory until you click{' '}
              <strong>Confirm &amp; Save Profiles</strong>.
            </p>
          </div>
          <button
            type="button"
            aria-label="Close product profile review"
            onClick={onClose}
            className="w-9 h-9 rounded-full bg-zinc-100 text-zinc-500 hover:bg-zinc-200 hover:text-zinc-800 flex items-center justify-center shrink-0 transition-colors"
          >
            <X size={18} />
          </button>
        </div>

        {/* Scrollable Body */}
        <div className="flex-1 overflow-y-auto p-6 space-y-5 bg-zinc-50/50">
          {notice && (
            <div
              role="alert"
              className={`p-3.5 rounded-2xl border text-sm flex items-start gap-2.5 ${
                mode === 'manual_fallback'
                  ? 'bg-amber-50 border-amber-200 text-amber-900'
                  : 'bg-indigo-50 border-indigo-200 text-indigo-900'
              }`}
            >
              {mode === 'manual_fallback' ? (
                <AlertTriangle className="w-4 h-4 mt-0.5 shrink-0 text-amber-600" />
              ) : (
                <Info className="w-4 h-4 mt-0.5 shrink-0 text-indigo-600" />
              )}
              <div>
                <p className="font-medium">{notice}</p>
                {pipelineSummary?.scene_summary && (
                  <p className="text-xs opacity-80 mt-0.5">
                    Scene analysis: {pipelineSummary.scene_summary}
                  </p>
                )}
              </div>
            </div>
          )}

          {displayError && (
            <div
              role="alert"
              className="p-3.5 rounded-2xl bg-red-50 border border-red-200 text-red-800 text-sm flex items-start gap-2.5"
            >
              <AlertTriangle className="w-4 h-4 mt-0.5 shrink-0 text-red-600" />
              <span>{displayError}</span>
            </div>
          )}

          {/* Intake context row */}
          <div className="grid grid-cols-1 md:grid-cols-2 gap-3 bg-white p-4 rounded-2xl border border-zinc-200">
            <div>
              <label
                htmlFor="profile-intake-note"
                className="block text-xs font-bold text-zinc-500 uppercase mb-1"
              >
                Intake / Transaction Note
              </label>
              <input
                id="profile-intake-note"
                type="text"
                placeholder="e.g. Weekly food bank pallet delivery"
                value={useCase}
                onChange={(e) => setUseCase(e.target.value)}
                className="w-full bg-zinc-50 border border-zinc-200 rounded-xl px-3.5 py-2 text-sm text-zinc-900"
              />
            </div>
            <div>
              <label
                htmlFor="profile-brought-by"
                className="block text-xs font-bold text-zinc-500 uppercase mb-1"
              >
                Donor / Supplier (Optional)
              </label>
              <input
                id="profile-brought-by"
                type="text"
                placeholder="e.g. Community Food Share"
                value={broughtBy}
                onChange={(e) => setBroughtBy(e.target.value)}
                className="w-full bg-zinc-50 border border-zinc-200 rounded-xl px-3.5 py-2 text-sm text-zinc-900"
              />
            </div>
          </div>

          {/* Profile Cards List */}
          <div className="flex items-center justify-between">
            <h4 className="text-xs font-bold uppercase tracking-wider text-zinc-500">
              Product Profile Cards ({profiles.length})
            </h4>
            <button
              type="button"
              onClick={addManualCard}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-white border border-zinc-200 text-xs font-bold text-indigo-700 hover:bg-indigo-50 transition-colors"
            >
              <Plus size={14} /> Add Manual Profile
            </button>
          </div>

          {profiles.length === 0 ? (
            <div className="p-8 rounded-2xl border-2 border-dashed border-zinc-200 bg-white text-center">
              <Box className="w-8 h-8 text-zinc-300 mx-auto mb-2" />
              <p className="text-sm font-semibold text-zinc-700">
                No product profiles in this batch
              </p>
              <p className="text-xs text-zinc-500 mt-1 mb-3">
                Click &ldquo;Add Manual Profile&rdquo; to create a profile card from scratch.
              </p>
              <button
                type="button"
                onClick={addManualCard}
                className="px-4 py-2 rounded-xl bg-indigo-600 text-white text-xs font-bold hover:bg-indigo-700 transition-colors"
              >
                + Add Manual Profile
              </button>
            </div>
          ) : (
            <div className="space-y-4">
              {profiles.map((profile, idx) => {
                const isRestock = profile.action === 'restock_existing';
                const parsedTags = parseTagsText(profile.tagsInput);
                const categoryOptions = Array.from(
                  new Set([
                    ...DEFAULT_CATEGORIES,
                    ...(profile.category ? [profile.category] : []),
                  ])
                );

                return (
                  <div
                    key={profile.temp_id}
                    data-testid={`profile-card-${idx}`}
                    className="bg-white rounded-2xl border border-zinc-200 shadow-sm overflow-hidden"
                  >
                    {/* Card Top Bar */}
                    <div className="px-5 py-3.5 bg-zinc-50/80 border-b border-zinc-100 flex flex-wrap items-center justify-between gap-2">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="text-xs font-bold text-zinc-400">#{idx + 1}</span>
                        {isRestock ? (
                          <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-xs font-bold bg-purple-100 text-purple-800 border border-purple-200">
                            <RefreshCw className="w-3 h-3" /> Existing Item Restock
                          </span>
                        ) : (
                          <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-xs font-bold bg-emerald-100 text-emerald-800 border border-emerald-200">
                            <PackagePlus className="w-3 h-3" /> New Product Profile
                          </span>
                        )}
                        <span
                          className={`inline-flex items-center px-2.5 py-0.5 rounded-full text-[11px] font-bold border uppercase ${confidenceBadgeStyle(
                            profile.confidence
                          )}`}
                        >
                          {profile.confidence} confidence
                        </span>
                      </div>

                      <div className="flex items-center gap-2">
                        <div className="inline-flex p-0.5 bg-zinc-200/70 rounded-lg text-xs">
                          <button
                            type="button"
                            onClick={() => switchActionMode(profile, 'create_new')}
                            className={`px-2.5 py-1 rounded-md font-semibold transition-colors ${
                              !isRestock
                                ? 'bg-white text-zinc-900 shadow-xs'
                                : 'text-zinc-600 hover:text-zinc-900'
                            }`}
                          >
                            New Profile
                          </button>
                          <button
                            type="button"
                            disabled={existingItems.length === 0}
                            onClick={() => switchActionMode(profile, 'restock_existing')}
                            className={`px-2.5 py-1 rounded-md font-semibold transition-colors disabled:opacity-40 ${
                              isRestock
                                ? 'bg-white text-purple-800 shadow-xs'
                                : 'text-zinc-600 hover:text-zinc-900'
                            }`}
                          >
                            Restock Match
                          </button>
                        </div>
                        <button
                          type="button"
                          aria-label={`Remove profile ${profile.name || idx + 1}`}
                          onClick={() => removeProfile(profile.temp_id)}
                          className="p-1.5 rounded-lg text-zinc-400 hover:text-red-600 hover:bg-red-50 transition-colors"
                        >
                          <Trash2 size={16} />
                        </button>
                      </div>
                    </div>

                    <div className="p-5 space-y-4">
                      {/* Agent Reasoning Box */}
                      {profile.agent_reasoning && (
                        <div className="p-3 rounded-xl bg-indigo-50/70 border border-indigo-100 text-xs text-indigo-900 flex items-start gap-2">
                          <Sparkles className="w-3.5 h-3.5 text-indigo-600 mt-0.5 shrink-0" />
                          <div>
                            <span className="font-bold">Agent Reasoning: </span>
                            <span>{profile.agent_reasoning}</span>
                            {profile.match_reason && (
                              <span className="block text-indigo-700 mt-0.5">
                                Match basis: {profile.match_reason}
                              </span>
                            )}
                            {profile.condition_notes && (
                              <span className="block text-amber-800 mt-0.5">
                                Condition / expiry cue: {profile.condition_notes}
                              </span>
                            )}
                          </div>
                        </div>
                      )}

                      {/* Existing Catalog Match Picker when Restocking */}
                      {isRestock && (
                        <div className="p-3.5 rounded-xl bg-purple-50/70 border border-purple-200 space-y-2.5">
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <label
                              htmlFor={`matched-item-${profile.temp_id}`}
                              className="text-xs font-bold text-purple-900 uppercase"
                            >
                              Matched Catalog Item
                            </label>
                            {typeof profile.matched_current_quantity === 'number' && (
                              <span className="text-xs font-semibold text-purple-700">
                                Current stock: {profile.matched_current_quantity} {profile.unit} →{' '}
                                <strong>
                                  {profile.matched_current_quantity + (Number(profile.quantity) || 0)}{' '}
                                  {profile.unit}
                                </strong>
                              </span>
                            )}
                          </div>
                          <select
                            id={`matched-item-${profile.temp_id}`}
                            aria-label={`Matched catalog item for profile ${idx + 1}`}
                            value={profile.matched_item_id ?? ''}
                            onChange={(e) => handleSelectMatchedItem(profile, e.target.value)}
                            className="w-full bg-white border border-purple-200 rounded-xl px-3 py-2 text-sm font-semibold text-zinc-900"
                          >
                            <option value="">Select existing item...</option>
                            {existingItems.map((inv) => (
                              <option key={inv.id} value={inv.id}>
                                {inv.item_name}
                                {inv.brand ? ` (${inv.brand})` : ''} — {inv.quantity} {inv.unit}
                              </option>
                            ))}
                          </select>
                          <label className="inline-flex items-center gap-2 text-xs text-purple-900 font-medium cursor-pointer">
                            <input
                              type="checkbox"
                              checked={profile.enrich_existing}
                              onChange={(e) =>
                                updateProfile(profile.temp_id, {
                                  enrich_existing: e.target.checked,
                                })
                              }
                            />
                            Also enrich existing item metadata (brand, SKU, unit size, storage
                            notes, tags)
                          </label>
                        </div>
                      )}

                      {/* Primary Product Fields */}
                      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3.5">
                        <div className="sm:col-span-2 lg:col-span-1">
                          <label
                            htmlFor={`profile-name-${profile.temp_id}`}
                            className="block text-xs font-bold text-zinc-500 uppercase mb-1"
                          >
                            Product Name *
                          </label>
                          <input
                            id={`profile-name-${profile.temp_id}`}
                            aria-label={`Product Name ${idx + 1}`}
                            type="text"
                            required
                            placeholder="e.g. Purified Drinking Water"
                            value={profile.name}
                            onChange={(e) =>
                              updateProfile(profile.temp_id, { name: e.target.value })
                            }
                            className="w-full bg-zinc-50 border border-zinc-200 rounded-xl px-3.5 py-2 text-sm font-semibold text-zinc-900"
                          />
                        </div>

                        <div>
                          <label
                            htmlFor={`profile-brand-${profile.temp_id}`}
                            className="block text-xs font-bold text-zinc-500 uppercase mb-1"
                          >
                            Brand
                          </label>
                          <input
                            id={`profile-brand-${profile.temp_id}`}
                            aria-label={`Brand ${idx + 1}`}
                            type="text"
                            placeholder="e.g. Kirkland Signature"
                            value={profile.brand}
                            onChange={(e) =>
                              updateProfile(profile.temp_id, { brand: e.target.value })
                            }
                            className="w-full bg-zinc-50 border border-zinc-200 rounded-xl px-3.5 py-2 text-sm text-zinc-900"
                          />
                        </div>

                        <div>
                          <label
                            htmlFor={`profile-category-${profile.temp_id}`}
                            className="block text-xs font-bold text-zinc-500 uppercase mb-1"
                          >
                            Category
                          </label>
                          <select
                            id={`profile-category-${profile.temp_id}`}
                            aria-label={`Category ${idx + 1}`}
                            value={profile.category}
                            onChange={(e) =>
                              updateProfile(profile.temp_id, { category: e.target.value })
                            }
                            className="w-full bg-zinc-50 border border-zinc-200 rounded-xl px-3.5 py-2 text-sm text-zinc-900"
                          >
                            {categoryOptions.map((cat) => (
                              <option key={cat} value={cat}>
                                {cat}
                              </option>
                            ))}
                          </select>
                        </div>

                        <div>
                          <label
                            htmlFor={`profile-sku-${profile.temp_id}`}
                            className="block text-xs font-bold text-zinc-500 uppercase mb-1 flex items-center gap-1"
                          >
                            <Barcode className="w-3.5 h-3.5" /> SKU / UPC
                          </label>
                          <input
                            id={`profile-sku-${profile.temp_id}`}
                            aria-label={`SKU/UPC ${idx + 1}`}
                            type="text"
                            placeholder="e.g. 096619756803"
                            value={profile.sku_upc}
                            onChange={(e) =>
                              updateProfile(profile.temp_id, { sku_upc: e.target.value })
                            }
                            className="w-full bg-zinc-50 border border-zinc-200 rounded-xl px-3.5 py-2 text-sm font-mono text-zinc-900"
                          />
                        </div>

                        <div>
                          <label
                            htmlFor={`profile-unit-size-${profile.temp_id}`}
                            className="block text-xs font-bold text-zinc-500 uppercase mb-1"
                          >
                            Unit / Pack Size
                          </label>
                          <input
                            id={`profile-unit-size-${profile.temp_id}`}
                            aria-label={`Unit/Pack Size ${idx + 1}`}
                            type="text"
                            placeholder="e.g. 24-pack / 16.9 oz bottles"
                            value={profile.unit_size}
                            onChange={(e) =>
                              updateProfile(profile.temp_id, { unit_size: e.target.value })
                            }
                            className="w-full bg-zinc-50 border border-zinc-200 rounded-xl px-3.5 py-2 text-sm text-zinc-900"
                          />
                        </div>

                        <div className="grid grid-cols-3 gap-2">
                          <div>
                            <label
                              htmlFor={`profile-qty-${profile.temp_id}`}
                              className="block text-xs font-bold text-zinc-500 uppercase mb-1"
                            >
                              {isRestock ? 'Add Qty' : 'Qty'}
                            </label>
                            <input
                              id={`profile-qty-${profile.temp_id}`}
                              aria-label={`Quantity ${idx + 1}`}
                              type="number"
                              min={isRestock ? 1 : 0}
                              value={profile.quantity}
                              onChange={(e) =>
                                updateProfile(profile.temp_id, {
                                  quantity: Math.max(0, Number(e.target.value) || 0),
                                })
                              }
                              className="w-full bg-zinc-50 border border-zinc-200 rounded-xl px-2.5 py-2 text-sm font-bold text-zinc-900 text-center"
                            />
                          </div>

                          <div>
                            <label
                              htmlFor={`profile-unit-${profile.temp_id}`}
                              className="block text-xs font-bold text-zinc-500 uppercase mb-1"
                            >
                              Unit
                            </label>
                            <input
                              id={`profile-unit-${profile.temp_id}`}
                              aria-label={`Unit ${idx + 1}`}
                              type="text"
                              placeholder="cases"
                              value={profile.unit}
                              onChange={(e) =>
                                updateProfile(profile.temp_id, { unit: e.target.value })
                              }
                              className="w-full bg-zinc-50 border border-zinc-200 rounded-xl px-2.5 py-2 text-sm text-zinc-900"
                            />
                          </div>

                          <div>
                            <label
                              htmlFor={`profile-threshold-${profile.temp_id}`}
                              className="block text-xs font-bold text-zinc-500 uppercase mb-1"
                            >
                              Min Alert
                            </label>
                            <input
                              id={`profile-threshold-${profile.temp_id}`}
                              aria-label={`Low-Stock Threshold ${idx + 1}`}
                              type="number"
                              min={0}
                              value={profile.suggested_min_threshold}
                              onChange={(e) =>
                                updateProfile(profile.temp_id, {
                                  suggested_min_threshold: Math.max(
                                    0,
                                    parseInt(e.target.value, 10) || 0
                                  ),
                                })
                              }
                              className="w-full bg-zinc-50 border border-zinc-200 rounded-xl px-2.5 py-2 text-sm text-zinc-900 text-center"
                            />
                          </div>
                        </div>

                        <div className="sm:col-span-2 lg:col-span-1">
                          <label
                            htmlFor={`profile-storage-${profile.temp_id}`}
                            className="block text-xs font-bold text-zinc-500 uppercase mb-1"
                          >
                            Storage &amp; Handling Notes
                          </label>
                          <input
                            id={`profile-storage-${profile.temp_id}`}
                            aria-label={`Storage Notes ${idx + 1}`}
                            type="text"
                            placeholder="e.g. Keep dry, ambient temp"
                            value={profile.storage_notes}
                            onChange={(e) =>
                              updateProfile(profile.temp_id, {
                                storage_notes: e.target.value,
                              })
                            }
                            className="w-full bg-zinc-50 border border-zinc-200 rounded-xl px-3.5 py-2 text-sm text-zinc-900"
                          />
                        </div>

                        <div className="sm:col-span-2">
                          <label
                            htmlFor={`profile-desc-${profile.temp_id}`}
                            className="block text-xs font-bold text-zinc-500 uppercase mb-1"
                          >
                            Description
                          </label>
                          <input
                            id={`profile-desc-${profile.temp_id}`}
                            aria-label={`Description ${idx + 1}`}
                            type="text"
                            placeholder="Short description of product contents or usage"
                            value={profile.description}
                            onChange={(e) =>
                              updateProfile(profile.temp_id, {
                                description: e.target.value,
                              })
                            }
                            className="w-full bg-zinc-50 border border-zinc-200 rounded-xl px-3.5 py-2 text-sm text-zinc-900"
                          />
                        </div>

                        <div className="sm:col-span-2 lg:col-span-3">
                          <label
                            htmlFor={`profile-tags-${profile.temp_id}`}
                            className="block text-xs font-bold text-zinc-500 uppercase mb-1 flex items-center gap-1"
                          >
                            <Tag className="w-3.5 h-3.5" /> Tags (comma-separated)
                          </label>
                          <input
                            id={`profile-tags-${profile.temp_id}`}
                            aria-label={`Tags ${idx + 1}`}
                            type="text"
                            placeholder="e.g. beverage, hydration, shelf-stable"
                            value={profile.tagsInput}
                            onChange={(e) =>
                              updateProfile(profile.temp_id, {
                                tagsInput: e.target.value,
                                tags: parseTagsText(e.target.value),
                              })
                            }
                            className="w-full bg-zinc-50 border border-zinc-200 rounded-xl px-3.5 py-2 text-sm text-zinc-900"
                          />
                          {parsedTags.length > 0 && (
                            <div className="flex flex-wrap gap-1.5 mt-2">
                              {parsedTags.map((tag) => (
                                <span
                                  key={tag}
                                  className="px-2 py-0.5 rounded-full text-[11px] font-semibold bg-zinc-100 text-zinc-700 border border-zinc-200"
                                >
                                  #{tag}
                                </span>
                              ))}
                            </div>
                          )}
                        </div>
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>

        {/* Footer Actions */}
        <div className="px-6 py-4 border-t border-zinc-200 bg-white flex flex-wrap items-center justify-between gap-3">
          <div className="text-xs text-zinc-500">
            Saving{' '}
            <strong className="text-zinc-900">
              {profiles.length} {profiles.length === 1 ? 'profile' : 'profiles'}
            </strong>{' '}
            atomically with stock transaction &amp; audit trail.
          </div>
          <div className="flex items-center gap-3">
            <button
              type="button"
              onClick={onClose}
              disabled={isSubmitting}
              className="px-5 py-2.5 rounded-xl bg-zinc-100 text-zinc-700 text-sm font-bold hover:bg-zinc-200 disabled:opacity-50 transition-colors"
            >
              Cancel
            </button>
            <button
              type="button"
              disabled={isSubmitting || profiles.length === 0}
              onClick={() => void handleConfirm()}
              className="px-5 py-2.5 rounded-xl bg-indigo-600 text-white text-sm font-bold hover:bg-indigo-700 disabled:opacity-50 transition-colors flex items-center gap-2 shadow-sm"
            >
              {isSubmitting ? (
                <>
                  <Loader2 size={16} className="animate-spin" /> Saving Profiles...
                </>
              ) : (
                <>
                  <CheckCircle2 size={16} /> Confirm &amp; Save Profiles
                </>
              )}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
