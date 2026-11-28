import { useCallback, useEffect, useState, type FormEvent } from "react";
import {
  AlertTriangle,
  CheckCircle2,
  Layers,
  Loader2,
  Lock,
  Plus,
  Shield,
  SlidersHorizontal,
  Users,
  X,
} from "lucide-react";
import {
  SERVER_MODULE_CATALOG,
  type DashboardEntitlementItem,
  type DashboardLayoutItem,
  type DashboardModuleKey,
  type DashboardTemplateSummary,
  type MemberGrantsSummary,
  type ModuleOverrideSetting,
} from "../../shared/modules";
import { apiFetch } from "../lib/api";

type AdminTab = "templates" | "entitlements" | "grants";

export interface DashboardAdminControlsProps {
  isOpen: boolean;
  onClose: () => void;
  currentLayout: DashboardLayoutItem[];
  availableTemplates: DashboardTemplateSummary[];
  entitlements: DashboardEntitlementItem[];
  canManageTemplates: boolean;
  canManageGrants: boolean;
  canManageEntitlements: boolean;
  onConfigChanged: () => Promise<void>;
}

const ROLE_SCOPE_OPTIONS = [
  { value: "", label: "All Staff (Org-Wide Default)" },
  { value: "admin", label: "Admin" },
  { value: "director", label: "Director" },
  { value: "case_manager", label: "Case Manager" },
  { value: "facilities", label: "Facilities" },
  { value: "hr", label: "HR" },
  { value: "outreach", label: "Outreach" },
];

export default function DashboardAdminControls({
  isOpen,
  onClose,
  currentLayout,
  availableTemplates,
  entitlements,
  canManageTemplates,
  canManageGrants,
  canManageEntitlements,
  onConfigChanged,
}: DashboardAdminControlsProps) {
  const [activeTab, setActiveTab] = useState<AdminTab>("templates");
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busyKey, setBusyKey] = useState<string | null>(null);

  // Template creation form
  const [templateName, setTemplateName] = useState("");
  const [templateDescription, setTemplateDescription] = useState("");
  const [templateRoleId, setTemplateRoleId] = useState("");
  const [templateIsDefault, setTemplateIsDefault] = useState(true);

  // Local entitlement toggle draft
  const [entitlementDraft, setEntitlementDraft] = useState<
    Record<DashboardModuleKey, boolean>
  >(() => {
    const initial = {} as Record<DashboardModuleKey, boolean>;
    for (const item of entitlements) {
      initial[item.moduleKey] = item.enabled;
    }
    return initial;
  });

  // Grants state
  const [members, setMembers] = useState<MemberGrantsSummary[]>([]);
  const [isLoadingGrants, setIsLoadingGrants] = useState(false);
  const [selectedUserId, setSelectedUserId] = useState<string>("");
  const [overrideDraft, setOverrideDraft] = useState<
    Record<DashboardModuleKey, ModuleOverrideSetting>
  >({} as Record<DashboardModuleKey, ModuleOverrideSetting>);

  useEffect(() => {
    const next = {} as Record<DashboardModuleKey, boolean>;
    for (const item of entitlements) {
      next[item.moduleKey] = item.enabled;
    }
    setEntitlementDraft(next);
  }, [entitlements]);

  const populateOverrideDraftForMember = useCallback(
    (member: MemberGrantsSummary | undefined) => {
      const next = {} as Record<DashboardModuleKey, ModuleOverrideSetting>;
      for (const mod of SERVER_MODULE_CATALOG) {
        const found = member?.overrides.find((o) => o.moduleKey === mod.key);
        next[mod.key] = found ? found.effect : "inherit";
      }
      setOverrideDraft(next);
    },
    []
  );

  const loadGrants = useCallback(async () => {
    if (!canManageGrants) return;
    setIsLoadingGrants(true);
    setError(null);
    try {
      const res = await apiFetch("/api/dashboard/grants");
      const body = (await res.json().catch(() => ({}))) as {
        members?: MemberGrantsSummary[];
        error?: string;
      };
      if (!res.ok) {
        setError(body.error || `Failed to load user grants (HTTP ${res.status})`);
        return;
      }
      const list = Array.isArray(body.members) ? body.members : [];
      setMembers(list);
      const staffMembers = list.filter((m) => !m.isResidentOnly);
      const nextSelected =
        staffMembers.find((m) => m.userId === selectedUserId) ?? staffMembers[0];
      if (nextSelected) {
        setSelectedUserId(nextSelected.userId);
        populateOverrideDraftForMember(nextSelected);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to load user grants.");
    } finally {
      setIsLoadingGrants(false);
    }
  }, [canManageGrants, populateOverrideDraftForMember, selectedUserId]);

  useEffect(() => {
    if (isOpen && activeTab === "grants") {
      void loadGrants();
    }
  }, [isOpen, activeTab, loadGrants]);

  if (!isOpen || (!canManageTemplates && !canManageGrants && !canManageEntitlements)) {
    return null;
  }

  const builtInPresets = availableTemplates.filter((t) => t.isBuiltIn);
  const customTemplates = availableTemplates.filter((t) => !t.isBuiltIn);
  const selectedMember = members.find((m) => m.userId === selectedUserId);

  const handleApplyPreset = async (preset: DashboardTemplateSummary) => {
    setBusyKey(`preset-${preset.id}`);
    setError(null);
    setNotice(null);
    try {
      const res = await apiFetch("/api/dashboard/templates", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: preset.name,
          description: preset.description,
          roleId: preset.roleId,
          presetId: preset.id,
          isDefault: true,
        }),
      });
      const body = (await res.json().catch(() => ({}))) as { error?: string };
      if (!res.ok) {
        setError(body.error || `Failed to apply preset (HTTP ${res.status})`);
        return;
      }
      await onConfigChanged();
      setNotice(`Applied "${preset.name}" as organization template default.`);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to apply preset.");
    } finally {
      setBusyKey(null);
    }
  };

  const handleCreateCustomTemplate = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!templateName.trim()) {
      setError("Template name is required.");
      return;
    }
    setBusyKey("create-template");
    setError(null);
    setNotice(null);
    try {
      const res = await apiFetch("/api/dashboard/templates", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: templateName.trim(),
          description: templateDescription.trim() || null,
          roleId: templateRoleId || null,
          isDefault: templateIsDefault,
          layout: currentLayout.map((item, idx) => ({
            moduleKey: item.moduleKey,
            visible: item.visible,
            width: item.width,
            order: idx,
          })),
        }),
      });
      const body = (await res.json().catch(() => ({}))) as { error?: string };
      if (!res.ok) {
        setError(body.error || `Failed to save template (HTTP ${res.status})`);
        return;
      }
      setTemplateName("");
      setTemplateDescription("");
      await onConfigChanged();
      setNotice("Saved custom organization template.");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to save template.");
    } finally {
      setBusyKey(null);
    }
  };

  const handleSetCustomDefault = async (tpl: DashboardTemplateSummary) => {
    setBusyKey(`default-${tpl.id}`);
    setError(null);
    setNotice(null);
    try {
      const res = await apiFetch(`/api/dashboard/templates/${encodeURIComponent(tpl.id)}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ isDefault: true }),
      });
      const body = (await res.json().catch(() => ({}))) as { error?: string };
      if (!res.ok) {
        setError(body.error || `Failed to update template (HTTP ${res.status})`);
        return;
      }
      await onConfigChanged();
      setNotice(`"${tpl.name}" is now the active default template.`);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to update template.");
    } finally {
      setBusyKey(null);
    }
  };

  const handleSaveEntitlements = async () => {
    setBusyKey("save-entitlements");
    setError(null);
    setNotice(null);
    try {
      const payload = {
        entitlements: entitlements.map((item) => ({
          moduleKey: item.moduleKey,
          enabled: item.locked ? true : Boolean(entitlementDraft[item.moduleKey]),
        })),
      };
      const res = await apiFetch("/api/dashboard/entitlements", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      const body = (await res.json().catch(() => ({}))) as { error?: string };
      if (!res.ok) {
        setError(body.error || `Failed to update entitlements (HTTP ${res.status})`);
        return;
      }
      await onConfigChanged();
      setNotice("Organization module entitlements updated and logged to Audit Trail.");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to update entitlements.");
    } finally {
      setBusyKey(null);
    }
  };

  const handleSaveGrants = async () => {
    if (!selectedUserId) return;
    setBusyKey("save-grants");
    setError(null);
    setNotice(null);
    try {
      const overrides = SERVER_MODULE_CATALOG.map((mod) => ({
        moduleKey: mod.key,
        effect: overrideDraft[mod.key] ?? "inherit",
      }));
      const res = await apiFetch(
        `/api/dashboard/grants/${encodeURIComponent(selectedUserId)}`,
        {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ overrides }),
        }
      );
      const body = (await res.json().catch(() => ({}))) as {
        member?: MemberGrantsSummary;
        error?: string;
      };
      if (!res.ok) {
        setError(body.error || `Failed to save user module overrides (HTTP ${res.status})`);
        return;
      }
      if (body.member) {
        setMembers((prev) =>
          prev.map((m) => (m.userId === body.member!.userId ? body.member! : m))
        );
      }
      await onConfigChanged();
      setNotice("Per-user module overrides saved and recorded in Audit Trail.");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to save user module overrides.");
    } finally {
      setBusyKey(null);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex justify-end bg-zinc-950/70 backdrop-blur-xs"
      role="dialog"
      aria-modal="true"
      aria-label="Organization Dashboard Controls"
    >
      <div className="w-full max-w-2xl bg-zinc-950 text-zinc-100 border-l border-zinc-800 shadow-2xl flex flex-col h-full">
        <div className="px-6 py-5 border-b border-zinc-800 flex items-center justify-between gap-4">
          <div className="flex items-center gap-3">
            <div className="w-10 h-10 rounded-xl bg-linear-to-br from-blue-600 to-purple-600 flex items-center justify-center text-white shadow-lg shadow-blue-600/20">
              <Shield className="w-5 h-5" />
            </div>
            <div>
              <h2 className="text-lg font-bold text-white">
                Organization Compose &amp; Grants
              </h2>
              <p className="text-xs text-zinc-400">
                Manage org templates, module entitlements, and per-user permission overrides.
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close Admin Controls"
            className="p-2 rounded-xl bg-zinc-900 border border-zinc-800 text-zinc-400 hover:text-white hover:bg-zinc-800 transition-colors"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="px-6 pt-4 border-b border-zinc-800 flex items-center gap-2">
          {canManageTemplates && (
            <button
              type="button"
              onClick={() => {
                setActiveTab("templates");
                setError(null);
                setNotice(null);
              }}
              className={`inline-flex items-center gap-2 px-4 py-2.5 text-xs font-semibold rounded-t-xl border-b-2 transition-colors ${
                activeTab === "templates"
                  ? "border-blue-500 text-white bg-zinc-900"
                  : "border-transparent text-zinc-400 hover:text-zinc-200"
              }`}
            >
              <Layers className="w-3.5 h-3.5" />
              Templates
            </button>
          )}
          {canManageEntitlements && (
            <button
              type="button"
              onClick={() => {
                setActiveTab("entitlements");
                setError(null);
                setNotice(null);
              }}
              className={`inline-flex items-center gap-2 px-4 py-2.5 text-xs font-semibold rounded-t-xl border-b-2 transition-colors ${
                activeTab === "entitlements"
                  ? "border-blue-500 text-white bg-zinc-900"
                  : "border-transparent text-zinc-400 hover:text-zinc-200"
              }`}
            >
              <SlidersHorizontal className="w-3.5 h-3.5" />
              Org Entitlements
            </button>
          )}
          {canManageGrants && (
            <button
              type="button"
              onClick={() => {
                setActiveTab("grants");
                setError(null);
                setNotice(null);
              }}
              className={`inline-flex items-center gap-2 px-4 py-2.5 text-xs font-semibold rounded-t-xl border-b-2 transition-colors ${
                activeTab === "grants"
                  ? "border-blue-500 text-white bg-zinc-900"
                  : "border-transparent text-zinc-400 hover:text-zinc-200"
              }`}
            >
              <Users className="w-3.5 h-3.5" />
              User Grants
            </button>
          )}
        </div>

        <div className="flex-1 overflow-y-auto px-6 py-5 space-y-6">
          {error && (
            <div
              role="alert"
              className="rounded-2xl border border-red-500/40 bg-red-950/50 px-4 py-3 text-xs text-red-200 flex items-start gap-2.5"
            >
              <AlertTriangle className="w-4 h-4 text-red-400 shrink-0 mt-0.5" />
              <span>{error}</span>
            </div>
          )}

          {notice && (
            <div
              role="status"
              className="rounded-2xl border border-emerald-500/40 bg-emerald-950/50 px-4 py-3 text-xs text-emerald-200 flex items-center gap-2.5"
            >
              <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0" />
              <span>{notice}</span>
            </div>
          )}

          {activeTab === "templates" && (
            <div className="space-y-6">
              <section className="space-y-3">
                <h3 className="text-xs font-bold uppercase tracking-wider text-zinc-400">
                  Built-In Preset Templates
                </h3>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  {builtInPresets.map((preset) => (
                    <div
                      key={preset.id}
                      className="rounded-2xl border border-zinc-800 bg-zinc-900/90 p-4 flex flex-col justify-between gap-3"
                    >
                      <div>
                        <div className="flex items-center justify-between gap-2">
                          <h4 className="text-sm font-bold text-white">{preset.name}</h4>
                          <span className="px-2 py-0.5 rounded-full text-[10px] font-semibold bg-blue-500/15 text-blue-300 border border-blue-500/30">
                            {preset.roleId ? `Role: ${preset.roleId}` : "Org-Wide"}
                          </span>
                        </div>
                        <p className="text-xs text-zinc-400 mt-1.5 leading-relaxed">
                          {preset.description}
                        </p>
                      </div>
                      <button
                        type="button"
                        onClick={() => void handleApplyPreset(preset)}
                        disabled={busyKey !== null}
                        className="w-full py-2 px-3 rounded-xl bg-zinc-800 hover:bg-blue-600 text-white text-xs font-semibold transition-colors disabled:opacity-50"
                      >
                        {busyKey === `preset-${preset.id}`
                          ? "Applying..."
                          : "Apply as Default"}
                      </button>
                    </div>
                  ))}
                </div>
              </section>

              {customTemplates.length > 0 && (
                <section className="space-y-3">
                  <h3 className="text-xs font-bold uppercase tracking-wider text-zinc-400">
                    Saved Organization Templates
                  </h3>
                  <div className="space-y-2.5">
                    {customTemplates.map((tpl) => (
                      <div
                        key={tpl.id}
                        className="rounded-2xl border border-zinc-800 bg-zinc-900/80 p-4 flex items-center justify-between gap-4"
                      >
                        <div className="min-w-0">
                          <div className="flex items-center gap-2">
                            <h4 className="text-sm font-semibold text-white truncate">
                              {tpl.name}
                            </h4>
                            {tpl.isDefault && (
                              <span className="px-2 py-0.5 rounded-full text-[10px] font-bold bg-emerald-500/15 text-emerald-300 border border-emerald-500/30">
                                Default
                              </span>
                            )}
                            <span className="px-2 py-0.5 rounded-full text-[10px] font-medium bg-zinc-800 text-zinc-300">
                              {tpl.roleId ?? "Org-Wide"}
                            </span>
                          </div>
                          {tpl.description && (
                            <p className="text-xs text-zinc-400 mt-1">{tpl.description}</p>
                          )}
                        </div>
                        {!tpl.isDefault && (
                          <button
                            type="button"
                            onClick={() => void handleSetCustomDefault(tpl)}
                            disabled={busyKey !== null}
                            className="shrink-0 px-3 py-1.5 rounded-xl bg-zinc-800 hover:bg-blue-600 text-white text-xs font-semibold transition-colors disabled:opacity-50"
                          >
                            Set Default
                          </button>
                        )}
                      </div>
                    ))}
                  </div>
                </section>
              )}

              <section className="rounded-2xl border border-zinc-800 bg-zinc-900/80 p-5">
                <h3 className="text-sm font-bold text-white mb-1 flex items-center gap-2">
                  <Plus className="w-4 h-4 text-blue-400" />
                  Save Current Layout as Custom Template
                </h3>
                <p className="text-xs text-zinc-400 mb-4">
                  Snapshots your current module order, visibility, and widths for your team.
                </p>
                <form onSubmit={(e) => void handleCreateCustomTemplate(e)} className="space-y-3">
                  <div>
                    <label
                      htmlFor="tpl-name"
                      className="block text-xs font-semibold text-zinc-300 mb-1"
                    >
                      Template Name
                    </label>
                    <input
                      id="tpl-name"
                      type="text"
                      value={templateName}
                      onChange={(e) => setTemplateName(e.target.value)}
                      placeholder="e.g. Winter Shelter Night Shift"
                      className="w-full rounded-xl bg-zinc-950 border border-zinc-800 px-3 py-2 text-sm text-white placeholder:text-zinc-500 focus:outline-none focus:border-blue-500"
                    />
                  </div>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <div>
                      <label
                        htmlFor="tpl-role"
                        className="block text-xs font-semibold text-zinc-300 mb-1"
                      >
                        Target Role Scope
                      </label>
                      <select
                        id="tpl-role"
                        value={templateRoleId}
                        onChange={(e) => setTemplateRoleId(e.target.value)}
                        className="w-full rounded-xl bg-zinc-950 border border-zinc-800 px-3 py-2 text-sm text-white focus:outline-none focus:border-blue-500"
                      >
                        {ROLE_SCOPE_OPTIONS.map((opt) => (
                          <option key={opt.value} value={opt.value}>
                            {opt.label}
                          </option>
                        ))}
                      </select>
                    </div>
                    <div>
                      <label
                        htmlFor="tpl-desc"
                        className="block text-xs font-semibold text-zinc-300 mb-1"
                      >
                        Description (Optional)
                      </label>
                      <input
                        id="tpl-desc"
                        type="text"
                        value={templateDescription}
                        onChange={(e) => setTemplateDescription(e.target.value)}
                        placeholder="Short workspace description"
                        className="w-full rounded-xl bg-zinc-950 border border-zinc-800 px-3 py-2 text-sm text-white placeholder:text-zinc-500 focus:outline-none focus:border-blue-500"
                      />
                    </div>
                  </div>
                  <label className="flex items-center gap-2 text-xs text-zinc-300">
                    <input
                      type="checkbox"
                      checked={templateIsDefault}
                      onChange={(e) => setTemplateIsDefault(e.target.checked)}
                      className="rounded border-zinc-700 bg-zinc-950 text-blue-600"
                    />
                    Set as default template for selected scope
                  </label>
                  <button
                    type="submit"
                    disabled={busyKey !== null}
                    className="inline-flex items-center gap-1.5 px-4 py-2 rounded-xl bg-blue-600 hover:bg-blue-500 text-white text-xs font-bold transition-colors disabled:opacity-50"
                  >
                    {busyKey === "create-template" ? (
                      <Loader2 className="w-3.5 h-3.5 animate-spin" />
                    ) : (
                      <Plus className="w-3.5 h-3.5" />
                    )}
                    Save Template
                  </button>
                </form>
              </section>
            </div>
          )}

          {activeTab === "entitlements" && (
            <div className="space-y-4">
              <p className="text-xs text-zinc-400">
                Enable or disable modules across your entire organization. Disabling a module
                removes it for all staff (including per-user grants). The Organization Admin
                module remains locked on to prevent administrator lockout.
              </p>

              <div className="space-y-2.5">
                {entitlements.map((item) => {
                  const checked = item.locked
                    ? true
                    : Boolean(entitlementDraft[item.moduleKey]);
                  return (
                    <div
                      key={item.moduleKey}
                      className="rounded-2xl border border-zinc-800 bg-zinc-900/90 p-4 flex items-center justify-between gap-4"
                    >
                      <div>
                        <div className="flex items-center gap-2">
                          <p className="text-sm font-semibold text-white">{item.title}</p>
                          {item.locked && (
                            <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-bold bg-amber-500/15 text-amber-300 border border-amber-500/30">
                              <Lock className="w-2.5 h-2.5" /> Locked
                            </span>
                          )}
                        </div>
                        <p className="text-[11px] text-zinc-400 mt-0.5">
                          Module key: <code className="text-zinc-300">{item.moduleKey}</code>
                        </p>
                      </div>

                      <label className="inline-flex items-center gap-2 cursor-pointer">
                        <input
                          type="checkbox"
                          aria-label={`Enable ${item.title} entitlement`}
                          checked={checked}
                          disabled={item.locked}
                          onChange={(e) =>
                            setEntitlementDraft((prev) => ({
                              ...prev,
                              [item.moduleKey]: e.target.checked,
                            }))
                          }
                          className="h-4 w-4 rounded border-zinc-700 bg-zinc-950 text-blue-600 disabled:opacity-50"
                        />
                        <span className="text-xs font-semibold text-zinc-300">
                          {checked ? "Enabled" : "Disabled"}
                        </span>
                      </label>
                    </div>
                  );
                })}
              </div>

              <div className="flex justify-end pt-2">
                <button
                  type="button"
                  onClick={() => void handleSaveEntitlements()}
                  disabled={busyKey !== null}
                  className="inline-flex items-center gap-1.5 px-4 py-2 rounded-xl bg-blue-600 hover:bg-blue-500 text-white text-xs font-bold transition-colors disabled:opacity-50"
                >
                  {busyKey === "save-entitlements" && (
                    <Loader2 className="w-3.5 h-3.5 animate-spin" />
                  )}
                  Save Entitlements
                </button>
              </div>
            </div>
          )}

          {activeTab === "grants" && (
            <div className="space-y-4">
              <p className="text-xs text-zinc-400">
                Fine-tune individual staff member access within your organization&apos;s
                entitled modules. Granting adds a module beyond a role&apos;s baseline; revoking
                removes it. Resident accounts remain isolated on the resident portal.
              </p>

              {isLoadingGrants ? (
                <div className="flex items-center justify-center py-10 text-zinc-400 gap-2 text-sm">
                  <Loader2 className="w-5 h-5 animate-spin text-blue-500" />
                  Loading organization members...
                </div>
              ) : (
                <>
                  <div>
                    <label
                      htmlFor="grant-member-select"
                      className="block text-xs font-semibold text-zinc-300 mb-1.5"
                    >
                      Select Staff Member
                    </label>
                    <select
                      id="grant-member-select"
                      value={selectedUserId}
                      onChange={(e) => {
                        const uid = e.target.value;
                        setSelectedUserId(uid);
                        populateOverrideDraftForMember(
                          members.find((m) => m.userId === uid)
                        );
                        setNotice(null);
                        setError(null);
                      }}
                      className="w-full rounded-xl bg-zinc-900 border border-zinc-800 px-3 py-2.5 text-sm text-white focus:outline-none focus:border-blue-500"
                    >
                      {members
                        .filter((m) => !m.isResidentOnly)
                        .map((member) => (
                          <option key={member.userId} value={member.userId}>
                            {[member.firstName, member.lastName]
                              .filter(Boolean)
                              .join(" ") || member.email}{" "}
                            ({member.roleNames.join(", ") || "No role"})
                          </option>
                        ))}
                    </select>
                  </div>

                  {selectedMember ? (
                    <div className="space-y-3">
                      <div className="rounded-2xl border border-zinc-800 bg-zinc-900/60 p-3.5 text-xs text-zinc-300">
                        <span className="font-semibold text-white">
                          {selectedMember.email}
                        </span>{" "}
                        · Currently authorized modules:{" "}
                        <span className="text-blue-400 font-medium">
                          {selectedMember.effectiveModules.join(", ") || "None"}
                        </span>
                      </div>

                      <div className="space-y-2">
                        {SERVER_MODULE_CATALOG.map((mod) => {
                          const currentVal = overrideDraft[mod.key] ?? "inherit";
                          return (
                            <div
                              key={mod.key}
                              className="rounded-2xl border border-zinc-800 bg-zinc-900/90 px-4 py-3 flex flex-col sm:flex-row sm:items-center justify-between gap-3"
                            >
                              <div>
                                <p className="text-sm font-semibold text-white">
                                  {mod.title}
                                </p>
                                <p className="text-[11px] text-zinc-400">
                                  Baseline requires: {mod.requiredCapabilities.join(", ")}
                                </p>
                              </div>

                              <div
                                className="inline-flex rounded-lg border border-zinc-800 bg-zinc-950 p-0.5 shrink-0"
                                role="group"
                                aria-label={`Override for ${mod.title}`}
                              >
                                {(["inherit", "grant", "revoke"] as const).map((effect) => (
                                  <button
                                    key={effect}
                                    type="button"
                                    onClick={() =>
                                      setOverrideDraft((prev) => ({
                                        ...prev,
                                        [mod.key]: effect,
                                      }))
                                    }
                                    aria-pressed={currentVal === effect}
                                    className={`px-2.5 py-1 rounded-md text-xs font-semibold capitalize transition-colors ${
                                      currentVal === effect
                                        ? effect === "grant"
                                          ? "bg-emerald-600 text-white"
                                          : effect === "revoke"
                                            ? "bg-red-600 text-white"
                                            : "bg-zinc-700 text-white"
                                        : "text-zinc-400 hover:text-white"
                                    }`}
                                  >
                                    {effect}
                                  </button>
                                ))}
                              </div>
                            </div>
                          );
                        })}
                      </div>

                      <div className="flex justify-end pt-2">
                        <button
                          type="button"
                          onClick={() => void handleSaveGrants()}
                          disabled={busyKey !== null}
                          className="inline-flex items-center gap-1.5 px-4 py-2 rounded-xl bg-blue-600 hover:bg-blue-500 text-white text-xs font-bold transition-colors disabled:opacity-50"
                        >
                          {busyKey === "save-grants" && (
                            <Loader2 className="w-3.5 h-3.5 animate-spin" />
                          )}
                          Save User Overrides
                        </button>
                      </div>
                    </div>
                  ) : (
                    <p className="text-sm text-zinc-400 py-6 text-center">
                      No staff members found in this organization.
                    </p>
                  )}
                </>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
