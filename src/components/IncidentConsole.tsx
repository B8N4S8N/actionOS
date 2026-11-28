import { useCallback, useEffect, useMemo, useState } from "react";
import {
  AlertTriangle,
  CheckCircle2,
  Clock,
  Loader2,
  MapPin,
  PhoneCall,
  RefreshCw,
  ShieldAlert,
  UserCheck,
  XCircle,
} from "lucide-react";
import { useAuthSafe } from "../contexts/AuthContext";
import { apiFetch } from "../lib/api";

export type IncidentSeverity = "critical" | "high" | "medium" | "low";
export type IncidentLifecycleStatus = "ACTIVE" | "ACKNOWLEDGED" | "RESOLVED";
export type IncidentDeliveryStatus = "delivered" | "partial" | "failed" | "unconfigured";

export interface IncidentDeliveryReceipt {
  channel: string;
  target: string;
  status: "sent" | "failed";
  statusCode?: number;
  messageId?: string;
  error?: string;
  timestamp: string;
}

export interface SosIncident {
  id: string;
  organization_id: string;
  facility_id: string | null;
  site_id?: string | null;
  facility_name?: string | null;
  reported_by: string;
  reported_by_name?: string | null;
  severity: IncidentSeverity;
  location_note: string;
  description?: string | null;
  status: IncidentLifecycleStatus;
  lifecycle_status?: IncidentLifecycleStatus;
  triggered_at: string;
  acknowledged_by?: string | null;
  acknowledged_by_name?: string | null;
  acknowledged_at?: string | null;
  acknowledgment_note?: string | null;
  resolved_by?: string | null;
  resolved_by_name?: string | null;
  resolved_at?: string | null;
  resolution_notes?: string | null;
  delivery_status: IncidentDeliveryStatus;
  delivery_receipts: IncidentDeliveryReceipt[];
  delivery_warning?: string | null;
}

export interface IncidentConsoleProps {
  facilityId?: string | null;
  initialStatusFilter?: "ALL" | IncidentLifecycleStatus;
  onIncidentUpdated?: (incident: SosIncident) => void;
  className?: string;
}

type StatusFilter = "ALL" | IncidentLifecycleStatus;

const SEVERITY_BADGE_STYLES: Record<IncidentSeverity, string> = {
  critical: "bg-red-100 text-red-800 border-red-300",
  high: "bg-orange-100 text-orange-800 border-orange-300",
  medium: "bg-amber-100 text-amber-900 border-amber-300",
  low: "bg-zinc-100 text-zinc-700 border-zinc-300",
};

const LIFECYCLE_BADGE_STYLES: Record<IncidentLifecycleStatus, string> = {
  ACTIVE: "bg-red-600 text-white",
  ACKNOWLEDGED: "bg-blue-600 text-white",
  RESOLVED: "bg-emerald-600 text-white",
};

function formatDateTime(iso: string | null | undefined): string {
  if (!iso) return "—";
  try {
    return new Date(iso).toLocaleString([], {
      month: "short",
      day: "numeric",
      hour: "2-digit",
      minute: "2-digit",
    });
  } catch {
    return iso;
  }
}

function getDeliveryBadge(status: IncidentDeliveryStatus): {
  label: string;
  className: string;
} {
  switch (status) {
    case "delivered":
      return {
        label: "Verified Delivery",
        className: "bg-emerald-50 text-emerald-800 border-emerald-300",
      };
    case "partial":
      return {
        label: "Partial Delivery",
        className: "bg-amber-50 text-amber-900 border-amber-300",
      };
    case "failed":
      return {
        label: "External Delivery Failed (Internal Log Only)",
        className: "bg-red-50 text-red-800 border-red-300",
      };
    case "unconfigured":
    default:
      return {
        label: "Internal Log Only (Alerts Unconfigured)",
        className: "bg-amber-50 text-amber-900 border-amber-300",
      };
  }
}

export default function IncidentConsole({
  facilityId,
  initialStatusFilter = "ALL",
  onIncidentUpdated,
  className = "",
}: IncidentConsoleProps) {
  const { isProvisioned, hasCapability } = useAuthSafe();
  const canManageIncidents = !isProvisioned || hasCapability("incidents:write");

  const [incidents, setIncidents] = useState<SosIncident[]>([]);
  const [statusFilter, setStatusFilter] = useState<StatusFilter>(initialStatusFilter);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  const [busyId, setBusyId] = useState<string | null>(null);
  const [ackNotesById, setAckNotesById] = useState<Record<string, string>>({});
  const [resolvingId, setResolvingId] = useState<string | null>(null);
  const [resolutionNotesById, setResolutionNotesById] = useState<Record<string, string>>({});

  const fetchIncidents = useCallback(
    async (signal?: AbortSignal) => {
      setLoading(true);
      setError(null);
      try {
        const params = new URLSearchParams();
        if (facilityId) {
          params.set("facility_id", facilityId);
        }
        const query = params.toString() ? `?${params.toString()}` : "";
        const response = await apiFetch(`/api/sos${query}`, { signal });
        if (!response.ok) {
          const parsed = (await response.json().catch(() => ({}))) as { error?: string };
          throw new Error(parsed.error || `Failed to load SOS incidents (${response.status})`);
        }
        const data = (await response.json()) as { incidents?: SosIncident[] };
        setIncidents(Array.isArray(data.incidents) ? data.incidents : []);
      } catch (err) {
        if (err instanceof Error && err.name === "AbortError") {
          return;
        }
        setError(err instanceof Error ? err.message : "Failed to load SOS incidents.");
      } finally {
        setLoading(false);
      }
    },
    [facilityId]
  );

  useEffect(() => {
    const controller = new AbortController();
    void fetchIncidents(controller.signal);
    return () => controller.abort();
  }, [fetchIncidents]);

  const counts = useMemo(() => {
    const summary = { ALL: incidents.length, ACTIVE: 0, ACKNOWLEDGED: 0, RESOLVED: 0 };
    for (const item of incidents) {
      const state = item.lifecycle_status ?? item.status;
      if (state === "ACTIVE") summary.ACTIVE += 1;
      else if (state === "ACKNOWLEDGED") summary.ACKNOWLEDGED += 1;
      else if (state === "RESOLVED") summary.RESOLVED += 1;
    }
    return summary;
  }, [incidents]);

  const filteredIncidents = useMemo(() => {
    if (statusFilter === "ALL") return incidents;
    return incidents.filter((item) => (item.lifecycle_status ?? item.status) === statusFilter);
  }, [incidents, statusFilter]);

  const replaceIncident = (updated: SosIncident) => {
    setIncidents((prev) => prev.map((item) => (item.id === updated.id ? updated : item)));
    onIncidentUpdated?.(updated);
  };

  const handleAcknowledge = async (incidentId: string) => {
    setBusyId(incidentId);
    setActionError(null);
    try {
      const note = ackNotesById[incidentId]?.trim();
      const response = await apiFetch(`/api/sos/${encodeURIComponent(incidentId)}/acknowledge`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(note ? { note } : {}),
      });
      const parsed = (await response.json().catch(() => ({}))) as {
        error?: string;
        incident?: SosIncident;
      };
      if (!response.ok || !parsed.incident) {
        throw new Error(parsed.error || `Failed to acknowledge incident (${response.status})`);
      }
      replaceIncident(parsed.incident);
      setAckNotesById((prev) => {
        const next = { ...prev };
        delete next[incidentId];
        return next;
      });
    } catch (err) {
      setActionError(err instanceof Error ? err.message : "Failed to acknowledge SOS incident.");
    } finally {
      setBusyId(null);
    }
  };

  const handleResolveSubmit = async (incidentId: string) => {
    const resolutionNotes = (resolutionNotesById[incidentId] ?? "").trim();
    if (!resolutionNotes) {
      setActionError("Please enter resolution notes before resolving this incident.");
      return;
    }

    setBusyId(incidentId);
    setActionError(null);
    try {
      const response = await apiFetch(`/api/sos/${encodeURIComponent(incidentId)}/resolve`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ resolution_notes: resolutionNotes }),
      });
      const parsed = (await response.json().catch(() => ({}))) as {
        error?: string;
        incident?: SosIncident;
      };
      if (!response.ok || !parsed.incident) {
        throw new Error(parsed.error || `Failed to resolve incident (${response.status})`);
      }
      replaceIncident(parsed.incident);
      setResolvingId(null);
      setResolutionNotesById((prev) => {
        const next = { ...prev };
        delete next[incidentId];
        return next;
      });
    } catch (err) {
      setActionError(err instanceof Error ? err.message : "Failed to resolve SOS incident.");
    } finally {
      setBusyId(null);
    }
  };

  return (
    <section
      aria-label="SOS Incident Console"
      className={`bg-white rounded-2xl border border-zinc-200 shadow-sm overflow-hidden ${className}`}
    >
      {/* Header */}
      <div className="px-5 py-4 border-b border-zinc-200 flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-2.5">
          <div className="w-9 h-9 rounded-xl bg-red-50 text-red-700 border border-red-200 flex items-center justify-center">
            <ShieldAlert className="w-5 h-5" />
          </div>
          <div>
            <h2 className="text-base font-bold text-zinc-900">SOS Incident Console</h2>
            <p className="text-xs text-zinc-500">
              Verified emergency alert receipts, responder acknowledgments, and incident resolution
            </p>
          </div>
        </div>

        <button
          type="button"
          onClick={() => void fetchIncidents()}
          disabled={loading}
          className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl border border-zinc-200 bg-zinc-50 text-xs font-medium text-zinc-700 hover:bg-zinc-100 transition-colors disabled:opacity-50"
        >
          <RefreshCw className={`w-3.5 h-3.5 ${loading ? "animate-spin" : ""}`} />
          Refresh
        </button>
      </div>

      {/* Always-Visible 911 Notice */}
      <div className="px-5 py-2.5 bg-red-50 border-b border-red-200 flex items-center gap-2 text-xs text-red-900 font-medium">
        <PhoneCall className="w-4 h-4 text-red-700 shrink-0" />
        <span>For life-threatening emergencies, call 911 immediately.</span>
      </div>

      {/* Filter Tabs */}
      <div className="px-5 py-3 border-b border-zinc-100 flex flex-wrap items-center gap-2">
        {(["ALL", "ACTIVE", "ACKNOWLEDGED", "RESOLVED"] as const).map((tab) => {
          const selected = statusFilter === tab;
          const label =
            tab === "ALL"
              ? `All (${counts.ALL})`
              : `${tab.charAt(0)}${tab.slice(1).toLowerCase()} (${counts[tab]})`;
          return (
            <button
              key={tab}
              type="button"
              onClick={() => setStatusFilter(tab)}
              aria-pressed={selected}
              className={`px-3 py-1.5 rounded-xl text-xs font-semibold transition-colors ${
                selected
                  ? "bg-zinc-900 text-white"
                  : "bg-zinc-100 text-zinc-700 hover:bg-zinc-200"
              }`}
            >
              {label}
            </button>
          );
        })}
      </div>

      {/* Error Banners */}
      {(error || actionError) && (
        <div
          role="alert"
          className="mx-5 mt-4 p-3 rounded-xl bg-red-50 border border-red-300 text-xs text-red-800 flex items-center justify-between gap-2"
        >
          <div className="flex items-center gap-2">
            <XCircle className="w-4 h-4 shrink-0" />
            <span>{actionError || error}</span>
          </div>
          {actionError ? (
            <button
              type="button"
              onClick={() => setActionError(null)}
              className="font-semibold underline"
            >
              Dismiss
            </button>
          ) : (
            <button
              type="button"
              onClick={() => void fetchIncidents()}
              className="font-semibold underline"
            >
              Retry
            </button>
          )}
        </div>
      )}

      {/* Incident List */}
      <div className="p-5 space-y-4">
        {loading && incidents.length === 0 ? (
          <div className="py-10 flex items-center justify-center gap-2 text-sm text-zinc-500">
            <Loader2 className="w-4 h-4 animate-spin" />
            Loading SOS incidents...
          </div>
        ) : filteredIncidents.length === 0 ? (
          <div className="py-10 text-center text-sm text-zinc-500 border border-dashed border-zinc-200 rounded-xl">
            No {statusFilter === "ALL" ? "" : statusFilter.toLowerCase() + " "}SOS incidents
            found.
          </div>
        ) : (
          filteredIncidents.map((incident) => {
            const status = incident.lifecycle_status ?? incident.status;
            const deliveryBadge = getDeliveryBadge(incident.delivery_status);
            const isBusy = busyId === incident.id;
            const isResolveOpen = resolvingId === incident.id;

            return (
              <article
                key={incident.id}
                data-testid={`incident-card-${incident.id}`}
                className="rounded-2xl border border-zinc-200 bg-zinc-50/50 p-4 space-y-3"
              >
                {/* Top Badges & Meta */}
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <div className="space-y-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span
                        className={`px-2 py-0.5 rounded-full text-[11px] font-bold uppercase tracking-wide ${LIFECYCLE_BADGE_STYLES[status]}`}
                      >
                        {status}
                      </span>
                      <span
                        className={`px-2 py-0.5 rounded-full border text-[11px] font-bold uppercase ${SEVERITY_BADGE_STYLES[incident.severity]}`}
                      >
                        {incident.severity}
                      </span>
                      <span
                        className={`px-2 py-0.5 rounded-full border text-[11px] font-semibold ${deliveryBadge.className}`}
                      >
                        {deliveryBadge.label}
                      </span>
                    </div>

                    <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-sm font-semibold text-zinc-900 pt-0.5">
                      <span className="inline-flex items-center gap-1">
                        <MapPin className="w-3.5 h-3.5 text-zinc-500" />
                        {incident.location_note}
                      </span>
                      {incident.facility_name && (
                        <span className="text-xs font-medium text-zinc-500">
                          Facility: {incident.facility_name}
                        </span>
                      )}
                    </div>

                    {incident.description && (
                      <p className="text-xs text-zinc-700 leading-relaxed">
                        {incident.description}
                      </p>
                    )}
                  </div>

                  <div className="text-right text-[11px] text-zinc-500 space-y-0.5">
                    <div className="inline-flex items-center gap-1">
                      <Clock className="w-3 h-3" />
                      {formatDateTime(incident.triggered_at)}
                    </div>
                    <div>Reported by: {incident.reported_by_name || incident.reported_by}</div>
                    <div className="font-mono text-[10px] text-zinc-400">{incident.id}</div>
                  </div>
                </div>

                {/* Delivery Warning & Receipts */}
                {incident.delivery_warning && (
                  <div
                    role="alert"
                    className="flex items-start gap-2 rounded-xl bg-amber-50 border border-amber-300 px-3 py-2 text-xs text-amber-950"
                  >
                    <AlertTriangle className="w-4 h-4 text-amber-700 shrink-0 mt-0.5" />
                    <span>{incident.delivery_warning}</span>
                  </div>
                )}

                {incident.delivery_receipts.length > 0 && (
                  <div className="bg-white rounded-xl border border-zinc-200 p-2.5 space-y-1.5">
                    <div className="text-[11px] font-semibold text-zinc-600 uppercase tracking-wide">
                      Delivery Receipts ({incident.delivery_receipts.length})
                    </div>
                    <div className="grid gap-1.5 sm:grid-cols-2">
                      {incident.delivery_receipts.map((receipt, index) => (
                        <div
                          key={`${incident.id}-rcpt-${index}`}
                          className="flex items-center justify-between gap-2 text-xs bg-zinc-50 border border-zinc-200 rounded-lg px-2.5 py-1.5"
                        >
                          <div className="min-w-0">
                            <div className="font-semibold text-zinc-800 capitalize truncate">
                              {receipt.channel}: {receipt.target}
                            </div>
                            {receipt.error && (
                              <div className="text-[11px] text-red-700 truncate">
                                {receipt.error}
                              </div>
                            )}
                          </div>
                          <div className="shrink-0 text-right">
                            <span
                              className={`px-1.5 py-0.5 rounded text-[10px] font-bold uppercase ${
                                receipt.status === "sent"
                                  ? "bg-emerald-100 text-emerald-800"
                                  : "bg-red-100 text-red-800"
                              }`}
                            >
                              {receipt.status}
                            </span>
                            <div className="text-[10px] text-zinc-500 mt-0.5">
                              {formatDateTime(receipt.timestamp)}
                            </div>
                          </div>
                        </div>
                      ))}
                    </div>
                  </div>
                )}

                {/* Responder Timeline */}
                {(incident.acknowledged_at || incident.resolved_at) && (
                  <div className="bg-white rounded-xl border border-zinc-200 p-3 space-y-2 text-xs">
                    {incident.acknowledged_at && (
                      <div className="flex items-start gap-2 text-blue-900">
                        <UserCheck className="w-4 h-4 text-blue-600 shrink-0 mt-0.5" />
                        <div>
                          <span className="font-semibold">Acknowledged</span> by{" "}
                          {incident.acknowledged_by_name || incident.acknowledged_by} at{" "}
                          {formatDateTime(incident.acknowledged_at)}
                          {incident.acknowledgment_note && (
                            <p className="text-zinc-600 mt-0.5">
                              Note: {incident.acknowledgment_note}
                            </p>
                          )}
                        </div>
                      </div>
                    )}

                    {incident.resolved_at && (
                      <div className="flex items-start gap-2 text-emerald-900">
                        <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0 mt-0.5" />
                        <div>
                          <span className="font-semibold">Resolved</span> by{" "}
                          {incident.resolved_by_name || incident.resolved_by} at{" "}
                          {formatDateTime(incident.resolved_at)}
                          {incident.resolution_notes && (
                            <p className="text-zinc-700 mt-0.5">
                              Resolution: {incident.resolution_notes}
                            </p>
                          )}
                        </div>
                      </div>
                    )}
                  </div>
                )}

                {/* Responder Actions */}
                {canManageIncidents && status !== "RESOLVED" && (
                  <div className="pt-1 space-y-2.5">
                    {status === "ACTIVE" && !isResolveOpen && (
                      <div className="flex flex-wrap items-center gap-2">
                        <input
                          type="text"
                          value={ackNotesById[incident.id] ?? ""}
                          onChange={(e) =>
                            setAckNotesById((prev) => ({
                              ...prev,
                              [incident.id]: e.target.value,
                            }))
                          }
                          placeholder="Optional responder note (e.g. En route to lobby)"
                          aria-label={`Responder note for incident ${incident.id}`}
                          className="flex-1 min-w-[200px] px-3 py-1.5 text-xs bg-white border border-zinc-200 rounded-xl focus:outline-none focus:ring-2 focus:ring-blue-500"
                        />
                        <button
                          type="button"
                          onClick={() => void handleAcknowledge(incident.id)}
                          disabled={isBusy}
                          className="px-3.5 py-1.5 rounded-xl bg-blue-600 text-white text-xs font-semibold hover:bg-blue-700 transition-colors disabled:opacity-50 inline-flex items-center gap-1.5"
                        >
                          {isBusy ? (
                            <Loader2 className="w-3.5 h-3.5 animate-spin" />
                          ) : (
                            <UserCheck className="w-3.5 h-3.5" />
                          )}
                          Acknowledge
                        </button>
                        <button
                          type="button"
                          onClick={() => setResolvingId(incident.id)}
                          disabled={isBusy}
                          className="px-3.5 py-1.5 rounded-xl bg-emerald-600 text-white text-xs font-semibold hover:bg-emerald-700 transition-colors disabled:opacity-50"
                        >
                          Resolve Incident
                        </button>
                      </div>
                    )}

                    {status === "ACKNOWLEDGED" && !isResolveOpen && (
                      <div className="flex justify-end">
                        <button
                          type="button"
                          onClick={() => setResolvingId(incident.id)}
                          disabled={isBusy}
                          className="px-3.5 py-1.5 rounded-xl bg-emerald-600 text-white text-xs font-semibold hover:bg-emerald-700 transition-colors disabled:opacity-50 inline-flex items-center gap-1.5"
                        >
                          <CheckCircle2 className="w-3.5 h-3.5" />
                          Resolve Incident
                        </button>
                      </div>
                    )}

                    {isResolveOpen && (
                      <div className="bg-white rounded-xl border border-emerald-300 p-3 space-y-2.5">
                        <label
                          htmlFor={`resolve-notes-${incident.id}`}
                          className="block text-xs font-semibold text-zinc-800"
                        >
                          Resolution Notes (Required)
                        </label>
                        <textarea
                          id={`resolve-notes-${incident.id}`}
                          rows={2}
                          value={resolutionNotesById[incident.id] ?? ""}
                          onChange={(e) =>
                            setResolutionNotesById((prev) => ({
                              ...prev,
                              [incident.id]: e.target.value,
                            }))
                          }
                          placeholder="Document actions taken, responder outcome, and follow-up..."
                          className="w-full px-3 py-2 text-xs bg-zinc-50 border border-zinc-200 rounded-xl focus:outline-none focus:ring-2 focus:ring-emerald-500"
                        />
                        <div className="flex items-center justify-end gap-2">
                          <button
                            type="button"
                            onClick={() => setResolvingId(null)}
                            disabled={isBusy}
                            className="px-3 py-1.5 rounded-xl bg-zinc-100 text-zinc-700 text-xs font-medium hover:bg-zinc-200 transition-colors"
                          >
                            Cancel
                          </button>
                          <button
                            type="button"
                            onClick={() => void handleResolveSubmit(incident.id)}
                            disabled={isBusy}
                            className="px-3.5 py-1.5 rounded-xl bg-emerald-600 text-white text-xs font-semibold hover:bg-emerald-700 transition-colors disabled:opacity-50 inline-flex items-center gap-1.5"
                          >
                            {isBusy ? (
                              <Loader2 className="w-3.5 h-3.5 animate-spin" />
                            ) : (
                              <CheckCircle2 className="w-3.5 h-3.5" />
                            )}
                            Confirm Resolution
                          </button>
                        </div>
                      </div>
                    )}
                  </div>
                )}
              </article>
            );
          })
        )}
      </div>
    </section>
  );
}
