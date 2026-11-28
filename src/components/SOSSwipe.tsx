import { useState } from "react";
import { motion, useDragControls, AnimatePresence } from "motion/react";
import { ShieldAlert, ChevronRight, X, AlertTriangle, Loader2 } from "lucide-react";
import { useAuthSafe } from "../contexts/AuthContext";
import { apiFetch } from "../lib/api";

export default function SOSSwipe() {
  const { siteId } = useAuthSafe();
  const [isOpen, setIsOpen] = useState(false);
  const [isTriggered, setIsTriggered] = useState(false);
  const [showConfirm, setShowConfirm] = useState(false);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [success, setSuccess] = useState(false);
  const controls = useDragControls();

  const handleDragEnd = (event: any, info: any) => {
    if (info.offset.x > 150) {
      // Show confirmation before triggering
      setShowConfirm(true);
    }
  };

  const handleConfirmSOS = async () => {
    setIsSubmitting(true);
    setError(null);
    
    try {
      const response = await apiFetch("/api/sos", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          site_id: siteId,
          severity_level: "HIGH",
          location_description: "Triggered via SOS button"
        })
      });

      if (!response.ok) {
        throw new Error(`Failed to trigger SOS: ${response.status}`);
      }

      setIsTriggered(true);
      setSuccess(true);
      setShowConfirm(false);
      
      // Auto-reset after 5 seconds
      setTimeout(() => {
        setIsTriggered(false);
        setSuccess(false);
        setIsOpen(false);
      }, 5000);
    } catch (err) {
      console.error("SOS trigger failed:", err);
      setError(err instanceof Error ? err.message : "Failed to trigger SOS");
      setShowConfirm(false);
      // Reset the slider position
      setIsTriggered(false);
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleCancel = () => {
    setShowConfirm(false);
    setError(null);
    // Reset the slider position
    setIsTriggered(false);
  };

  return (
    <div className="fixed bottom-24 right-6 z-[60] flex flex-col items-end gap-3">
      <AnimatePresence>
        {isOpen && (
          <motion.div
            initial={{ opacity: 0, scale: 0.9, y: 20 }}
            animate={{ opacity: 1, scale: 1, y: 0 }}
            exit={{ opacity: 0, scale: 0.9, y: 20 }}
            className="mb-2 flex flex-col items-end gap-2"
          >
            {/* Confirmation Dialog */}
            <AnimatePresence>
              {showConfirm && (
                <motion.div
                  initial={{ opacity: 0, y: 10 }}
                  animate={{ opacity: 1, y: 0 }}
                  exit={{ opacity: 0, y: 10 }}
                  className="w-80 bg-white rounded-2xl shadow-2xl border border-amber-300 p-4 z-50"
                >
                  <div className="flex items-center justify-between gap-2 mb-3">
                    <div className="flex items-center gap-2 text-amber-700">
                      <ShieldAlert className="w-5 h-5 shrink-0" />
                      <h3 className="font-bold text-sm">Log Prototype Incident Record</h3>
                    </div>
                    <span className="px-2 py-0.5 rounded-full bg-amber-100 text-amber-800 text-[10px] font-bold uppercase tracking-wider">
                      Prototype
                    </span>
                  </div>
                  <div className="bg-amber-50 border border-amber-200 rounded-xl p-3 mb-3 text-xs text-amber-900 leading-relaxed font-medium">
                    Prototype: Logs an incident record only. Does NOT alert staff or emergency services — call 911 in an emergency.
                  </div>
                  {error && (
                    <div className="bg-red-50 text-red-700 text-sm p-2 rounded-lg mb-3">
                      {error}
                    </div>
                  )}
                  <div className="flex gap-2">
                    <button
                      onClick={handleCancel}
                      disabled={isSubmitting}
                      className="flex-1 px-4 py-2 bg-zinc-100 text-zinc-700 rounded-xl font-medium text-sm hover:bg-zinc-200 transition-colors disabled:opacity-50"
                    >
                      Cancel
                    </button>
                    <button
                      onClick={handleConfirmSOS}
                      disabled={isSubmitting}
                      className="flex-1 px-4 py-2 bg-amber-600 text-white rounded-xl font-medium text-sm hover:bg-amber-700 transition-colors disabled:opacity-50 flex items-center justify-center gap-2"
                    >
                      {isSubmitting ? (
                        <>
                          <Loader2 className="w-4 h-4 animate-spin" />
                          Logging...
                        </>
                      ) : (
                        "Log Record Only"
                      )}
                    </button>
                  </div>
                </motion.div>
              )}
            </AnimatePresence>

            {/* Prototype Record Logged Message */}
            <AnimatePresence>
              {success && (
                <motion.div
                  initial={{ opacity: 0, y: 10 }}
                  animate={{ opacity: 1, y: 0 }}
                  exit={{ opacity: 0, y: 10 }}
                  className="w-80 bg-amber-50 rounded-2xl shadow-xl border border-amber-300 p-4 z-50"
                >
                  <div className="flex items-center gap-2 text-amber-900">
                    <ShieldAlert className="w-5 h-5 shrink-0" />
                    <span className="font-semibold text-sm">Prototype Incident Record Logged</span>
                  </div>
                  <p className="text-xs text-amber-800 mt-1.5 leading-relaxed">
                    Record saved only. No staff, management, or emergency services were alerted — call 911 in an emergency.
                  </p>
                </motion.div>
              )}
            </AnimatePresence>

            {/* Prominent Non-Emergency Prototype Warning */}
            <div
              role="alert"
              className="w-80 bg-amber-50 border border-amber-300 rounded-2xl px-3.5 py-2.5 shadow-lg text-xs text-amber-950 leading-relaxed"
            >
              <div className="flex items-center gap-1.5 font-bold text-amber-800 uppercase tracking-wider text-[10px] mb-1">
                <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
                Non-Emergency Prototype
              </div>
              Prototype: Logs an incident record only. Does NOT alert staff or emergency services — call 911 in an emergency.
            </div>

            <div className="relative w-80 h-14 bg-zinc-900 rounded-2xl overflow-hidden flex items-center shadow-2xl border border-zinc-800">
              {/* Background Text */}
              <div className="absolute inset-0 flex items-center justify-center pl-10 text-zinc-400 font-bold text-[10px] tracking-[0.16em] uppercase select-none">
                {isTriggered ? "INCIDENT LOGGED (PROTOTYPE)" : showConfirm ? "CONFIRM ABOVE" : "Swipe to Log Prototype Incident"}
              </div>

              {/* Draggable Button */}
              <motion.div
                drag="x"
                dragControls={controls}
                dragConstraints={{ left: 0, right: 256 }}
                dragElastic={0.1}
                onDragEnd={handleDragEnd}
                animate={{ x: isTriggered ? 256 : showConfirm ? 0 : 0 }}
                className={`absolute left-1 top-1 bottom-1 w-12 rounded-xl flex items-center justify-center cursor-grab active:cursor-grabbing shadow-sm z-10 ${
                  isTriggered ? 'bg-amber-500' : showConfirm ? 'bg-zinc-600' : 'bg-amber-600'
                }`}
              >
                {isTriggered ? (
                  <ShieldAlert className="w-5 h-5 text-white" />
                ) : showConfirm ? (
                  <ChevronRight className="w-6 h-6 text-zinc-400" />
                ) : (
                  <ChevronRight className="w-6 h-6 text-white" />
                )}
              </motion.div>
              
              {/* Progress Fill */}
              <motion.div 
                className="absolute left-0 top-0 bottom-0 bg-amber-500/20 z-0"
                style={{ width: isTriggered ? '100%' : '0%' }}
                animate={{ width: isTriggered ? '100%' : '0%' }}
                transition={{ duration: 0.2 }}
              />
            </div>
          </motion.div>
        )}
      </AnimatePresence>

      <motion.button
        whileHover={{ scale: 1.05 }}
        whileTap={{ scale: 0.95 }}
        title="Prototype incident logger — does not alert staff or emergency services"
        aria-label="Prototype incident logger — does not alert staff or emergency services"
        onClick={() => {
          setIsOpen(!isOpen);
          if (isOpen) {
            // Reset state when closing
            setShowConfirm(false);
            setError(null);
            setIsTriggered(false);
            setSuccess(false);
          }
        }}
        className={`relative w-14 h-14 rounded-2xl flex items-center justify-center shadow-lg transition-colors ${
          isOpen ? 'bg-zinc-800 text-zinc-400' : 'bg-amber-600 text-white'
        }`}
      >
        {isOpen ? <X size={24} /> : <AlertTriangle size={24} />}
        {!isOpen && (
          <span className="absolute -top-1.5 -right-1.5 px-1.5 py-0.5 bg-zinc-900 text-amber-300 text-[9px] font-bold uppercase tracking-wider rounded-full border border-amber-400/50">
            Demo
          </span>
        )}
      </motion.button>
    </div>
  );
}
