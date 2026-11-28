import React, { useState, useEffect, useRef, useMemo } from "react";
import { motion } from "motion/react";
import {
  FileText,
  Users,
  Search,
  Sparkles,
  Loader2,
  MapPin,
  Calendar,
  ShieldAlert,
  ShieldCheck,
  AlertTriangle,
  Send,
  BookOpen,
  UserCheck,
} from "lucide-react";
import { apiFetch } from "../lib/api";

interface ClientRecord {
  id: string;
  firstName: string;
  lastName: string;
  roi_status?: string | null;
  hmis_id?: string | null;
  location_name?: string | null;
  room_number?: string | null;
  facility_id?: string | null;
  phone?: string | null;
  medical_issues?: string | null;
  addictions?: string | null;
  medications?: string | null;
  summary?: string | null;
  status?: string | null;
}

interface MinimalLookupClient {
  id: string;
  display_name: string;
  initials: string;
  status: string;
  facility_id: string | null;
  facility_name: string | null;
  assigned_to_me: boolean;
}

interface CaseNote {
  id: string;
  note: string;
  created_at: string;
  firstName?: string | null;
  lastName?: string | null;
}

interface ManualResource {
  category: string;
  title: string;
  description: string;
  contactHint: string;
}

interface PhiGateStatus {
  phiEnabled: boolean;
  mode: "phi_enabled" | "non_phi_pilot";
  message: string;
}

export default function CaseManagerDashboard() {
  const [clients, setClients] = useState<ClientRecord[]>([]);
  const [clientsLoading, setClientsLoading] = useState(true);
  const [clientsError, setClientsError] = useState<string | null>(null);
  const [searchQuery, setSearchQuery] = useState("");
  const [selectedClient, setSelectedClient] = useState<ClientRecord | null>(null);

  const [phiStatus, setPhiStatus] = useState<PhiGateStatus | null>(null);

  // Minimal org-wide intake lookup state (DEC-09)
  const [activeTab, setActiveTab] = useState<"caseload" | "lookup">("caseload");
  const [lookupQuery, setLookupQuery] = useState("");
  const [lookupResults, setLookupResults] = useState<MinimalLookupClient[]>([]);
  const [lookupLoading, setLookupLoading] = useState(false);
  const [lookupError, setLookupError] = useState<string | null>(null);

  // Case notes state
  const [caseNotes, setCaseNotes] = useState<CaseNote[]>([]);
  const [notesLoading, setNotesLoading] = useState(false);
  const [newNoteText, setNewNoteText] = useState("");
  const [isSavingNote, setIsSavingNote] = useState(false);
  const [notesError, setNotesError] = useState<string | null>(null);

  // AI Resource finder state + race guards (API-03)
  const [resourceQuery, setResourceQuery] = useState("");
  const [aiRecommendations, setAiRecommendations] = useState("");
  const [manualResources, setManualResources] = useState<ManualResource[]>([]);
  const [aiStatusBanner, setAiStatusBanner] = useState<string | null>(null);
  const [isGenerating, setIsGenerating] = useState(false);

  const selectedClientIdRef = useRef<string | null>(null);
  const resourceAbortRef = useRef<AbortController | null>(null);
  const resourceSeqRef = useRef(0);
  const notesAbortRef = useRef<AbortController | null>(null);
  const notesSeqRef = useRef(0);
  const lookupAbortRef = useRef<AbortController | null>(null);
  const lookupSeqRef = useRef(0);

  useEffect(() => {
    let active = true;
    setClientsLoading(true);
    setClientsError(null);

    apiFetch("/api/clients")
      .then(async (r) => {
        if (!r.ok) {
          const err = await r.json().catch(() => ({}));
          throw new Error(err.error || `Failed to load caseload (${r.status})`);
        }
        return r.json();
      })
      .then((data) => {
        if (active) {
          setClients(Array.isArray(data) ? data : []);
        }
      })
      .catch((err: unknown) => {
        if (active) {
          setClientsError(err instanceof Error ? err.message : "Failed to load caseload.");
        }
      })
      .finally(() => {
        if (active) setClientsLoading(false);
      });

    apiFetch("/api/clients/phi-status")
      .then((r) => (r.ok ? r.json() : null))
      .then((data) => {
        if (active && data && typeof data.phiEnabled === "boolean") {
          setPhiStatus(data as PhiGateStatus);
        }
      })
      .catch(() => {});

    return () => {
      active = false;
      resourceAbortRef.current?.abort();
      notesAbortRef.current?.abort();
      lookupAbortRef.current?.abort();
    };
  }, []);

  const filteredClients = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return clients;
    return clients.filter((c) => {
      const fullName = `${c.firstName} ${c.lastName}`.toLowerCase();
      return (
        fullName.includes(q) ||
        (c.hmis_id || "").toLowerCase().includes(q) ||
        (c.location_name || "").toLowerCase().includes(q)
      );
    });
  }, [clients, searchQuery]);

  const loadClientNotes = async (clientId: string) => {
    notesAbortRef.current?.abort();
    const controller = new AbortController();
    notesAbortRef.current = controller;
    const seq = ++notesSeqRef.current;

    setNotesLoading(true);
    setNotesError(null);
    setCaseNotes([]);

    try {
      const res = await apiFetch(`/api/clients/${clientId}/notes`, {
        signal: controller.signal,
      });
      if (seq !== notesSeqRef.current || selectedClientIdRef.current !== clientId) {
        return;
      }
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        setNotesError(data.error || `Unable to load case notes (${res.status}).`);
        return;
      }
      const data = await res.json();
      if (seq !== notesSeqRef.current || selectedClientIdRef.current !== clientId) {
        return;
      }
      setCaseNotes(Array.isArray(data) ? data : []);
    } catch (err: unknown) {
      if (err instanceof DOMException && err.name === "AbortError") return;
      if (seq !== notesSeqRef.current || selectedClientIdRef.current !== clientId) return;
      setNotesError("Failed to load case notes.");
    } finally {
      if (seq === notesSeqRef.current) {
        setNotesLoading(false);
      }
    }
  };

  const handleSelectClient = (client: ClientRecord) => {
    // Cancel any in-flight AI resource search & notes fetch so stale results never bleed across clients
    resourceAbortRef.current?.abort();
    resourceSeqRef.current += 1;
    selectedClientIdRef.current = client.id;

    setSelectedClient(client);
    setAiRecommendations("");
    setManualResources([]);
    setAiStatusBanner(null);
    setIsGenerating(false);
    setResourceQuery(client.summary || "");
    void loadClientNotes(client.id);
  };

  const handleGetRecommendations = async (notesOverride?: string) => {
    const targetClientId = selectedClient?.id ?? null;
    const queryText = (notesOverride ?? resourceQuery).trim();
    if (!queryText) return;

    resourceAbortRef.current?.abort();
    const controller = new AbortController();
    resourceAbortRef.current = controller;
    const requestSeq = ++resourceSeqRef.current;
    const requestId = `res-${requestSeq}`;

    setIsGenerating(true);
    setAiRecommendations("");
    setManualResources([]);
    setAiStatusBanner(null);

    try {
      const res = await apiFetch("/api/ai/resources", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        signal: controller.signal,
        body: JSON.stringify({
          clientId: targetClientId,
          caseNotes: queryText,
          requestId,
        }),
      });

      const data = await res.json().catch(() => ({}));

      // Discard stale out-of-order responses
      if (
        requestSeq !== resourceSeqRef.current ||
        (targetClientId !== null && selectedClientIdRef.current !== targetClientId)
      ) {
        return;
      }

      if (Array.isArray(data.manualResources)) {
        setManualResources(data.manualResources);
      }

      if (!res.ok) {
        if (data.code === "PHI_NOT_ENABLED") {
          setAiStatusBanner(
            data.error ||
              "AI analysis of resident PHI is blocked in Non-PHI Pilot mode. Remove clinical/identifying details or use the manual resource directory below."
          );
        } else if (data.code === "AI_UNAVAILABLE" || res.status === 503) {
          setAiStatusBanner(
            data.error ||
              "AI resource matching is currently unavailable. Use the manual resource directory below."
          );
        } else {
          setAiStatusBanner(data.error || `Resource matching failed (${res.status}).`);
        }
        return;
      }

      setAiRecommendations(typeof data.recommendations === "string" ? data.recommendations : "");
    } catch (error: unknown) {
      if (error instanceof DOMException && error.name === "AbortError") {
        return;
      }
      if (
        requestSeq !== resourceSeqRef.current ||
        (targetClientId !== null && selectedClientIdRef.current !== targetClientId)
      ) {
        return;
      }
      setAiStatusBanner("Unable to reach resource matching service. Please try again.");
    } finally {
      if (requestSeq === resourceSeqRef.current) {
        setIsGenerating(false);
      }
    }
  };

  const handleSaveCaseNote = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedClient || !newNoteText.trim()) return;
    setIsSavingNote(true);
    setNotesError(null);

    try {
      const res = await apiFetch(`/api/clients/${selectedClient.id}/notes`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ note: newNoteText.trim() }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setNotesError(data.error || `Failed to save note (${res.status}).`);
        return;
      }
      setNewNoteText("");
      await loadClientNotes(selectedClient.id);
    } catch {
      setNotesError("Network error while saving case note.");
    } finally {
      setIsSavingNote(false);
    }
  };

  const handleOrgIntakeLookup = async (e: React.FormEvent) => {
    e.preventDefault();
    lookupAbortRef.current?.abort();
    const controller = new AbortController();
    lookupAbortRef.current = controller;
    const seq = ++lookupSeqRef.current;

    setLookupLoading(true);
    setLookupError(null);

    try {
      const params = new URLSearchParams();
      if (lookupQuery.trim()) params.set("q", lookupQuery.trim());
      const res = await apiFetch(`/api/clients/lookup?${params.toString()}`, {
        signal: controller.signal,
      });
      const data = await res.json().catch(() => ({}));
      if (seq !== lookupSeqRef.current) return;
      if (!res.ok) {
        setLookupError(data.error || `Lookup failed (${res.status}).`);
        return;
      }
      setLookupResults(Array.isArray(data) ? data : []);
    } catch (err: unknown) {
      if (err instanceof DOMException && err.name === "AbortError") return;
      if (seq !== lookupSeqRef.current) return;
      setLookupError("Failed to query organization intake lookup.");
    } finally {
      if (seq === lookupSeqRef.current) {
        setLookupLoading(false);
      }
    }
  };

  return (
    <div className="min-h-screen bg-zinc-50 pt-20 pb-32 px-4 sm:px-6 lg:px-8">
      <div className="max-w-7xl mx-auto space-y-6">
        {/* Header */}
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
          <div>
            <h1 className="text-3xl font-bold text-zinc-900 tracking-tight">
              Case Manager Dashboard
            </h1>
            <p className="text-sm text-zinc-500 mt-1">
              Caseload-Isolated Client Management &amp; Human-Reviewed Resource Matching
            </p>
          </div>
          <div className="flex items-center gap-3">
            {phiStatus && (
              <div
                className={`flex items-center gap-2 px-3 py-2 rounded-xl border text-xs font-medium ${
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
                  {phiStatus.phiEnabled ? "PHI Mode Enabled (Encrypted)" : "Non-PHI Pilot Mode"}
                </span>
              </div>
            )}
            <div className="flex items-center gap-3 bg-white px-4 py-2 rounded-xl border border-zinc-200 shadow-sm">
              <Users className="w-4 h-4 text-blue-500" />
              <span className="text-sm font-medium text-zinc-700" data-testid="caseload-count">
                My Caseload: {clients.length}
              </span>
            </div>
          </div>
        </div>

        {clientsError && (
          <div
            role="alert"
            className="flex items-center gap-2 p-4 rounded-xl bg-red-50 border border-red-200 text-sm text-red-700"
          >
            <AlertTriangle className="w-4 h-4 shrink-0" />
            <span>{clientsError}</span>
          </div>
        )}

        <div className="grid grid-cols-1 lg:grid-cols-3 gap-8">
          {/* Left Panel: Caseload List & Org-Wide Minimal Intake Lookup */}
          <div className="lg:col-span-1 bg-white rounded-2xl border border-zinc-200 shadow-sm overflow-hidden flex flex-col h-[640px]">
            <div className="flex border-b border-zinc-200 bg-zinc-50/70">
              <button
                type="button"
                onClick={() => setActiveTab("caseload")}
                className={`flex-1 py-3 text-xs font-semibold uppercase tracking-wide transition-colors ${
                  activeTab === "caseload"
                    ? "bg-white text-blue-600 border-b-2 border-blue-600"
                    : "text-zinc-500 hover:text-zinc-800"
                }`}
              >
                My Caseload ({clients.length})
              </button>
              <button
                type="button"
                onClick={() => setActiveTab("lookup")}
                className={`flex-1 py-3 text-xs font-semibold uppercase tracking-wide transition-colors ${
                  activeTab === "lookup"
                    ? "bg-white text-blue-600 border-b-2 border-blue-600"
                    : "text-zinc-500 hover:text-zinc-800"
                }`}
              >
                Intake Lookup
              </button>
            </div>

            {activeTab === "caseload" ? (
              <>
                <div className="p-4 border-b border-zinc-100 bg-zinc-50/50">
                  <div className="relative">
                    <Search className="w-4 h-4 absolute left-3 top-1/2 -translate-y-1/2 text-zinc-400" />
                    <input
                      type="text"
                      value={searchQuery}
                      onChange={(e) => setSearchQuery(e.target.value)}
                      placeholder="Search assigned clients..."
                      aria-label="Search assigned clients"
                      className="w-full pl-9 pr-4 py-2 rounded-lg border border-zinc-200 text-sm focus:outline-none focus:ring-2 focus:ring-blue-500"
                    />
                  </div>
                </div>
                <div className="flex-1 overflow-y-auto p-2 space-y-2">
                  {clientsLoading ? (
                    <div className="p-6 text-center text-sm text-zinc-500 flex items-center justify-center gap-2">
                      <Loader2 className="w-4 h-4 animate-spin" />
                      Loading caseload...
                    </div>
                  ) : filteredClients.length === 0 ? (
                    <div className="p-6 text-center text-sm text-zinc-500">
                      {clients.length === 0
                        ? "No clients are currently assigned to your caseload."
                        : "No assigned clients match your search."}
                    </div>
                  ) : (
                    filteredClients.map((client) => (
                      <button
                        key={client.id}
                        type="button"
                        onClick={() => handleSelectClient(client)}
                        className={`w-full text-left p-4 rounded-xl transition-colors ${
                          selectedClient?.id === client.id
                            ? "bg-blue-50 border border-blue-200"
                            : "hover:bg-zinc-50 border border-transparent"
                        }`}
                      >
                        <div className="flex justify-between items-start mb-1">
                          <h3 className="font-semibold text-zinc-900">
                            {client.firstName} {client.lastName}
                          </h3>
                          <span
                            className={`text-[10px] font-medium px-2 py-0.5 rounded-full ${
                              client.roi_status === "Signed"
                                ? "bg-emerald-100 text-emerald-700"
                                : "bg-amber-100 text-amber-700"
                            }`}
                          >
                            {client.roi_status === "Signed" ? "ROI Active" : "No ROI"}
                          </span>
                        </div>
                        <p className="text-xs text-zinc-500 flex items-center gap-1">
                          <Calendar className="w-3 h-3" /> HMIS: {client.hmis_id || "N/A"}
                        </p>
                      </button>
                    ))
                  )}
                </div>
              </>
            ) : (
              <>
                <form
                  onSubmit={handleOrgIntakeLookup}
                  className="p-4 border-b border-zinc-100 bg-zinc-50/50 space-y-2"
                >
                  <p className="text-xs text-zinc-500">
                    Minimal org-wide duplicate check (initials, status, and facility only — zero
                    PHI or case notes).
                  </p>
                  <div className="flex gap-2">
                    <input
                      type="text"
                      value={lookupQuery}
                      onChange={(e) => setLookupQuery(e.target.value)}
                      placeholder="First or last name..."
                      aria-label="Org-wide intake lookup"
                      className="flex-1 px-3 py-2 rounded-lg border border-zinc-200 text-sm focus:outline-none focus:ring-2 focus:ring-blue-500"
                    />
                    <button
                      type="submit"
                      disabled={lookupLoading}
                      className="px-3 py-2 bg-zinc-900 text-white text-xs font-semibold rounded-lg hover:bg-zinc-800 disabled:opacity-50"
                    >
                      {lookupLoading ? "..." : "Lookup"}
                    </button>
                  </div>
                  {lookupError && <p className="text-xs text-red-600">{lookupError}</p>}
                </form>
                <div className="flex-1 overflow-y-auto p-3 space-y-2">
                  {lookupResults.map((row) => (
                    <div
                      key={row.id}
                      className="p-3 rounded-xl border border-zinc-200 bg-zinc-50/60 flex items-center justify-between"
                    >
                      <div>
                        <p className="text-sm font-semibold text-zinc-900">
                          {row.display_name}{" "}
                          <span className="text-xs font-mono text-zinc-500">({row.initials})</span>
                        </p>
                        <p className="text-xs text-zinc-500">
                          {row.facility_name || "Unassigned facility"} &middot; Status:{" "}
                          {row.status}
                        </p>
                      </div>
                      <span
                        className={`text-[10px] font-semibold px-2 py-1 rounded-full flex items-center gap-1 ${
                          row.assigned_to_me
                            ? "bg-emerald-100 text-emerald-700"
                            : "bg-zinc-200 text-zinc-700"
                        }`}
                      >
                        <UserCheck className="w-3 h-3" />
                        {row.assigned_to_me ? "In Caseload" : "Other Caseload"}
                      </span>
                    </div>
                  ))}
                  {!lookupLoading && lookupResults.length === 0 && (
                    <p className="text-xs text-zinc-400 text-center py-8">
                      Run a lookup to check for existing intake records across your organization.
                    </p>
                  )}
                </div>
              </>
            )}
          </div>

          {/* Right Panel: Client Details, Notes & AI Resource Matching */}
          <div className="lg:col-span-2 space-y-6">
            {selectedClient ? (
              <>
                <div className="bg-white rounded-2xl border border-zinc-200 shadow-sm p-6">
                  <div className="flex justify-between items-start mb-6">
                    <div>
                      <h2 className="text-2xl font-bold text-zinc-900">
                        {selectedClient.firstName} {selectedClient.lastName}
                      </h2>
                      <p className="text-sm text-zinc-500 flex items-center gap-1 mt-1">
                        <MapPin className="w-4 h-4" />{" "}
                        {selectedClient.location_name
                          ? `${selectedClient.location_name}${selectedClient.room_number ? ` - Room ${selectedClient.room_number}` : ""}`
                          : "Unassigned Location"}
                      </p>
                    </div>
                    <span className="px-3 py-1 bg-blue-50 text-blue-700 rounded-lg text-xs font-semibold">
                      Caseload Verified
                    </span>
                  </div>

                  <div className="mb-6">
                    <h3 className="text-sm font-semibold text-zinc-900 mb-2 flex items-center gap-2">
                      <FileText className="w-4 h-4 text-zinc-500" />
                      Current Profile &amp; Notes
                    </h3>
                    <div className="p-4 bg-zinc-50 rounded-xl border border-zinc-100 text-sm text-zinc-700 leading-relaxed mb-4">
                      <div className="grid grid-cols-2 gap-y-2 text-sm mb-4">
                        <div className="text-zinc-500">Phone:</div>
                        <div className="font-medium">{selectedClient.phone || "N/A"}</div>
                        <div className="text-zinc-500">Medical:</div>
                        <div className="font-medium text-red-600">
                          {selectedClient.medical_issues || "None reported"}
                        </div>
                        <div className="text-zinc-500">Addictions:</div>
                        <div className="font-medium text-orange-600">
                          {selectedClient.addictions || "None reported"}
                        </div>
                        <div className="text-zinc-500">Medications:</div>
                        <div className="font-medium">{selectedClient.medications || "None"}</div>
                      </div>
                      <div className="border-t border-zinc-200 pt-4">
                        <h4 className="font-bold text-zinc-900 mb-2">Summary</h4>
                        {selectedClient.summary || "No summary available."}
                      </div>
                    </div>
                  </div>

                  {/* Resource Matching Input & Race-Guarded Action */}
                  <div className="space-y-3">
                    <label
                      htmlFor="resource-needs-input"
                      className="block text-xs font-semibold uppercase text-zinc-500"
                    >
                      Service Needs Query (De-identified for AI Resource Matching)
                    </label>
                    <textarea
                      id="resource-needs-input"
                      rows={2}
                      value={resourceQuery}
                      onChange={(e) => setResourceQuery(e.target.value)}
                      placeholder="e.g. Needs emergency housing voucher, winter coat, bus pass, and state ID assistance"
                      className="w-full rounded-xl border border-zinc-200 bg-zinc-50 px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-blue-500"
                    />
                    <button
                      type="button"
                      onClick={() => handleGetRecommendations()}
                      disabled={isGenerating || !resourceQuery.trim()}
                      className="w-full py-3 bg-blue-600 hover:bg-blue-700 text-white rounded-xl font-medium flex items-center justify-center gap-2 transition-colors disabled:opacity-60"
                    >
                      {isGenerating ? (
                        <Loader2 className="w-5 h-5 animate-spin" />
                      ) : (
                        <Sparkles className="w-5 h-5" />
                      )}
                      {isGenerating
                        ? "Agent Analyzing Service Needs..."
                        : "Find Best Resources via AI Agent"}
                    </button>
                  </div>
                </div>

                {/* AI Gate / Fallback Banner */}
                {aiStatusBanner && (
                  <div
                    role="alert"
                    className="p-4 rounded-2xl bg-amber-50 border border-amber-200 text-sm text-amber-900 flex items-start gap-3"
                  >
                    <AlertTriangle className="w-5 h-5 text-amber-600 shrink-0 mt-0.5" />
                    <div>
                      <p className="font-semibold">Manual Resource Fallback Active</p>
                      <p className="mt-1">{aiStatusBanner}</p>
                    </div>
                  </div>
                )}

                {/* AI Recommendations Output */}
                {aiRecommendations && (
                  <motion.div
                    initial={{ opacity: 0, y: 10 }}
                    animate={{ opacity: 1, y: 0 }}
                    className="bg-purple-50 rounded-2xl border border-purple-200 shadow-sm p-6"
                  >
                    <div className="flex items-center justify-between mb-3">
                      <h3 className="text-lg font-bold text-purple-900 flex items-center gap-2">
                        <Sparkles className="w-5 h-5 text-purple-600" />
                        AI Resource Recommendations
                      </h3>
                      <span className="text-[11px] font-semibold px-2.5 py-1 rounded-full bg-purple-200/70 text-purple-900">
                        Review Before Referral
                      </span>
                    </div>
                    <div
                      data-testid="ai-recommendations"
                      className="prose prose-sm prose-purple max-w-none text-purple-900 whitespace-pre-wrap"
                    >
                      {aiRecommendations}
                    </div>
                  </motion.div>
                )}

                {/* Manual Resource Directory Fallback */}
                {manualResources.length > 0 && (
                  <div className="bg-white rounded-2xl border border-zinc-200 shadow-sm p-6">
                    <h3 className="text-base font-bold text-zinc-900 mb-3 flex items-center gap-2">
                      <BookOpen className="w-4 h-4 text-blue-600" />
                      Manual Resource Directory
                    </h3>
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                      {manualResources.map((res, idx) => (
                        <div
                          key={`${res.category}-${idx}`}
                          className="p-3 rounded-xl border border-zinc-200 bg-zinc-50"
                        >
                          <p className="text-[11px] font-bold uppercase text-blue-600">
                            {res.category}
                          </p>
                          <p className="text-sm font-semibold text-zinc-900 mt-0.5">{res.title}</p>
                          <p className="text-xs text-zinc-600 mt-1">{res.description}</p>
                          <p className="text-xs font-medium text-zinc-800 mt-2">
                            {res.contactHint}
                          </p>
                        </div>
                      ))}
                    </div>
                  </div>
                )}

                {/* Encrypted Case Notes */}
                <div className="bg-white rounded-2xl border border-zinc-200 shadow-sm p-6 space-y-4">
                  <h3 className="text-base font-bold text-zinc-900">Case Notes (Encrypted)</h3>
                  <form onSubmit={handleSaveCaseNote} className="flex gap-2">
                    <input
                      type="text"
                      value={newNoteText}
                      onChange={(e) => setNewNoteText(e.target.value)}
                      placeholder="Add a case note..."
                      className="flex-1 rounded-xl border border-zinc-200 bg-zinc-50 px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-blue-500"
                    />
                    <button
                      type="submit"
                      disabled={isSavingNote || !newNoteText.trim()}
                      className="px-4 py-2 bg-zinc-900 hover:bg-zinc-800 text-white rounded-xl text-sm font-medium flex items-center gap-1.5 disabled:opacity-50"
                    >
                      <Send className="w-4 h-4" />
                      Save
                    </button>
                  </form>
                  {notesError && <p className="text-xs text-red-600">{notesError}</p>}
                  <div className="space-y-2 max-h-60 overflow-y-auto">
                    {notesLoading ? (
                      <p className="text-xs text-zinc-500">Loading notes...</p>
                    ) : caseNotes.length === 0 ? (
                      <p className="text-xs text-zinc-400 italic">No case notes recorded yet.</p>
                    ) : (
                      caseNotes.map((n) => (
                        <div
                          key={n.id}
                          className="p-3 rounded-xl bg-zinc-50 border border-zinc-100 text-sm text-zinc-800"
                        >
                          <p>{n.note}</p>
                          <p className="text-[11px] text-zinc-400 mt-1">
                            {n.firstName ? `${n.firstName} ${n.lastName || ""}` : "Staff"} &middot;{" "}
                            {new Date(n.created_at).toLocaleString()}
                          </p>
                        </div>
                      ))
                    )}
                  </div>
                </div>
              </>
            ) : (
              <div className="h-[640px] bg-white rounded-2xl border border-zinc-200 border-dashed flex flex-col items-center justify-center text-zinc-500">
                <Users className="w-12 h-12 mb-4 text-zinc-300" />
                <p>Select an assigned client to view details and run resource matching</p>
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
