import { useState } from "react";
import { motion, AnimatePresence } from "motion/react";
import {
  Mic,
  Camera,
  Type,
  Send,
  X,
  Loader2,
  CheckCircle2,
  AlertTriangle,
  Plus,
  Trash2,
  Sparkles,
  FileEdit,
} from "lucide-react";
import type {
  ActionCommitResponse,
  ActionProposeResponse,
  ApiErrorResponse,
  ProposedActionTask,
  TaskPriority,
} from "../../shared/contracts";
import { useAuthSafe } from "../contexts/AuthContext";
import { apiFetch } from "../lib/api";

type Step = "choose" | "compose" | "review" | "committed";

interface DraftState {
  proposalId: string | null;
  rawContent: string;
  summary: string;
  tagsText: string;
  tasks: ProposedActionTask[];
  source: "ai_reviewed" | "manual";
}

const DEFAULT_ROLES = ["Facilities", "Director", "Case Manager", "HR", "Outreach"];
const PRIORITIES: TaskPriority[] = ["Low", "Medium", "High", "Critical"];

export default function ActionButton() {
  const { siteId } = useAuthSafe();
  const [isOpen, setIsOpen] = useState(false);
  const [step, setStep] = useState<Step>("choose");
  const [input, setInput] = useState("");
  const [isDrafting, setIsDrafting] = useState(false);
  const [isCommitting, setIsCommitting] = useState(false);
  const [draft, setDraft] = useState<DraftState | null>(null);
  const [fallbackNotice, setFallbackNotice] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [committedResult, setCommittedResult] = useState<ActionCommitResponse | null>(null);

  const resetFlow = () => {
    setStep("choose");
    setInput("");
    setDraft(null);
    setFallbackNotice(null);
    setErrorMessage(null);
    setCommittedResult(null);
  };

  const openManualDraft = (rawText: string, notice: string | null = null) => {
    setFallbackNotice(notice);
    setErrorMessage(null);
    setDraft({
      proposalId: null,
      rawContent: rawText.trim(),
      summary: rawText.trim(),
      tagsText: "",
      tasks: [],
      source: "manual",
    });
    setStep("review");
  };

  const handleDraftWithAi = async () => {
    const trimmed = input.trim();
    if (!trimmed) return;

    setIsDrafting(true);
    setErrorMessage(null);
    setFallbackNotice(null);

    try {
      const res = await apiFetch("/api/action/propose", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          site_id: siteId,
          text: trimmed,
        }),
      });

      if (res.status === 503) {
        let parsed: ApiErrorResponse = { error: "AI service unavailable." };
        try {
          parsed = (await res.json()) as ApiErrorResponse;
        } catch {
          // Non-JSON response
        }
        openManualDraft(
          trimmed,
          `${parsed.error || "AI assistant is currently unavailable."} Switched to manual entry — review and confirm before saving.`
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
        setErrorMessage(parsed.error || `Draft request failed (${res.status})`);
        return;
      }

      const data = (await res.json()) as ActionProposeResponse;
      setDraft({
        proposalId: data.proposal.proposal_id,
        rawContent: data.proposal.raw_content,
        summary: data.proposal.summary,
        tagsText: data.proposal.tags.join(", "),
        tasks: data.proposal.tasks,
        source: "ai_reviewed",
      });
      setStep("review");
    } catch {
      openManualDraft(
        trimmed,
        "Unable to reach AI drafting service. Switched to manual entry — review and confirm before saving."
      );
    } finally {
      setIsDrafting(false);
    }
  };

  const handleUpdateTask = (index: number, patch: Partial<ProposedActionTask>) => {
    setDraft((prev) => {
      if (!prev) return prev;
      const nextTasks = prev.tasks.map((task, idx) =>
        idx === index ? { ...task, ...patch } : task
      );
      return { ...prev, tasks: nextTasks };
    });
  };

  const handleAddTask = () => {
    setDraft((prev) => {
      if (!prev) return prev;
      return {
        ...prev,
        tasks: [
          ...prev.tasks,
          {
            description: "",
            assigned_to_role: "Facilities",
            priority: "Medium",
          },
        ],
      };
    });
  };

  const handleRemoveTask = (index: number) => {
    setDraft((prev) => {
      if (!prev) return prev;
      return {
        ...prev,
        tasks: prev.tasks.filter((_, idx) => idx !== index),
      };
    });
  };

  const handleConfirmCommit = async () => {
    if (!draft) return;
    const summaryTrimmed = draft.summary.trim();
    if (!summaryTrimmed) {
      setErrorMessage("Summary is required before saving.");
      return;
    }

    const validTasks = draft.tasks
      .map((t) => ({
        ...t,
        description: t.description.trim(),
        assigned_to_role: t.assigned_to_role.trim() || "Facilities",
      }))
      .filter((t) => t.description.length > 0);

    const tags = draft.tagsText
      .split(",")
      .map((t) => t.trim())
      .filter(Boolean);

    setIsCommitting(true);
    setErrorMessage(null);

    try {
      const res = await apiFetch("/api/action/commit", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          site_id: siteId,
          raw_content: draft.rawContent,
          summary: summaryTrimmed,
          tags,
          source: draft.source,
          proposal_id: draft.proposalId,
          tasks: validTasks,
        }),
      });

      if (!res.ok) {
        let parsed: ApiErrorResponse = { error: `Failed to save action (${res.status})` };
        try {
          parsed = (await res.json()) as ApiErrorResponse;
        } catch {
          // Non-JSON response
        }
        setErrorMessage(parsed.error || `Failed to save action (${res.status})`);
        return;
      }

      const data = (await res.json()) as ActionCommitResponse;
      setCommittedResult(data);
      setInput("");
      setDraft(null);
      setFallbackNotice(null);
      setStep("committed");
    } catch {
      setErrorMessage("Network error while saving action. Your draft has not been saved.");
    } finally {
      setIsCommitting(false);
    }
  };

  return (
    <>
      <div className="fixed bottom-8 right-8 z-50 flex flex-col items-end gap-4">
        <AnimatePresence>
          {isOpen && (
            <motion.div
              initial={{ opacity: 0, y: 20, scale: 0.95 }}
              animate={{ opacity: 1, y: 0, scale: 1 }}
              exit={{ opacity: 0, y: 20, scale: 0.95 }}
              className="bg-white rounded-2xl shadow-xl border border-zinc-200 p-4 w-96 max-w-[calc(100vw-2rem)] max-h-[80vh] overflow-y-auto mb-2"
            >
              <div className="flex justify-between items-center mb-4">
                <div>
                  <h3 className="font-semibold text-zinc-900">Action Log</h3>
                  <p className="text-[11px] text-zinc-500">
                    Review &amp; confirm before any record is saved
                  </p>
                </div>
                <button
                  type="button"
                  aria-label="Close action log"
                  onClick={() => setIsOpen(false)}
                  className="text-zinc-400 hover:text-zinc-600"
                >
                  <X className="w-5 h-5" />
                </button>
              </div>

              {errorMessage && (
                <div
                  role="alert"
                  className="mb-3 p-3 rounded-xl bg-red-50 border border-red-200 text-xs text-red-800 flex items-start gap-2"
                >
                  <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5 text-red-600" />
                  <span>{errorMessage}</span>
                </div>
              )}

              {fallbackNotice && (
                <div
                  role="status"
                  className="mb-3 p-3 rounded-xl bg-amber-50 border border-amber-200 text-xs text-amber-900 flex items-start gap-2"
                >
                  <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5 text-amber-600" />
                  <span>{fallbackNotice}</span>
                </div>
              )}

              {step === "choose" && (
                <div className="space-y-3">
                  <div className="grid grid-cols-3 gap-3">
                    <button
                      type="button"
                      onClick={() => {
                        setErrorMessage(null);
                        setFallbackNotice(null);
                        setStep("compose");
                      }}
                      className="flex flex-col items-center justify-center gap-2 p-3 rounded-xl bg-zinc-50 hover:bg-zinc-100 border border-zinc-200/80 transition-colors"
                    >
                      <Type className="w-6 h-6 text-zinc-700" />
                      <span className="text-xs font-medium text-zinc-700">Text</span>
                    </button>
                    <button
                      type="button"
                      disabled
                      aria-disabled="true"
                      title="Voice dictation is not yet implemented"
                      className="flex flex-col items-center justify-center gap-1.5 p-3 rounded-xl bg-zinc-50/70 border border-dashed border-zinc-200 opacity-65 cursor-not-allowed text-center"
                    >
                      <Mic className="w-5 h-5 text-zinc-400" />
                      <span className="text-xs font-medium text-zinc-500">Voice</span>
                      <span className="text-[10px] leading-tight font-semibold text-amber-700 bg-amber-50 border border-amber-200 px-1.5 py-0.5 rounded-full">
                        Coming soon (prototype)
                      </span>
                    </button>
                    <button
                      type="button"
                      disabled
                      aria-disabled="true"
                      title="Photo upload is not yet implemented"
                      className="flex flex-col items-center justify-center gap-1.5 p-3 rounded-xl bg-zinc-50/70 border border-dashed border-zinc-200 opacity-65 cursor-not-allowed text-center"
                    >
                      <Camera className="w-5 h-5 text-zinc-400" />
                      <span className="text-xs font-medium text-zinc-500">Photo</span>
                      <span className="text-[10px] leading-tight font-semibold text-amber-700 bg-amber-50 border border-amber-200 px-1.5 py-0.5 rounded-full">
                        Coming soon (prototype)
                      </span>
                    </button>
                  </div>
                  <p className="text-[11px] text-zinc-500 leading-relaxed">
                    Text logging is active with review-before-save confirmation. Voice dictation and
                    photo upload are coming soon (prototype).
                  </p>
                </div>
              )}

              {step === "compose" && (
                <div className="space-y-4">
                  <label className="block text-xs font-medium text-zinc-700" htmlFor="action-note-input">
                    Operational note
                  </label>
                  <textarea
                    id="action-note-input"
                    autoFocus
                    value={input}
                    onChange={(e) => setInput(e.target.value)}
                    placeholder="Type your shift notes, maintenance issues, or operational updates..."
                    className="w-full h-32 p-3 rounded-xl border border-zinc-200 bg-zinc-50 resize-none focus:outline-none focus:ring-2 focus:ring-emerald-500/20 focus:border-emerald-500 text-sm"
                  />

                  <div className="flex justify-between items-center gap-2">
                    <button
                      type="button"
                      onClick={() => setStep("choose")}
                      className="text-sm font-medium text-zinc-500 hover:text-zinc-700"
                    >
                      Back
                    </button>
                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        onClick={() => openManualDraft(input)}
                        disabled={!input.trim() || isDrafting}
                        className="flex items-center gap-1.5 px-3 py-2 rounded-xl border border-zinc-200 text-xs font-medium text-zinc-700 hover:bg-zinc-50 disabled:opacity-50"
                      >
                        <FileEdit className="w-3.5 h-3.5" />
                        Manual Draft
                      </button>
                      <button
                        type="button"
                        onClick={handleDraftWithAi}
                        disabled={isDrafting || !input.trim()}
                        className="flex items-center gap-1.5 bg-emerald-600 text-white px-3.5 py-2 rounded-xl text-xs font-semibold hover:bg-emerald-500 disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
                      >
                        {isDrafting ? (
                          <Loader2 className="w-3.5 h-3.5 animate-spin" />
                        ) : (
                          <Sparkles className="w-3.5 h-3.5" />
                        )}
                        Draft Proposal
                      </button>
                    </div>
                  </div>
                </div>
              )}

              {step === "review" && draft && (
                <div className="space-y-4">
                  <div className="flex items-center justify-between">
                    <span className="text-xs font-semibold uppercase tracking-wider text-zinc-600">
                      Review &amp; Edit Proposal
                    </span>
                    <span className="text-[11px] font-medium px-2 py-0.5 rounded-full bg-blue-50 text-blue-700 border border-blue-200">
                      {draft.source === "ai_reviewed" ? "AI Draft (Not Yet Saved)" : "Manual Draft (Not Yet Saved)"}
                    </span>
                  </div>

                  <div>
                    <label
                      htmlFor="proposal-summary"
                      className="block text-xs font-medium text-zinc-700 mb-1"
                    >
                      Summary
                    </label>
                    <textarea
                      id="proposal-summary"
                      rows={3}
                      value={draft.summary}
                      onChange={(e) =>
                        setDraft((prev) => (prev ? { ...prev, summary: e.target.value } : prev))
                      }
                      className="w-full p-2.5 rounded-xl border border-zinc-200 bg-zinc-50 text-sm focus:outline-none focus:border-emerald-500"
                    />
                  </div>

                  <div>
                    <label
                      htmlFor="proposal-tags"
                      className="block text-xs font-medium text-zinc-700 mb-1"
                    >
                      Tags (comma-separated)
                    </label>
                    <input
                      id="proposal-tags"
                      type="text"
                      value={draft.tagsText}
                      onChange={(e) =>
                        setDraft((prev) => (prev ? { ...prev, tagsText: e.target.value } : prev))
                      }
                      placeholder="e.g. Maintenance, Facilities"
                      className="w-full px-3 py-2 rounded-xl border border-zinc-200 bg-zinc-50 text-xs focus:outline-none focus:border-emerald-500"
                    />
                  </div>

                  <div className="space-y-2">
                    <div className="flex items-center justify-between">
                      <span className="text-xs font-medium text-zinc-700">
                        Proposed Tasks ({draft.tasks.length})
                      </span>
                      <button
                        type="button"
                        onClick={handleAddTask}
                        className="text-xs font-medium text-emerald-700 hover:text-emerald-800 inline-flex items-center gap-1"
                      >
                        <Plus className="w-3.5 h-3.5" /> Add Task
                      </button>
                    </div>

                    {draft.tasks.length === 0 ? (
                      <p className="text-xs text-zinc-500 bg-zinc-50 border border-dashed border-zinc-200 rounded-xl p-2.5">
                        No follow-up tasks proposed. Only the activity log will be saved.
                      </p>
                    ) : (
                      <div className="space-y-2">
                        {draft.tasks.map((task, idx) => (
                          <div
                            key={idx}
                            className="p-2.5 rounded-xl border border-zinc-200 bg-zinc-50 space-y-2"
                          >
                            <div className="flex items-start gap-2">
                              <input
                                type="text"
                                aria-label={`Task ${idx + 1} description`}
                                value={task.description}
                                onChange={(e) =>
                                  handleUpdateTask(idx, { description: e.target.value })
                                }
                                placeholder="Task description"
                                className="flex-1 px-2.5 py-1.5 rounded-lg border border-zinc-200 bg-white text-xs"
                              />
                              <button
                                type="button"
                                aria-label={`Remove task ${idx + 1}`}
                                onClick={() => handleRemoveTask(idx)}
                                className="text-zinc-400 hover:text-red-600 p-1"
                              >
                                <Trash2 className="w-3.5 h-3.5" />
                              </button>
                            </div>
                            <div className="grid grid-cols-2 gap-2">
                              <select
                                aria-label={`Task ${idx + 1} role`}
                                value={task.assigned_to_role}
                                onChange={(e) =>
                                  handleUpdateTask(idx, { assigned_to_role: e.target.value })
                                }
                                className="px-2 py-1 rounded-lg border border-zinc-200 bg-white text-xs"
                              >
                                {DEFAULT_ROLES.map((role) => (
                                  <option key={role} value={role}>
                                    {role}
                                  </option>
                                ))}
                              </select>
                              <select
                                aria-label={`Task ${idx + 1} priority`}
                                value={task.priority}
                                onChange={(e) =>
                                  handleUpdateTask(idx, {
                                    priority: e.target.value as TaskPriority,
                                  })
                                }
                                className="px-2 py-1 rounded-lg border border-zinc-200 bg-white text-xs"
                              >
                                {PRIORITIES.map((priority) => (
                                  <option key={priority} value={priority}>
                                    {priority}
                                  </option>
                                ))}
                              </select>
                            </div>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>

                  <div className="flex justify-between items-center pt-2 border-t border-zinc-100">
                    <button
                      type="button"
                      onClick={() => {
                        setStep("compose");
                        setErrorMessage(null);
                      }}
                      disabled={isCommitting}
                      className="text-xs font-medium text-zinc-500 hover:text-zinc-700"
                    >
                      Back to Edit Note
                    </button>
                    <button
                      type="button"
                      onClick={handleConfirmCommit}
                      disabled={isCommitting || !draft.summary.trim()}
                      className="flex items-center gap-1.5 bg-emerald-600 text-white px-4 py-2 rounded-xl text-xs font-semibold hover:bg-emerald-500 disabled:opacity-50"
                    >
                      {isCommitting ? (
                        <Loader2 className="w-3.5 h-3.5 animate-spin" />
                      ) : (
                        <Send className="w-3.5 h-3.5" />
                      )}
                      Confirm &amp; Save
                    </button>
                  </div>
                </div>
              )}

              {step === "committed" && committedResult && (
                <div className="space-y-3">
                  <div className="p-3 bg-emerald-50 border border-emerald-200 rounded-xl text-sm text-emerald-900">
                    <div className="flex items-center gap-1.5 font-semibold mb-1">
                      <CheckCircle2 className="w-4 h-4 text-emerald-600" />
                      <span>Action Saved</span>
                    </div>
                    <p className="text-xs text-emerald-800">
                      {committedResult.log.ai_summary || committedResult.log.raw_content}
                    </p>
                    {committedResult.tasks.length > 0 && (
                      <div className="mt-2 pt-2 border-t border-emerald-200/70">
                        <p className="font-semibold text-[11px] uppercase tracking-wider text-emerald-700">
                          Tasks Created ({committedResult.tasks.length}):
                        </p>
                        <ul className="list-disc pl-4 mt-1 space-y-1">
                          {committedResult.tasks.map((t) => (
                            <li key={t.id} className="text-xs">
                              {t.description} ({t.assigned_to_role || "Facilities"} · {t.priority})
                            </li>
                          ))}
                        </ul>
                      </div>
                    )}
                  </div>
                  <button
                    type="button"
                    onClick={resetFlow}
                    className="w-full py-2 rounded-xl border border-zinc-200 text-xs font-medium text-zinc-700 hover:bg-zinc-50"
                  >
                    Log Another Action
                  </button>
                </div>
              )}
            </motion.div>
          )}
        </AnimatePresence>

        <motion.button
          type="button"
          aria-label={isOpen ? "Close action assistant" : "Open action assistant"}
          whileHover={{ scale: 1.05 }}
          whileTap={{ scale: 0.95 }}
          onClick={() => setIsOpen(!isOpen)}
          className="w-14 h-14 rounded-full bg-zinc-900 text-white shadow-lg shadow-zinc-900/20 flex items-center justify-center focus:outline-none"
        >
          {isOpen ? <X className="w-6 h-6" /> : <Mic className="w-6 h-6" />}
        </motion.button>
      </div>
    </>
  );
}
