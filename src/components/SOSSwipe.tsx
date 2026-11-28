import { useState } from "react";
import { motion, useDragControls, AnimatePresence } from "motion/react";
import {
  AlertTriangle,
  CheckCircle2,
  ChevronRight,
  Clock,
  Loader2,
  PhoneCall,
  ShieldAlert,
  X,
  XCircle,
} from "lucide-react";
import { useAuthSafe } from "../contexts/AuthContext";
import { apiFetch } from "../lib/api";

export type SosSeverityLevel = "critical" | "high" | "medium" | "low";
export type SosDeliveryStatus = "delivered" | "partial" | "failed" | "unconfigured";

export interface SosDeliveryReceipt {
  channel: string;
  target: string;
  status: "sent" | "failed";
  statusCode?: number;
  messageId?: string;
  error?: string;
  timestamp: string;
}

export interface SosTriggerResponse {
  success: boolean;
  id: string;
  status: "ACTIVE" | "ACKNOWLEDGED" | "RESOLVED";
  lifecycle_status?: "ACTIVE" | "ACKNOWLEDGED" | "RESOLVED";
  severity: SosSeverityLevel;
  delivery_status: SosDeliveryStatus;
  delivery_receipts: SosDeliveryReceipt[];
  delivery_warning?: string | null;
  warning?: string | null;
  message?: string;
  incident?: {
    id: string;
    severity: SosSeverityLevel;
    location_note: string;
    triggered_at: string;
    status: "ACTIVE" | "ACKNOWLEDGED" | "RESOLVED";
  };
}

const SEVERITY_OPTIONS: ReadonlyArray<{
  value: SosSeverityLevel;
  label: string;
  badgeClass: string;
}> = [
  { value: "critical", label: "Critical", badgeClass: "bg-red-600 text-white border-red-600" },
  { value: "high", label: "High", badgeClass: "bg-orange-600 text-white border-orange-600" },
  { value: "medium", label: "Medium", badgeClass: "bg-amber-500 text-zinc-950 border-amber-500" },
  { value: "low", label: "Low", badgeClass: "bg-zinc-700 text-white border-zinc-700" },
];

function formatReceiptTime(iso: string): string {
  try {
    return new Date(iso).toLocaleTimeString([], {
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
  } catch {
    return iso;
  }
}

export default function SOSSwipe() {
  const { siteId, roles } = useAuthSafe();
  const [isOpen, setIsOpen] = useState(false);
  const [isTriggered, setIsTriggered] = useState(false);
  const [showConfirm, setShowConfirm] = useState(false);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [severity, setSeverity] = useState<SosSeverityLevel>("high");
  const [locationNote, setLocationNote] = useState("");
  const [description, setDescription] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<SosTriggerResponse | null>(null);
  const controls = useDragControls();

  // Defense-in-depth: never render staff SOS trigger for resident-only accounts
  if (roles.length > 0 && !roles.some((role) => role !== "resident")) {
    return null;
  }

  const resetPanelState = () => {
    setShowConfirm(false);
    setError(null);
    setIsTriggered(false);
    setResult(null);
  };

  const handleDragEnd = (_event: unknown, info: { offset: { x: number } }) => {
    if (info.offset.x > 150) {
      setError(null);
      setResult(null);
      setShowConfirm(true);
    }
  };

  const handleOpenConfirm = () => {
    setError(null);
    setResult(null);
    setShowConfirm(true);
  };

  const handleConfirmSOS = async () => {
    setIsSubmitting(true);
    setError(null);

    try {
      const payload: Record<string, unknown> = {
        severity,
        location_note: locationNote.trim() || "Triggered via SOS panel",
      };
      if (siteId) {
        payload.facility_id = siteId;
      }
      if (description.trim()) {
        payload.description = description.trim();
      }

      const response = await apiFetch("/api/sos", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });

      const parsed = (await response.json().catch(() => ({}))) as Partial<SosTriggerResponse> & {
        error?: string;
      };

      if (!response.ok || !parsed.id) {
        throw new Error(
          parsed.error || `SOS request failed (HTTP ${response.status}). Call 911 immediately if this is an emergency.`
        );
      }

      const normalizedResult: SosTriggerResponse = {
        success: true,
        id: parsed.id,
        status: parsed.status ?? "ACTIVE",
        lifecycle_status: parsed.lifecycle_status ?? parsed.status ?? "ACTIVE",
        severity: parsed.severity ?? severity,
        delivery_status: parsed.delivery_status ?? "unconfigured",
        delivery_receipts: Array.isArray(parsed.delivery_receipts) ? parsed.delivery_receipts : [],
        delivery_warning: parsed.delivery_warning ?? parsed.warning ?? null,
        warning: parsed.warning ?? parsed.delivery_warning ?? null,
        message: parsed.message,
        incident: parsed.incident,
      };

      setIsTriggered(true);
      setResult(normalizedResult);
      setShowConfirm(false);
    } catch (err) {
      console.error("SOS trigger failed:", err);
      setError(
        err instanceof Error
          ? err.message
          : "Failed to submit SOS incident. Call 911 immediately for life-threatening emergencies."
      );
      setShowConfirm(false);
      setIsTriggered(false);
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleCancel = () => {
    setShowConfirm(false);
    setError(null);
    setIsTriggered(false);
  };

  const isVerifiedDelivery =
    result?.delivery_status === "delivered" || result?.delivery_status === "partial";
  const isUnnotified =
    result?.delivery_status === "unconfigured" || result?.delivery_status === "failed";

  return (
    <div className="fixed bottom-24 right-6 z-[60] flex flex-col items-end gap-3">
      <AnimatePresence>
        {isOpen && (
          <motion.div
            initial={{ opacity: 0, scale: 0.92, y: 16 }}
            animate={{ opacity: 1, scale: 1, y: 0 }}
            exit={{ opacity: 0, scale: 0.92, y: 16 }}
            className="mb-2 flex flex-col items-end gap-2.5 w-[22rem] max-w-[calc(100vw-2rem)]"
          >
            {/* Always-Visible 911 Guidance Banner */}
            <div
              role="note"
              data-testid="sos-911-guidance"
              className="w-full bg-red-950 text-red-50 border border-red-700 rounded-2xl px-3.5 py-2.5 shadow-lg text-xs leading-relaxed"
            >
              <div className="flex items-center gap-1.5 font-bold uppercase tracking-wider text-[10px] text-red-200 mb-1">
                <PhoneCall className="w-3.5 h-3.5 shrink-0" />
                Emergency Safety Notice
              </div>
              For life-threatening emergencies, call 911 immediately.
            </div>

            {/* Submission Error Card */}
            {error && (
              <div
                role="alert"
                data-testid="sos-error-banner"
                className="w-full bg-red-50 border-2 border-red-400 rounded-2xl p-3.5 shadow-xl text-xs text-red-900 space-y-2"
              >
                <div className="flex items-center gap-2 font-bold text-red-800">
                  <XCircle className="w-4 h-4 shrink-0" />
                  SOS Could Not Be Logged
                </div>
                <p className="leading-relaxed">{error}</p>
                <p className="font-semibold text-red-950">
                  Call 911 or contact your on-call supervisor directly right now.
                </p>
                <button
                  type="button"
                  onClick={() => setError(null)}
                  className="px-3 py-1.5 bg-red-700 text-white rounded-lg font-medium hover:bg-red-800 transition-colors"
                >
                  Dismiss & Retry
                </button>
              </div>
            )}

            {/* Honest Post-Trigger Delivery Status Card */}
            {result && isVerifiedDelivery && (
              <div
                role="status"
                data-testid="sos-verified-delivery-card"
                className={`w-full rounded-2xl shadow-xl border-2 p-4 space-y-2.5 ${
                  result.delivery_status === "delivered"
                    ? "bg-emerald-50 border-emerald-400 text-emerald-950"
                    : "bg-amber-50 border-amber-400 text-amber-950"
                }`}
              >
                <div className="flex items-start justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <CheckCircle2
                      className={`w-5 h-5 shrink-0 ${
                        result.delivery_status === "delivered"
                          ? "text-emerald-700"
                          : "text-amber-700"
                      }`}
                    />
                    <div>
                      <h3 className="font-bold text-sm">
                        {result.delivery_status === "delivered"
                          ? "SOS Alert Dispatched"
                          : "SOS Alert Partially Dispatched"}
                      </h3>
                      <div className="flex items-center gap-1.5 text-[11px] opacity-85 mt-0.5">
                        <Clock className="w-3 h-3" />
                        <span>Awaiting Acknowledgment ({result.status})</span>
                      </div>
                    </div>
                  </div>
                  <span className="px-2 py-0.5 rounded-full bg-white/80 border border-current/20 text-[10px] font-bold uppercase">
                    {result.severity}
                  </span>
                </div>

                <div className="text-[11px] font-mono bg-white/70 rounded-lg px-2.5 py-1.5 border border-black/10 break-all">
                  Incident ID: {result.id}
                </div>

                {result.delivery_receipts.length > 0 && (
                  <div className="space-y-1.5">
                    <div className="text-[11px] font-semibold uppercase tracking-wide opacity-80">
                      Delivery Receipts
                    </div>
                    <ul className="space-y-1">
                      {result.delivery_receipts.map((receipt, index) => (
                        <li
                          key={`${receipt.channel}-${receipt.target}-${index}`}
                          className="flex items-center justify-between gap-2 text-[11px] bg-white/80 rounded-lg px-2.5 py-1.5 border border-black/10"
                        >
                          <div className="min-w-0">
                            <span className="font-semibold capitalize">{receipt.channel}</span>
                            <span className="text-zinc-500"> · </span>
                            <span className="truncate">{receipt.target}</span>
                            {receipt.error && (
                              <div className="text-red-700 text-[10px] mt-0.5">{receipt.error}</div>
                            )}
                          </div>
                          <div className="shrink-0 text-right">
                            <span
                              className={`inline-block px-1.5 py-0.5 rounded text-[10px] font-bold uppercase ${
                                receipt.status === "sent"
                                  ? "bg-emerald-100 text-emerald-800"
                                  : "bg-red-100 text-red-800"
                              }`}
                            >
                              {receipt.status}
                            </span>
                            <div className="text-[10px] text-zinc-500 mt-0.5">
                              {formatReceiptTime(receipt.timestamp)}
                            </div>
                          </div>
                        </li>
                      ))}
                    </ul>
                  </div>
                )}

                {result.delivery_warning && (
                  <p className="text-xs font-medium text-amber-900 bg-amber-100/80 border border-amber-300 rounded-xl p-2.5 leading-relaxed">
                    {result.delivery_warning}
                  </p>
                )}

                <div className="flex justify-end pt-1">
                  <button
                    type="button"
                    onClick={resetPanelState}
                    className="px-3 py-1.5 bg-zinc-900 text-white rounded-xl text-xs font-medium hover:bg-zinc-800 transition-colors"
                  >
                    Done
                  </button>
                </div>
              </div>
            )}

            {result && isUnnotified && (
              <div
                role="alert"
                data-testid="sos-unnotified-warning-card"
                className="w-full bg-red-50 rounded-2xl shadow-xl border-2 border-red-500 p-4 space-y-2.5 text-red-950"
              >
                <div className="flex items-start justify-between gap-2">
                  <div className="flex items-center gap-2 text-red-800">
                    <AlertTriangle className="w-5 h-5 shrink-0" />
                    <h3 className="font-bold text-sm">
                      Logged Internally Only — External Responders NOT Notified
                    </h3>
                  </div>
                </div>

                <div className="inline-flex items-center px-2 py-0.5 rounded-full bg-amber-100 border border-amber-400 text-amber-950 text-[10px] font-bold uppercase tracking-wider">
                  {result.delivery_status === "failed"
                    ? "External Delivery Failed"
                    : "External Alerts Unconfigured"}
                </div>

                <p className="text-xs leading-relaxed font-semibold text-red-900">
                  {result.delivery_warning ||
                    "This incident was recorded internally only. External responders were NOT notified automatically. Call 911 or contact your on-call supervisor directly immediately."}
                </p>

                <div className="text-[11px] font-mono bg-white rounded-lg px-2.5 py-1.5 border border-red-200 break-all">
                  Incident ID: {result.id}
                </div>

                {result.delivery_receipts.length > 0 && (
                  <ul className="space-y-1">
                    {result.delivery_receipts.map((receipt, index) => (
                      <li
                        key={`${receipt.channel}-${index}`}
                        className="text-[11px] bg-white rounded-lg px-2.5 py-1.5 border border-red-200"
                      >
                        <span className="font-semibold capitalize">{receipt.channel}</span>
                        <span className="text-red-700 font-semibold"> ({receipt.status})</span>
                        {receipt.error ? `: ${receipt.error}` : ""}
                      </li>
                    ))}
                  </ul>
                )}

                <div className="flex justify-end pt-1">
                  <button
                    type="button"
                    onClick={resetPanelState}
                    className="px-3 py-1.5 bg-red-800 text-white rounded-xl text-xs font-medium hover:bg-red-900 transition-colors"
                  >
                    Acknowledge Warning
                  </button>
                </div>
              </div>
            )}

            {/* Confirmation Dialog */}
            {showConfirm && !result && (
              <div
                role="dialog"
                aria-label="Confirm SOS Incident"
                className="w-full bg-white rounded-2xl shadow-2xl border-2 border-red-400 p-4 space-y-3"
              >
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2 text-red-700">
                    <ShieldAlert className="w-5 h-5 shrink-0" />
                    <h3 className="font-bold text-sm">Confirm SOS Incident</h3>
                  </div>
                  <span className="px-2 py-0.5 rounded-full bg-red-100 text-red-800 text-[10px] font-bold uppercase tracking-wider">
                    {severity}
                  </span>
                </div>

                <div className="text-xs text-zinc-700 bg-zinc-50 border border-zinc-200 rounded-xl p-2.5 space-y-1">
                  <div>
                    <span className="font-semibold text-zinc-900">Location:</span>{" "}
                    {locationNote.trim() || "Triggered via SOS panel"}
                  </div>
                  {description.trim() && (
                    <div>
                      <span className="font-semibold text-zinc-900">Details:</span>{" "}
                      {description.trim()}
                    </div>
                  )}
                </div>

                <p className="text-[11px] text-red-800 bg-red-50 border border-red-200 rounded-xl p-2.5 font-medium leading-relaxed">
                  Submitting logs an active SOS incident and attempts configured responder channels.
                  For life-threatening emergencies, call 911 immediately.
                </p>

                <div className="flex gap-2">
                  <button
                    type="button"
                    onClick={handleCancel}
                    disabled={isSubmitting}
                    className="flex-1 px-4 py-2 bg-zinc-100 text-zinc-700 rounded-xl font-medium text-sm hover:bg-zinc-200 transition-colors disabled:opacity-50"
                  >
                    Cancel
                  </button>
                  <button
                    type="button"
                    onClick={handleConfirmSOS}
                    disabled={isSubmitting}
                    className="flex-1 px-4 py-2 bg-red-600 text-white rounded-xl font-semibold text-sm hover:bg-red-700 transition-colors disabled:opacity-50 flex items-center justify-center gap-2"
                  >
                    {isSubmitting ? (
                      <>
                        <Loader2 className="w-4 h-4 animate-spin" />
                        Dispatching...
                      </>
                    ) : (
                      "Confirm & Send SOS"
                    )}
                  </button>
                </div>
              </div>
            )}

            {/* Incident Inputs & Swipe Control */}
            {!result && (
              <div className="w-full bg-white rounded-2xl shadow-2xl border border-zinc-200 p-3.5 space-y-3">
                <div className="flex items-center justify-between">
                  <span className="text-xs font-bold uppercase tracking-wider text-zinc-800">
                    Staff SOS Alert
                  </span>
                  <span className="text-[11px] text-zinc-500">Staff Only</span>
                </div>

                {/* Severity Selector */}
                <div className="space-y-1">
                  <label className="block text-[11px] font-semibold text-zinc-700">
                    Severity
                  </label>
                  <div className="grid grid-cols-4 gap-1.5" role="group" aria-label="SOS Severity">
                    {SEVERITY_OPTIONS.map((opt) => {
                      const active = severity === opt.value;
                      return (
                        <button
                          key={opt.value}
                          type="button"
                          aria-pressed={active}
                          onClick={() => setSeverity(opt.value)}
                          className={`px-2 py-1.5 rounded-lg text-[11px] font-semibold border transition-colors ${
                            active
                              ? opt.badgeClass
                              : "bg-zinc-50 text-zinc-700 border-zinc-200 hover:bg-zinc-100"
                          }`}
                        >
                          {opt.label}
                        </button>
                      );
                    })}
                  </div>
                </div>

                {/* Location Note */}
                <div className="space-y-1">
                  <label
                    htmlFor="sos-location-note"
                    className="block text-[11px] font-semibold text-zinc-700"
                  >
                    Location Note
                  </label>
                  <input
                    id="sos-location-note"
                    type="text"
                    value={locationNote}
                    onChange={(e) => setLocationNote(e.target.value)}
                    placeholder="e.g. Main Lobby, Dorm B, Front Desk"
                    maxLength={500}
                    className="w-full px-3 py-1.5 text-xs bg-zinc-50 border border-zinc-200 rounded-xl focus:outline-none focus:ring-2 focus:ring-red-500"
                  />
                </div>

                {/* Optional Brief Details */}
                <div className="space-y-1">
                  <label
                    htmlFor="sos-description"
                    className="block text-[11px] font-semibold text-zinc-700"
                  >
                    Brief Details (Optional)
                  </label>
                  <input
                    id="sos-description"
                    type="text"
                    value={description}
                    onChange={(e) => setDescription(e.target.value)}
                    placeholder="Short non-PHI situational note"
                    maxLength={500}
                    className="w-full px-3 py-1.5 text-xs bg-zinc-50 border border-zinc-200 rounded-xl focus:outline-none focus:ring-2 focus:ring-red-500"
                  />
                </div>

                {/* Swipe Slider */}
                <div className="relative w-full h-12 bg-zinc-900 rounded-xl overflow-hidden flex items-center shadow-inner border border-zinc-800">
                  <div className="absolute inset-0 flex items-center justify-center pl-10 text-zinc-300 font-bold text-[10px] tracking-[0.14em] uppercase select-none">
                    {isTriggered
                      ? "SOS SUBMITTED"
                      : showConfirm
                        ? "CONFIRM ABOVE"
                        : "Swipe to Trigger SOS"}
                  </div>

                  <motion.div
                    drag="x"
                    dragControls={controls}
                    dragConstraints={{ left: 0, right: 240 }}
                    dragElastic={0.1}
                    onDragEnd={handleDragEnd}
                    animate={{ x: isTriggered ? 240 : 0 }}
                    className={`absolute left-1 top-1 bottom-1 w-10 rounded-lg flex items-center justify-center cursor-grab active:cursor-grabbing shadow-sm z-10 ${
                      isTriggered ? "bg-emerald-600" : showConfirm ? "bg-zinc-600" : "bg-red-600"
                    }`}
                  >
                    {isTriggered ? (
                      <ShieldAlert className="w-5 h-5 text-white" />
                    ) : (
                      <ChevronRight className="w-5 h-5 text-white" />
                    )}
                  </motion.div>

                  <motion.div
                    className="absolute left-0 top-0 bottom-0 bg-red-500/20 z-0"
                    style={{ width: isTriggered ? "100%" : "0%" }}
                    animate={{ width: isTriggered ? "100%" : "0%" }}
                    transition={{ duration: 0.2 }}
                  />
                </div>

                {/* Accessible Click/Keyboard Trigger */}
                <button
                  type="button"
                  onClick={handleOpenConfirm}
                  disabled={showConfirm || isSubmitting}
                  className="w-full py-2 px-3 rounded-xl bg-red-50 text-red-700 border border-red-200 text-xs font-semibold hover:bg-red-100 transition-colors disabled:opacity-50"
                >
                  Trigger SOS Alert
                </button>
              </div>
            )}
          </motion.div>
        )}
      </AnimatePresence>

      <motion.button
        whileHover={{ scale: 1.05 }}
        whileTap={{ scale: 0.95 }}
        type="button"
        title="Staff SOS Emergency Alert"
        aria-label="Open Staff SOS Alert Panel"
        aria-expanded={isOpen}
        onClick={() => {
          const next = !isOpen;
          setIsOpen(next);
          if (!next) {
            resetPanelState();
          }
        }}
        className={`relative w-14 h-14 rounded-2xl flex items-center justify-center shadow-lg transition-colors ${
          isOpen ? "bg-zinc-800 text-zinc-300" : "bg-red-600 text-white hover:bg-red-700"
        }`}
      >
        {isOpen ? <X size={24} /> : <ShieldAlert size={24} />}
        {!isOpen && (
          <span className="absolute -top-1.5 -right-1.5 px-1.5 py-0.5 bg-zinc-900 text-red-300 text-[9px] font-bold uppercase tracking-wider rounded-full border border-red-400/60">
            SOS
          </span>
        )}
      </motion.button>
    </div>
  );
}
