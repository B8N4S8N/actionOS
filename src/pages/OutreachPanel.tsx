import React, { useState, useEffect, useRef } from "react";
import {
  Mic,
  Sparkles,
  MapPin,
  CheckCircle2,
  AlertTriangle,
  ShieldAlert,
  ShieldCheck,
  FileEdit,
  XCircle,
} from "lucide-react";
import { apiFetch } from "../lib/api";

interface OutreachInteraction {
  id: string;
  firstName?: string | null;
  lastName?: string | null;
  location_desc?: string | null;
  services_provided?: string | null;
  notes: string;
  ai_assisted?: number;
  created_at: string;
}

interface CandidateMatch {
  id: string;
  display_name: string;
  initials: string;
  status: string;
  facility_id: string | null;
  facility_name: string | null;
  assigned_to_me: boolean;
}

interface OutreachDraft {
  draftId: string;
  status: "PENDING_REVIEW";
  note: string;
  location_desc: string;
  extracted: {
    firstName: string;
    lastName: string;
    age: string;
    gender: string;
    identity: string;
    phone: string;
    medical_issues: string;
    addictions: string;
    medications: string;
    services_provided: string[];
    tags: string[];
  };
  candidateMatches: CandidateMatch[];
}

interface PhiGateStatus {
  phiEnabled: boolean;
  mode: "phi_enabled" | "non_phi_pilot";
  message: string;
}

export default function OutreachPanel() {
  const [outreachInteractions, setOutreachInteractions] = useState<OutreachInteraction[]>([]);
  const [listError, setListError] = useState<string | null>(null);
  const [phiStatus, setPhiStatus] = useState<PhiGateStatus | null>(null);

  // Entry fields (preserved across AI fallback to manual mode)
  const [outreachNote, setOutreachNote] = useState("");
  const [outreachLocation, setOutreachLocation] = useState("");
  const [manualServices, setManualServices] = useState("");

  // AI Draft -> Human Review -> Confirm state (DEC-08)
  const [pendingDraft, setPendingDraft] = useState<OutreachDraft | null>(null);
  const [draftNote, setDraftNote] = useState("");
  const [draftLocation, setDraftLocation] = useState("");
  const [draftServices, setDraftServices] = useState("");
  const [clientAction, setClientAction] = useState<"none" | "link" | "create">("none");
  const [selectedMatchId, setSelectedMatchId] = useState("");
  const [draftFirstName, setDraftFirstName] = useState("");
  const [draftLastName, setDraftLastName] = useState("");
  const [draftMedical, setDraftMedical] = useState("");
  const [draftAddictions, setDraftAddictions] = useState("");
  const [draftMedications, setDraftMedications] = useState("");

  const [isDrafting, setIsDrafting] = useState(false);
  const [isSaving, setIsSaving] = useState(false);
  const [statusMessage, setStatusMessage] = useState<{
    type: "error" | "warning" | "success";
    text: string;
  } | null>(null);

  const draftAbortRef = useRef<AbortController | null>(null);
  const draftSeqRef = useRef(0);

  const loadInteractions = async () => {
    try {
      setListError(null);
      const r = await apiFetch("/api/outreach");
      if (!r.ok) {
        const err = await r.json().catch(() => ({}));
        setListError(err.error || `Failed to load outreach logs (${r.status}).`);
        return;
      }
      const data = await r.json();
      setOutreachInteractions(Array.isArray(data) ? data : []);
    } catch {
      setListError("Unable to load outreach interactions.");
    }
  };

  useEffect(() => {
    void loadInteractions();

    apiFetch("/api/clients/phi-status")
      .then((r) => (r.ok ? r.json() : null))
      .then((data) => {
        if (data && typeof data.phiEnabled === "boolean") {
          setPhiStatus(data as PhiGateStatus);
        }
      })
      .catch(() => {});

    return () => {
      draftAbortRef.current?.abort();
    };
  }, []);

  /**
   * Step 1 (DEC-08): Request an AI-extracted draft ONLY. Never commits to DB.
   */
  const handleGenerateAiDraft = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!outreachNote.trim()) return;

    draftAbortRef.current?.abort();
    const controller = new AbortController();
    draftAbortRef.current = controller;
    const seq = ++draftSeqRef.current;

    setIsDrafting(true);
    setStatusMessage(null);

    try {
      const res = await apiFetch("/api/outreach/ai-draft", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        signal: controller.signal,
        body: JSON.stringify({
          note: outreachNote.trim(),
          location_desc: outreachLocation.trim() || null,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (seq !== draftSeqRef.current) return;

      if (!res.ok) {
        if (data.code === "PHI_NOT_ENABLED") {
          setStatusMessage({
            type: "warning",
            text:
              data.error ||
              "AI outreach extraction is disabled in Non-PHI Pilot mode. Use 'Save Manually (No AI)' below to log non-PHI outreach interactions.",
          });
        } else if (data.code === "AI_UNAVAILABLE" || res.status === 503) {
          setStatusMessage({
            type: "warning",
            text:
              data.error ||
              "AI extraction is currently unavailable. Your notes were preserved — use 'Save Manually (No AI)' below.",
          });
        } else {
          setStatusMessage({
            type: "error",
            text: data.error || `Failed to generate AI draft (${res.status}).`,
          });
        }
        return;
      }

      const draft = data.draft as OutreachDraft;
      setPendingDraft(draft);
      setDraftNote(draft.note);
      setDraftLocation(draft.location_desc || outreachLocation);
      setDraftServices((draft.extracted.services_provided || []).join(", "));
      setDraftFirstName(draft.extracted.firstName || "");
      setDraftLastName(draft.extracted.lastName || "");
      setDraftMedical(draft.extracted.medical_issues || "");
      setDraftAddictions(draft.extracted.addictions || "");
      setDraftMedications(draft.extracted.medications || "");

      if (draft.candidateMatches && draft.candidateMatches.length > 0) {
        setClientAction("link");
        setSelectedMatchId(draft.candidateMatches[0].id);
      } else if (draft.extracted.firstName) {
        setClientAction("create");
        setSelectedMatchId("");
      } else {
        setClientAction("none");
        setSelectedMatchId("");
      }

      setStatusMessage({
        type: "success",
        text: "AI draft ready for review. Nothing has been saved yet — edit fields below and click 'Confirm & Save Log'.",
      });
    } catch (err: unknown) {
      if (err instanceof DOMException && err.name === "AbortError") return;
      if (seq !== draftSeqRef.current) return;
      setStatusMessage({
        type: "warning",
        text: "AI service could not be reached. Use 'Save Manually (No AI)' to record this interaction.",
      });
    } finally {
      if (seq === draftSeqRef.current) {
        setIsDrafting(false);
      }
    }
  };

  /**
   * Step 2 (DEC-08): Explicit human confirmation writes the reviewed draft & audit log.
   */
  const handleConfirmDraft = async () => {
    if (!pendingDraft || !draftNote.trim()) return;
    setIsSaving(true);
    setStatusMessage(null);

    try {
      const services = draftServices
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);

      const clientData =
        clientAction !== "none" && draftFirstName.trim()
          ? {
              firstName: draftFirstName.trim(),
              lastName: draftLastName.trim() || null,
              medical_issues: draftMedical.trim() || null,
              addictions: draftAddictions.trim() || null,
              medications: draftMedications.trim() || null,
              tags: pendingDraft.extracted.tags,
            }
          : null;

      const res = await apiFetch("/api/outreach/confirm", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          confirmedByHuman: true,
          aiAssisted: true,
          draftId: pendingDraft.draftId,
          note: draftNote.trim(),
          location_desc: draftLocation.trim() || null,
          services_provided: services,
          clientAction,
          client_id: clientAction === "link" ? selectedMatchId || null : null,
          clientData,
        }),
      });

      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setStatusMessage({
          type: "error",
          text: data.error || `Failed to confirm outreach log (${res.status}).`,
        });
        return;
      }

      setPendingDraft(null);
      setOutreachNote("");
      setOutreachLocation("");
      setManualServices("");
      setStatusMessage({
        type: "success",
        text: "Reviewed outreach log confirmed, saved, and audited.",
      });
      await loadInteractions();
    } catch {
      setStatusMessage({
        type: "error",
        text: "Network error while saving confirmed outreach log.",
      });
    } finally {
      setIsSaving(false);
    }
  };

  /**
   * Manual fallback (DEC-08): Direct human-entered outreach log without AI.
   */
  const handleManualSave = async () => {
    if (!outreachNote.trim()) return;
    setIsSaving(true);
    setStatusMessage(null);

    try {
      const services = manualServices
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);

      const res = await apiFetch("/api/outreach", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          note: outreachNote.trim(),
          location_desc: outreachLocation.trim() || null,
          services_provided: services,
          clientAction: "none",
        }),
      });

      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setStatusMessage({
          type: "error",
          text: data.error || `Failed to save outreach log (${res.status}).`,
        });
        return;
      }

      setOutreachNote("");
      setOutreachLocation("");
      setManualServices("");
      setPendingDraft(null);
      setStatusMessage({
        type: "success",
        text: "Manual outreach interaction saved and audited.",
      });
      await loadInteractions();
    } catch {
      setStatusMessage({
        type: "error",
        text: "Network error while saving manual outreach log.",
      });
    } finally {
      setIsSaving(false);
    }
  };

  return (
    <div className="max-w-7xl mx-auto p-6 pt-24">
      <div className="mb-8 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div>
          <h1 className="text-4xl font-black tracking-tight mb-2">Outreach Log</h1>
          <p className="text-zinc-500">
            Human-reviewed field outreach logging with manual fallback and audit trails.
          </p>
        </div>
        {phiStatus && (
          <div
            className={`inline-flex items-center gap-2 px-3 py-2 rounded-xl border text-xs font-semibold ${
              phiStatus.phiEnabled
                ? "bg-emerald-50 border-emerald-200 text-emerald-800"
                : "bg-amber-50 border-amber-200 text-amber-800"
            }`}
          >
            {phiStatus.phiEnabled ? (
              <ShieldCheck className="w-4 h-4 text-emerald-600" />
            ) : (
              <ShieldAlert className="w-4 h-4 text-amber-600" />
            )}
            <span>
              {phiStatus.phiEnabled
                ? "PHI Mode Enabled (BAA Active)"
                : "Non-PHI Pilot Mode — Manual Non-PHI Logging"}
            </span>
          </div>
        )}
      </div>

      {statusMessage && (
        <div
          role={statusMessage.type === "error" ? "alert" : "status"}
          className={`mb-6 p-4 rounded-2xl border text-sm flex items-start gap-3 ${
            statusMessage.type === "success"
              ? "bg-emerald-50 border-emerald-200 text-emerald-900"
              : statusMessage.type === "warning"
                ? "bg-amber-50 border-amber-200 text-amber-900"
                : "bg-red-50 border-red-200 text-red-900"
          }`}
        >
          {statusMessage.type === "success" ? (
            <CheckCircle2 className="w-5 h-5 text-emerald-600 shrink-0 mt-0.5" />
          ) : (
            <AlertTriangle className="w-5 h-5 shrink-0 mt-0.5" />
          )}
          <span>{statusMessage.text}</span>
        </div>
      )}

      <div className="grid grid-cols-1 lg:grid-cols-3 gap-8">
        <div className="lg:col-span-1 space-y-6">
          <div className="bg-white p-6 rounded-3xl shadow-sm border border-zinc-200 sticky top-24">
            <h2 className="text-xl font-bold flex items-center gap-2 mb-2">
              <Mic className="text-blue-500" size={24} />
              Log Outreach Interaction
            </h2>
            <p className="text-sm text-zinc-500 mb-6">
              Generate an AI-extracted draft for human review, or save directly via manual entry.
              AI drafts are never committed without your confirmation.
            </p>
            <form onSubmit={handleGenerateAiDraft} className="space-y-4">
              <div>
                <label
                  htmlFor="outreach-location"
                  className="block text-xs font-bold text-zinc-500 uppercase mb-1"
                >
                  Location (Optional)
                </label>
                <input
                  id="outreach-location"
                  type="text"
                  placeholder="e.g. Under the bridge on 5th St"
                  className="w-full bg-zinc-50 border border-zinc-200 rounded-xl px-4 py-3 text-sm"
                  value={outreachLocation}
                  onChange={(e) => setOutreachLocation(e.target.value)}
                />
              </div>
              <div>
                <label
                  htmlFor="outreach-notes"
                  className="block text-xs font-bold text-zinc-500 uppercase mb-1"
                >
                  Interaction Notes
                </label>
                <textarea
                  id="outreach-notes"
                  required
                  rows={5}
                  placeholder="e.g. Distributed hygiene kit, bottled water, and shelter resource card near 5th St."
                  className="w-full bg-zinc-50 border border-zinc-200 rounded-xl px-4 py-3 text-sm"
                  value={outreachNote}
                  onChange={(e) => setOutreachNote(e.target.value)}
                />
              </div>
              <div>
                <label
                  htmlFor="outreach-services"
                  className="block text-xs font-bold text-zinc-500 uppercase mb-1"
                >
                  Services Provided (Comma-Separated, Manual Entry)
                </label>
                <input
                  id="outreach-services"
                  type="text"
                  placeholder="e.g. hygiene kit, bottled water, bus pass"
                  className="w-full bg-zinc-50 border border-zinc-200 rounded-xl px-4 py-3 text-sm"
                  value={manualServices}
                  onChange={(e) => setManualServices(e.target.value)}
                />
              </div>

              <div className="space-y-2 pt-1">
                <button
                  type="submit"
                  disabled={isDrafting || isSaving || !outreachNote.trim()}
                  className="w-full py-3 bg-blue-600 hover:bg-blue-700 text-white rounded-xl font-bold transition-colors disabled:opacity-50 flex items-center justify-center gap-2"
                >
                  {isDrafting ? (
                    <>
                      <div className="w-4 h-4 border-2 border-white/30 border-t-white rounded-full animate-spin" />
                      Generating Draft...
                    </>
                  ) : (
                    <>
                      <Sparkles size={18} />
                      Generate AI Draft (Review First)
                    </>
                  )}
                </button>

                <button
                  type="button"
                  onClick={handleManualSave}
                  disabled={isSaving || isDrafting || !outreachNote.trim()}
                  className="w-full py-3 bg-zinc-900 hover:bg-zinc-800 text-white rounded-xl font-bold transition-colors disabled:opacity-50 flex items-center justify-center gap-2"
                >
                  <FileEdit size={18} />
                  {isSaving ? "Saving..." : "Save Manually (No AI)"}
                </button>
              </div>
            </form>
          </div>
        </div>

        <div className="lg:col-span-2 space-y-6">
          {/* Human Review & Confirm Panel (DEC-08) */}
          {pendingDraft && (
            <div
              data-testid="ai-draft-review-panel"
              className="bg-amber-50/70 rounded-3xl shadow-sm border-2 border-amber-300 p-6 space-y-4"
            >
              <div className="flex items-start justify-between gap-4">
                <div>
                  <span className="inline-block px-2.5 py-0.5 rounded-full bg-amber-200 text-amber-900 text-xs font-bold uppercase">
                    AI Draft &mdash; Not Saved Yet
                  </span>
                  <h2 className="text-xl font-bold text-zinc-900 mt-2">
                    Review &amp; Confirm Outreach Draft
                  </h2>
                  <p className="text-xs text-zinc-600">
                    Verify all extracted details before committing to the database.
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => setPendingDraft(null)}
                  className="text-zinc-500 hover:text-zinc-800 flex items-center gap-1 text-xs font-semibold"
                >
                  <XCircle className="w-4 h-4" />
                  Discard Draft
                </button>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <div>
                  <label
                    htmlFor="draft-location"
                    className="block text-xs font-bold text-zinc-600 uppercase mb-1"
                  >
                    Location
                  </label>
                  <input
                    id="draft-location"
                    type="text"
                    value={draftLocation}
                    onChange={(e) => setDraftLocation(e.target.value)}
                    className="w-full bg-white border border-zinc-200 rounded-xl px-3 py-2 text-sm"
                  />
                </div>
                <div>
                  <label
                    htmlFor="draft-services"
                    className="block text-xs font-bold text-zinc-600 uppercase mb-1"
                  >
                    Services Provided
                  </label>
                  <input
                    id="draft-services"
                    type="text"
                    value={draftServices}
                    onChange={(e) => setDraftServices(e.target.value)}
                    className="w-full bg-white border border-zinc-200 rounded-xl px-3 py-2 text-sm"
                  />
                </div>
              </div>

              <div>
                <label
                  htmlFor="draft-note"
                  className="block text-xs font-bold text-zinc-600 uppercase mb-1"
                >
                  Reviewed Interaction Note
                </label>
                <textarea
                  id="draft-note"
                  rows={3}
                  value={draftNote}
                  onChange={(e) => setDraftNote(e.target.value)}
                  className="w-full bg-white border border-zinc-200 rounded-xl px-3 py-2 text-sm"
                />
              </div>

              <div className="bg-white p-4 rounded-2xl border border-zinc-200 space-y-3">
                <label className="block text-xs font-bold text-zinc-600 uppercase">
                  Client Record Action
                </label>
                <div className="flex flex-wrap gap-2">
                  {(["none", "link", "create"] as const).map((action) => (
                    <button
                      key={action}
                      type="button"
                      onClick={() => setClientAction(action)}
                      className={`px-3 py-1.5 rounded-lg text-xs font-semibold border ${
                        clientAction === action
                          ? "bg-blue-600 text-white border-blue-600"
                          : "bg-zinc-50 text-zinc-700 border-zinc-200"
                      }`}
                    >
                      {action === "none"
                        ? "Log Without Client Link"
                        : action === "link"
                          ? "Link Existing Client"
                          : "Create New Client"}
                    </button>
                  ))}
                </div>

                {clientAction === "link" && (
                  <div>
                    <label
                      htmlFor="draft-client-match"
                      className="block text-xs font-semibold text-zinc-500 mb-1"
                    >
                      Matching Organization Records (Minimal Non-PHI Preview)
                    </label>
                    {pendingDraft.candidateMatches.length > 0 ? (
                      <select
                        id="draft-client-match"
                        value={selectedMatchId}
                        onChange={(e) => setSelectedMatchId(e.target.value)}
                        className="w-full bg-zinc-50 border border-zinc-200 rounded-xl px-3 py-2 text-sm"
                      >
                        {pendingDraft.candidateMatches.map((m) => (
                          <option key={m.id} value={m.id}>
                            {m.display_name} ({m.initials}) &mdash;{" "}
                            {m.facility_name || "Unassigned"}
                          </option>
                        ))}
                      </select>
                    ) : (
                      <p className="text-xs text-zinc-500">
                        No matching client records found; switch to Create New Client or Log
                        Without Client Link.
                      </p>
                    )}
                  </div>
                )}

                {clientAction !== "none" && (
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 pt-1">
                    <input
                      type="text"
                      placeholder="First Name"
                      aria-label="Draft First Name"
                      value={draftFirstName}
                      onChange={(e) => setDraftFirstName(e.target.value)}
                      className="bg-zinc-50 border border-zinc-200 rounded-xl px-3 py-2 text-sm"
                    />
                    <input
                      type="text"
                      placeholder="Last Name"
                      aria-label="Draft Last Name"
                      value={draftLastName}
                      onChange={(e) => setDraftLastName(e.target.value)}
                      className="bg-zinc-50 border border-zinc-200 rounded-xl px-3 py-2 text-sm"
                    />
                    <input
                      type="text"
                      placeholder="Medical Issues (PHI)"
                      aria-label="Draft Medical Issues"
                      value={draftMedical}
                      onChange={(e) => setDraftMedical(e.target.value)}
                      className="bg-zinc-50 border border-zinc-200 rounded-xl px-3 py-2 text-sm"
                    />
                    <input
                      type="text"
                      placeholder="Addictions (PHI)"
                      aria-label="Draft Addictions"
                      value={draftAddictions}
                      onChange={(e) => setDraftAddictions(e.target.value)}
                      className="bg-zinc-50 border border-zinc-200 rounded-xl px-3 py-2 text-sm"
                    />
                    <input
                      type="text"
                      placeholder="Medications (PHI)"
                      aria-label="Draft Medications"
                      value={draftMedications}
                      onChange={(e) => setDraftMedications(e.target.value)}
                      className="bg-zinc-50 border border-zinc-200 rounded-xl px-3 py-2 text-sm sm:col-span-2"
                    />
                  </div>
                )}
              </div>

              <div className="flex justify-end gap-3">
                <button
                  type="button"
                  onClick={() => setPendingDraft(null)}
                  className="px-4 py-2.5 rounded-xl border border-zinc-300 bg-white text-zinc-700 text-sm font-semibold hover:bg-zinc-50"
                >
                  Cancel
                </button>
                <button
                  type="button"
                  onClick={handleConfirmDraft}
                  disabled={isSaving || !draftNote.trim()}
                  className="px-5 py-2.5 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-sm font-bold flex items-center gap-2 disabled:opacity-50"
                >
                  <CheckCircle2 className="w-4 h-4" />
                  {isSaving ? "Saving..." : "Confirm & Save Log"}
                </button>
              </div>
            </div>
          )}

          {/* Recent Interactions */}
          <div className="bg-white rounded-3xl shadow-sm border border-zinc-200 overflow-hidden">
            <div className="p-6 border-b border-zinc-100">
              <h2 className="text-xl font-bold">Recent Interactions</h2>
            </div>
            {listError && (
              <div className="p-4 m-4 rounded-xl bg-red-50 border border-red-200 text-sm text-red-700">
                {listError}
              </div>
            )}
            <div className="divide-y divide-zinc-100">
              {outreachInteractions.map((interaction) => (
                <div key={interaction.id} className="p-6 hover:bg-zinc-50 transition-colors">
                  <div className="flex justify-between items-start mb-2">
                    <div>
                      <h3 className="font-bold text-lg">
                        {interaction.firstName
                          ? `${interaction.firstName} ${interaction.lastName || ""}`
                          : "General Field Outreach"}
                      </h3>
                      <p className="text-sm text-zinc-500 flex items-center gap-1">
                        <MapPin size={14} /> {interaction.location_desc || "Unknown Location"}
                      </p>
                    </div>
                    <span className="text-xs text-zinc-400 font-mono">
                      {new Date(interaction.created_at).toLocaleString()}
                    </span>
                  </div>
                  <p className="text-zinc-700 text-sm mb-3">{interaction.notes}</p>
                  {interaction.services_provided && (
                    <div className="flex flex-wrap gap-2">
                      {interaction.services_provided.split(",").map((service, i) => (
                        <span
                          key={i}
                          className="px-2 py-1 bg-emerald-50 text-emerald-700 text-xs font-bold rounded-md"
                        >
                          {service.trim()}
                        </span>
                      ))}
                    </div>
                  )}
                </div>
              ))}
              {outreachInteractions.length === 0 && !listError && (
                <div className="p-10 text-center text-zinc-500 italic">
                  No recent interactions logged.
                </div>
              )}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
