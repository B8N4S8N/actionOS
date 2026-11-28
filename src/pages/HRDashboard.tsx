import { useCallback, useEffect, useState } from "react";
import {
  AlertTriangle,
  Calendar,
  CheckCircle2,
  FileEdit,
  Loader2,
  MapPin,
  Plus,
  RefreshCw,
  Send,
  ShieldAlert,
  Sparkles,
  Trash2,
  Users,
} from "lucide-react";
import type {
  ApiErrorResponse,
  HrProposalCommitResponse,
  HrProposalResponse,
  HrStaffMember,
  HrStaffResponse,
  HrStaffStats,
  ProposedActionTask,
  TaskPriority,
} from "../../shared/contracts";
import PageHeader from "../components/PageHeader";
import { useAuthSafe } from "../contexts/AuthContext";
import { apiFetch } from "../lib/api";

interface HrDraftState {
  proposalId: string | null;
  rawContent: string;
  staffUserId: string;
  summary: string;
  tasks: ProposedActionTask[];
  source: "ai_reviewed" | "manual";
}

const PRIORITIES: TaskPriority[] = ["Low", "Medium", "High", "Critical"];

export default function HRDashboard() {
  const { siteId } = useAuthSafe();
  const [staff, setStaff] = useState<HrStaffMember[]>([]);
  const [stats, setStats] = useState<HrStaffStats | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  // HR Propose -> Review/Edit -> Confirm workflow (DEC-08)
  const [prompt, setPrompt] = useState("");
  const [selectedStaffId, setSelectedStaffId] = useState("");
  const [isDrafting, setIsDrafting] = useState(false);
  const [isCommitting, setIsCommitting] = useState(false);
  const [draft, setDraft] = useState<HrDraftState | null>(null);
  const [proposalNotice, setProposalNotice] = useState<string | null>(null);
  const [proposalError, setProposalError] = useState<string | null>(null);
  const [committedPlan, setCommittedPlan] = useState<HrProposalCommitResponse | null>(null);

  const fetchStaff = useCallback(async (signal?: AbortSignal) => {
    try {
      setIsLoading(true);
      setError(null);
      const response = await apiFetch("/api/hr/staff", { signal });
      if (!response.ok) {
        let parsed: ApiErrorResponse = { error: `Failed to load staff (${response.status})` };
        try {
          parsed = (await response.json()) as ApiErrorResponse;
        } catch {
          // Non-JSON response
        }
        throw new Error(parsed.error || `Failed to load staff (${response.status})`);
      }

      const data = (await response.json()) as HrStaffResponse;
      if (signal?.aborted) return;

      const usersList = Array.isArray(data.users) ? data.users : [];
      setStaff(usersList);
      setStats(
        data.stats ?? {
          activeStaff: usersList.filter((u) => u.status === "Active").length,
          pendingUsers: usersList.filter((u) => u.status === "Pending").length,
          disabledUsers: usersList.filter((u) => u.status === "Disabled").length,
          totalUsers: usersList.length,
        }
      );
    } catch (err) {
      if (signal?.aborted) return;
      setStaff([]);
      setStats(null);
      setError(err instanceof Error ? err.message : "Failed to fetch HR staff directory");
    } finally {
      if (!signal?.aborted) {
        setIsLoading(false);
      }
    }
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    void fetchStaff(controller.signal);
    return () => {
      controller.abort();
    };
  }, [fetchStaff]);

  const openManualHrDraft = (rawPrompt: string, notice: string | null = null) => {
    setProposalNotice(notice);
    setProposalError(null);
    setCommittedPlan(null);
    setDraft({
      proposalId: null,
      rawContent: rawPrompt.trim(),
      staffUserId: selectedStaffId,
      summary: rawPrompt.trim(),
      tasks: [
        {
          description: rawPrompt.trim(),
          assigned_to_role: "HR",
          priority: "Medium",
          category: "HR",
        },
      ],
      source: "manual",
    });
  };

  const handleDraftHrProposal = async () => {
    const trimmed = prompt.trim();
    if (!trimmed) return;

    setIsDrafting(true);
    setProposalError(null);
    setProposalNotice(null);
    setCommittedPlan(null);

    try {
      const res = await apiFetch("/api/hr/proposals", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          prompt: trimmed,
          staff_user_id: selectedStaffId || null,
          site_id: siteId,
        }),
      });

      if (res.status === 503) {
        let parsed: ApiErrorResponse = { error: "AI service unavailable." };
        try {
          parsed = (await res.json()) as ApiErrorResponse;
        } catch {
          // Non-JSON response
        }
        openManualHrDraft(
          trimmed,
          `${parsed.error || "AI service is unavailable."} Switched to manual checklist draft — review and confirm before saving.`
        );
        return;
      }

      if (!res.ok) {
        let parsed: ApiErrorResponse = { error: `Draft request failed (${res.status})` };
        try {
          parsed = (await res.json()) as ApiErrorResponse;
        } catch {
          // Non-JSON response
        }
        setProposalError(parsed.error || `Draft request failed (${res.status})`);
        return;
      }

      const data = (await res.json()) as HrProposalResponse;
      setDraft({
        proposalId: data.proposal.proposal_id,
        rawContent: data.proposal.prompt,
        staffUserId: data.proposal.staff_user_id ?? selectedStaffId,
        summary: data.proposal.summary,
        tasks: data.proposal.tasks,
        source: "ai_reviewed",
      });
    } catch {
      openManualHrDraft(
        trimmed,
        "Could not reach AI service. Switched to manual checklist draft — review and confirm before saving."
      );
    } finally {
      setIsDrafting(false);
    }
  };

  const handleConfirmHrCommit = async () => {
    if (!draft) return;
    if (!draft.summary.trim()) {
      setProposalError("Summary is required before committing.");
      return;
    }

    const tasks = draft.tasks
      .map((t) => ({
        ...t,
        description: t.description.trim(),
        assigned_to_role: t.assigned_to_role.trim() || "HR",
        category: "HR",
      }))
      .filter((t) => t.description.length > 0);

    setIsCommitting(true);
    setProposalError(null);

    try {
      const res = await apiFetch("/api/hr/proposals/commit", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          raw_content: draft.rawContent,
          summary: draft.summary.trim(),
          site_id: siteId,
          staff_user_id: draft.staffUserId || null,
          source: draft.source,
          proposal_id: draft.proposalId,
          tasks,
        }),
      });

      if (!res.ok) {
        let parsed: ApiErrorResponse = { error: `Commit failed (${res.status})` };
        try {
          parsed = (await res.json()) as ApiErrorResponse;
        } catch {
          // Non-JSON response
        }
        setProposalError(parsed.error || `Commit failed (${res.status})`);
        return;
      }

      const data = (await res.json()) as HrProposalCommitResponse;
      setCommittedPlan(data);
      setDraft(null);
      setPrompt("");
      setProposalNotice(null);
    } catch {
      setProposalError("Network error while committing HR action plan.");
    } finally {
      setIsCommitting(false);
    }
  };

  return (
    <div className="min-h-screen bg-zinc-50 p-6 md:p-10">
      <div className="max-w-7xl mx-auto space-y-8">
        <PageHeader
          title="HR & Staffing Dashboard"
          subtitle="Manage staff roster, assignments, and reviewed onboarding checklists"
          icon={<Users size={16} />}
          actions={
            <button
              type="button"
              onClick={() => void fetchStaff()}
              disabled={isLoading}
              className="bg-white hover:bg-zinc-50 px-3.5 py-2 rounded-2xl shadow-sm border border-zinc-200 flex items-center gap-2 text-sm font-medium text-zinc-700 disabled:opacity-50"
            >
              <RefreshCw size={15} className={isLoading ? "animate-spin" : ""} />
              Refresh
            </button>
          }
        />

        {error && (
          <div
            role="alert"
            className="bg-red-50 border border-red-200 rounded-2xl p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-4"
          >
            <div className="flex items-start gap-3">
              <AlertTriangle className="w-5 h-5 text-red-600 shrink-0 mt-0.5" />
              <div>
                <p className="text-sm font-semibold text-red-900">
                  Failed to load HR staff directory
                </p>
                <p className="text-xs text-red-800 mt-0.5">{error}</p>
              </div>
            </div>
            <button
              type="button"
              onClick={() => void fetchStaff()}
              className="self-start sm:self-center inline-flex items-center gap-1.5 px-4 py-2 rounded-xl bg-red-600 hover:bg-red-700 text-white text-xs font-semibold"
            >
              <RefreshCw size={14} />
              Retry
            </button>
          </div>
        )}

        <div className="grid grid-cols-1 md:grid-cols-3 gap-6">
          <div className="bg-white p-6 rounded-3xl border border-zinc-200 shadow-sm">
            <div className="flex items-center justify-between mb-4">
              <h3 className="text-sm font-medium text-zinc-500">Active Staff</h3>
              <Users className="w-5 h-5 text-blue-500" />
            </div>
            {isLoading ? (
              <div className="flex items-center gap-2 text-zinc-400">
                <Loader2 className="w-5 h-5 animate-spin" />
                <span className="text-sm">Loading...</span>
              </div>
            ) : error || !stats ? (
              <p className="text-2xl font-bold text-red-600">Unavailable</p>
            ) : (
              <>
                <p className="text-3xl font-bold text-zinc-900">{stats.activeStaff}</p>
                <p className="text-xs text-zinc-500 font-medium mt-2">Across assigned locations</p>
              </>
            )}
          </div>

          <div className="bg-white p-6 rounded-3xl border border-zinc-200 shadow-sm">
            <div className="flex items-center justify-between mb-4">
              <h3 className="text-sm font-medium text-zinc-500">Pending Approvals</h3>
              <Calendar className="w-5 h-5 text-amber-500" />
            </div>
            {isLoading ? (
              <div className="flex items-center gap-2 text-zinc-400">
                <Loader2 className="w-5 h-5 animate-spin" />
                <span className="text-sm">Loading...</span>
              </div>
            ) : error || !stats ? (
              <p className="text-2xl font-bold text-red-600">Unavailable</p>
            ) : (
              <>
                <p className="text-3xl font-bold text-zinc-900">{stats.pendingUsers}</p>
                <p className="text-xs text-amber-600 font-medium mt-2">Need role assignment</p>
              </>
            )}
          </div>

          <div className="bg-white p-6 rounded-3xl border border-zinc-200 shadow-sm">
            <div className="flex items-center justify-between mb-4">
              <h3 className="text-sm font-medium text-zinc-500">Total Users</h3>
              <ShieldAlert className="w-5 h-5 text-emerald-500" />
            </div>
            {isLoading ? (
              <div className="flex items-center gap-2 text-zinc-400">
                <Loader2 className="w-5 h-5 animate-spin" />
                <span className="text-sm">Loading...</span>
              </div>
            ) : error || !stats ? (
              <p className="text-2xl font-bold text-red-600">Unavailable</p>
            ) : (
              <>
                <p className="text-3xl font-bold text-zinc-900">{stats.totalUsers}</p>
                <p className="text-xs text-zinc-500 font-medium mt-2">In organization</p>
              </>
            )}
          </div>
        </div>

        {/* Staff Directory */}
        <div className="bg-white rounded-3xl border border-zinc-200 shadow-sm overflow-hidden">
          <div className="px-6 py-4 border-b border-zinc-100 bg-zinc-50/50 flex items-center justify-between">
            <h3 className="font-semibold text-zinc-900">Staff Directory</h3>
            {!isLoading && !error && (
              <span className="text-xs text-zinc-500">
                {staff.length} unique {staff.length === 1 ? "member" : "members"}
              </span>
            )}
          </div>
          <div className="divide-y divide-zinc-100">
            {isLoading ? (
              <div className="p-8 text-center text-zinc-500">
                <Loader2 className="w-6 h-6 animate-spin mx-auto mb-2" />
                <p>Loading staff directory...</p>
              </div>
            ) : error ? (
              <div className="p-8 text-center text-red-700">
                <p className="text-sm font-medium">Unable to display staff directory.</p>
              </div>
            ) : staff.length === 0 ? (
              <div className="p-8 text-center text-zinc-500">
                <p>No staff members found.</p>
              </div>
            ) : (
              staff.map((person) => (
                <div
                  key={person.id}
                  className="p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3 hover:bg-zinc-50 transition-colors"
                >
                  <div className="flex items-center gap-4">
                    <div className="w-10 h-10 rounded-full bg-zinc-200 flex items-center justify-center text-zinc-700 font-medium shrink-0">
                      {person.firstName?.charAt(0) || person.email?.charAt(0) || "?"}
                    </div>
                    <div>
                      <h4 className="font-medium text-zinc-900">
                        {person.firstName || person.lastName
                          ? `${person.firstName ?? ""} ${person.lastName ?? ""}`.trim()
                          : person.email || "Unknown User"}
                      </h4>
                      <p className="text-xs text-zinc-500">
                        {person.role_name || "No role assigned"}
                        {person.location_name ? ` · ${person.location_name}` : ""}
                      </p>
                      {person.assignments.length > 1 && (
                        <div className="flex flex-wrap gap-1.5 mt-1.5">
                          {person.assignments.map((assignment) => (
                            <span
                              key={`${assignment.role_id}-${assignment.location_id}`}
                              className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-zinc-100 text-zinc-600 text-[11px] font-medium"
                            >
                              <MapPin size={10} />
                              {assignment.role_name} ({assignment.location_name})
                            </span>
                          ))}
                        </div>
                      )}
                    </div>
                  </div>
                  <div className="flex items-center gap-4">
                    <span
                      className={`text-xs font-medium inline-flex items-center gap-1 px-2.5 py-1 rounded-full ${
                        person.status === "Active"
                          ? "bg-emerald-100 text-emerald-700"
                          : person.status === "Pending"
                            ? "bg-amber-100 text-amber-700"
                            : "bg-zinc-100 text-zinc-600"
                      }`}
                    >
                      {person.status === "Active" && (
                        <span className="w-1.5 h-1.5 rounded-full bg-emerald-500" />
                      )}
                      {person.status}
                    </span>
                  </div>
                </div>
              ))
            )}
          </div>
        </div>

        {/* HR Onboarding & Action Plan (Propose -> Review/Edit -> Confirm) */}
        <section className="bg-white rounded-3xl border border-zinc-200 shadow-sm p-6 space-y-4">
          <div>
            <h3 className="text-lg font-semibold text-zinc-900">
              HR Onboarding &amp; Action Checklist
            </h3>
            <p className="text-xs text-zinc-500 mt-0.5">
              Draft an onboarding or staffing checklist with AI or manually. Nothing is saved until
              you review and confirm.
            </p>
          </div>

          {proposalError && (
            <div
              role="alert"
              className="p-3 rounded-xl bg-red-50 border border-red-200 text-xs text-red-800 flex items-start gap-2"
            >
              <AlertTriangle className="w-4 h-4 shrink-0 text-red-600 mt-0.5" />
              <span>{proposalError}</span>
            </div>
          )}

          {proposalNotice && (
            <div
              role="status"
              className="p-3 rounded-xl bg-amber-50 border border-amber-200 text-xs text-amber-900 flex items-start gap-2"
            >
              <AlertTriangle className="w-4 h-4 shrink-0 text-amber-600 mt-0.5" />
              <span>{proposalNotice}</span>
            </div>
          )}

          {committedPlan && (
            <div className="p-4 rounded-2xl bg-emerald-50 border border-emerald-200 text-sm text-emerald-900">
              <div className="flex items-center gap-2 font-semibold mb-1">
                <CheckCircle2 className="w-4 h-4 text-emerald-600" />
                <span>HR Action Plan Saved ({committedPlan.task_count} tasks created)</span>
              </div>
              <p className="text-xs text-emerald-800">{committedPlan.log.ai_summary}</p>
            </div>
          )}

          {!draft ? (
            <div className="space-y-3">
              <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
                <div className="md:col-span-1">
                  <label
                    htmlFor="hr-staff-select"
                    className="block text-xs font-medium text-zinc-700 mb-1"
                  >
                    Staff Member (Optional)
                  </label>
                  <select
                    id="hr-staff-select"
                    value={selectedStaffId}
                    onChange={(e) => setSelectedStaffId(e.target.value)}
                    className="w-full px-3 py-2.5 rounded-xl border border-zinc-200 bg-zinc-50 text-sm"
                  >
                    <option value="">General HR action</option>
                    {staff.map((person) => (
                      <option key={person.id} value={person.id}>
                        {person.firstName || person.lastName
                          ? `${person.firstName ?? ""} ${person.lastName ?? ""}`.trim()
                          : person.email}
                      </option>
                    ))}
                  </select>
                </div>
                <div className="md:col-span-2">
                  <label
                    htmlFor="hr-prompt-input"
                    className="block text-xs font-medium text-zinc-700 mb-1"
                  >
                    Onboarding or Staffing Request
                  </label>
                  <input
                    id="hr-prompt-input"
                    type="text"
                    value={prompt}
                    onChange={(e) => setPrompt(e.target.value)}
                    placeholder="e.g. Onboard new overnight shelter coordinator: background check, CPR cert, keycard"
                    className="w-full px-3 py-2.5 rounded-xl border border-zinc-200 bg-zinc-50 text-sm"
                  />
                </div>
              </div>
              <div className="flex flex-wrap gap-2 justify-end">
                <button
                  type="button"
                  onClick={() => openManualHrDraft(prompt)}
                  disabled={!prompt.trim() || isDrafting}
                  className="inline-flex items-center gap-1.5 px-4 py-2 rounded-xl border border-zinc-200 text-xs font-semibold text-zinc-700 hover:bg-zinc-50 disabled:opacity-50"
                >
                  <FileEdit size={14} />
                  Create Manually
                </button>
                <button
                  type="button"
                  onClick={handleDraftHrProposal}
                  disabled={!prompt.trim() || isDrafting}
                  className="inline-flex items-center gap-1.5 px-4 py-2 rounded-xl bg-blue-600 hover:bg-blue-700 text-white text-xs font-semibold disabled:opacity-50"
                >
                  {isDrafting ? <Loader2 size={14} className="animate-spin" /> : <Sparkles size={14} />}
                  Draft HR Proposal
                </button>
              </div>
            </div>
          ) : (
            <div className="space-y-4 p-4 rounded-2xl bg-zinc-50 border border-zinc-200">
              <div className="flex items-center justify-between">
                <span className="text-xs font-semibold uppercase tracking-wider text-zinc-600">
                  Review &amp; Confirm HR Proposal
                </span>
                <span className="text-[11px] font-medium px-2.5 py-0.5 rounded-full bg-blue-50 text-blue-700 border border-blue-200">
                  {draft.source === "ai_reviewed" ? "AI Draft — Unsaved" : "Manual Draft — Unsaved"}
                </span>
              </div>

              <div>
                <label
                  htmlFor="hr-draft-summary"
                  className="block text-xs font-medium text-zinc-700 mb-1"
                >
                  Plan Summary
                </label>
                <textarea
                  id="hr-draft-summary"
                  rows={2}
                  value={draft.summary}
                  onChange={(e) =>
                    setDraft((prev) => (prev ? { ...prev, summary: e.target.value } : prev))
                  }
                  className="w-full p-2.5 rounded-xl border border-zinc-200 bg-white text-sm"
                />
              </div>

              <div className="space-y-2">
                <div className="flex items-center justify-between">
                  <span className="text-xs font-medium text-zinc-700">
                    Checklist Tasks ({draft.tasks.length})
                  </span>
                  <button
                    type="button"
                    onClick={() =>
                      setDraft((prev) =>
                        prev
                          ? {
                              ...prev,
                              tasks: [
                                ...prev.tasks,
                                {
                                  description: "",
                                  assigned_to_role: "HR",
                                  priority: "Medium",
                                  category: "HR",
                                },
                              ],
                            }
                          : prev
                      )
                    }
                    className="inline-flex items-center gap-1 text-xs font-medium text-blue-700 hover:text-blue-800"
                  >
                    <Plus size={14} /> Add Task
                  </button>
                </div>

                {draft.tasks.map((task, idx) => (
                  <div
                    key={idx}
                    className="flex flex-col sm:flex-row gap-2 bg-white p-2.5 rounded-xl border border-zinc-200"
                  >
                    <input
                      type="text"
                      aria-label={`HR task ${idx + 1} description`}
                      value={task.description}
                      onChange={(e) =>
                        setDraft((prev) =>
                          prev
                            ? {
                                ...prev,
                                tasks: prev.tasks.map((item, i) =>
                                  i === idx ? { ...item, description: e.target.value } : item
                                ),
                              }
                            : prev
                        )
                      }
                      className="flex-1 px-2.5 py-1.5 rounded-lg border border-zinc-200 text-xs"
                    />
                    <select
                      aria-label={`HR task ${idx + 1} priority`}
                      value={task.priority}
                      onChange={(e) =>
                        setDraft((prev) =>
                          prev
                            ? {
                                ...prev,
                                tasks: prev.tasks.map((item, i) =>
                                  i === idx
                                    ? { ...item, priority: e.target.value as TaskPriority }
                                    : item
                                ),
                              }
                            : prev
                        )
                      }
                      className="px-2.5 py-1.5 rounded-lg border border-zinc-200 text-xs"
                    >
                      {PRIORITIES.map((p) => (
                        <option key={p} value={p}>
                          {p}
                        </option>
                      ))}
                    </select>
                    <button
                      type="button"
                      aria-label={`Remove HR task ${idx + 1}`}
                      onClick={() =>
                        setDraft((prev) =>
                          prev
                            ? { ...prev, tasks: prev.tasks.filter((_, i) => i !== idx) }
                            : prev
                        )
                      }
                      className="text-zinc-400 hover:text-red-600 p-1.5 self-end sm:self-center"
                    >
                      <Trash2 size={14} />
                    </button>
                  </div>
                ))}
              </div>

              <div className="flex justify-end gap-2 pt-2">
                <button
                  type="button"
                  onClick={() => {
                    setDraft(null);
                    setProposalNotice(null);
                    setProposalError(null);
                  }}
                  disabled={isCommitting}
                  className="px-4 py-2 rounded-xl border border-zinc-200 text-xs font-semibold text-zinc-600 hover:bg-white"
                >
                  Discard Draft
                </button>
                <button
                  type="button"
                  onClick={handleConfirmHrCommit}
                  disabled={isCommitting || !draft.summary.trim()}
                  className="inline-flex items-center gap-1.5 px-4 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-semibold disabled:opacity-50"
                >
                  {isCommitting ? (
                    <Loader2 size={14} className="animate-spin" />
                  ) : (
                    <Send size={14} />
                  )}
                  Confirm &amp; Commit Plan
                </button>
              </div>
            </div>
          )}
        </section>
      </div>
    </div>
  );
}
