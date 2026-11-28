import { useState } from "react";
import { motion, AnimatePresence } from "motion/react";
import { Mic, Camera, Type, Send, X, Loader2 } from "lucide-react";
import { useAuthSafe } from "../contexts/AuthContext";
import { apiFetch } from "../lib/api";

export default function ActionButton() {
  const { siteId } = useAuthSafe();
  const [isOpen, setIsOpen] = useState(false);
  const [mode, setMode] = useState<"text" | null>(null);
  const [input, setInput] = useState("");
  const [isProcessing, setIsProcessing] = useState(false);
  const [result, setResult] = useState<any>(null);

  const handleSubmit = async () => {
    if (!input.trim()) return;
    
    setIsProcessing(true);
    try {
      const res = await apiFetch("/api/action", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          site_id: siteId,
          text: input,
          imageBase64: null
        })
      });
      if (!res.ok) {
        throw new Error(`Request failed (${res.status})`);
      }
      const data = await res.json();
      setResult(data.aiResult);
      setInput("");
      setMode(null);
    } catch (error) {
      console.error(error);
      setResult({ 
        summary: "Error processing action. Please try again.", 
        tasks: [] 
      });
    } finally {
      setIsProcessing(false);
    }
  };

  return (
    <>
      <div className="fixed bottom-8 right-8 z-50 flex flex-col items-end gap-4">
        <AnimatePresence>
          {isOpen && (
            <motion.div
              initial={{ opacity: 0, y: 20, scale: 0.9 }}
              animate={{ opacity: 1, y: 0, scale: 1 }}
              exit={{ opacity: 0, y: 20, scale: 0.9 }}
              className="bg-white rounded-2xl shadow-xl border border-zinc-200 p-4 w-80 mb-4"
            >
              <div className="flex justify-between items-center mb-4">
                <h3 className="font-semibold text-zinc-900">Action Log</h3>
                <button onClick={() => setIsOpen(false)} className="text-zinc-400 hover:text-zinc-600">
                  <X className="w-5 h-5" />
                </button>
              </div>

              {mode === null ? (
                <div className="space-y-3">
                  <div className="grid grid-cols-3 gap-3">
                    <button
                      type="button"
                      onClick={() => setMode("text")}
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
                    Text logging is active. Voice dictation and photo upload are coming soon (prototype).
                  </p>
                </div>
              ) : (
                <div className="space-y-4">
                  {mode === "text" && (
                    <textarea
                      autoFocus
                      value={input}
                      onChange={(e) => setInput(e.target.value)}
                      placeholder="Type your shift notes, incidents, or inventory updates..."
                      className="w-full h-32 p-3 rounded-xl border border-zinc-200 bg-zinc-50 resize-none focus:outline-none focus:ring-2 focus:ring-emerald-500/20 focus:border-emerald-500 text-sm"
                    />
                  )}

                  <div className="flex justify-between items-center">
                    <button onClick={() => setMode(null)} className="text-sm font-medium text-zinc-500 hover:text-zinc-700">Back</button>
                    <button 
                      onClick={handleSubmit}
                      disabled={isProcessing || !input.trim()}
                      className="flex items-center gap-2 bg-emerald-500 text-white px-4 py-2 rounded-xl text-sm font-medium hover:bg-emerald-400 disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
                    >
                      {isProcessing ? <Loader2 className="w-4 h-4 animate-spin" /> : <Send className="w-4 h-4" />}
                      Process
                    </button>
                  </div>
                </div>
              )}

              {result && (
                <motion.div 
                  initial={{ opacity: 0, height: 0 }}
                  animate={{ opacity: 1, height: "auto" }}
                  className="mt-4 p-3 bg-emerald-50 border border-emerald-100 rounded-xl text-sm text-emerald-900"
                >
                  <p className="font-semibold mb-1">AI Summary:</p>
                  <p className="text-emerald-800">{result.summary}</p>
                  {result.tasks?.length > 0 && (
                    <div className="mt-2">
                      <p className="font-semibold text-xs uppercase tracking-wider text-emerald-700">Tasks Created:</p>
                      <ul className="list-disc pl-4 mt-1 space-y-1">
                        {result.tasks.map((t: any, i: number) => (
                          <li key={i} className="text-xs">{t.description} ({t.assigned_to_role})</li>
                        ))}
                      </ul>
                    </div>
                  )}
                </motion.div>
              )}
            </motion.div>
          )}
        </AnimatePresence>

        <motion.button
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
