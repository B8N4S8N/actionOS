import { useEffect, useId, useRef, useState } from "react";
import { HelpCircle, Lightbulb, X } from "lucide-react";

export interface HelpBalloonProps {
  title: string;
  content: string;
  tip?: string;
  guidedMode?: boolean;
  align?: "left" | "right";
  className?: string;
}

/**
 * Contextual Help Balloon (`DEC-15`).
 *
 * When `guidedMode` is enabled, displays an inline plain-language callout directly
 * beneath or beside the control so new administrators can follow along without
 * clicking every icon. When `guidedMode` is off, renders an accessible `?` trigger
 * button that opens a dismissible popover balloon on demand.
 */
export default function HelpBalloon({
  title,
  content,
  tip,
  guidedMode = false,
  align = "left",
  className = "",
}: HelpBalloonProps) {
  const [isOpen, setIsOpen] = useState(false);
  const popoverId = useId();
  const containerRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!isOpen) return;

    const handleClickOutside = (event: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(event.target as Node)) {
        setIsOpen(false);
      }
    };

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setIsOpen(false);
      }
    };

    document.addEventListener("mousedown", handleClickOutside);
    document.addEventListener("keydown", handleKeyDown);
    return () => {
      document.removeEventListener("mousedown", handleClickOutside);
      document.removeEventListener("keydown", handleKeyDown);
    };
  }, [isOpen]);

  return (
    <div ref={containerRef} className={`relative inline-flex flex-col ${className}`}>
      <button
        type="button"
        aria-label={`Help: ${title}`}
        aria-expanded={guidedMode || isOpen}
        aria-controls={popoverId}
        onClick={() => setIsOpen((prev) => !prev)}
        className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-xs font-semibold transition-colors focus:outline-none focus:ring-2 focus:ring-blue-500/40 ${
          guidedMode || isOpen
            ? "bg-blue-100 text-blue-700"
            : "bg-zinc-100 text-zinc-500 hover:bg-blue-50 hover:text-blue-600"
        }`}
      >
        <HelpCircle className="w-3.5 h-3.5" aria-hidden="true" />
        <span>Help</span>
      </button>

      {guidedMode && (
        <div
          id={popoverId}
          role="note"
          aria-label={title}
          className="mt-2 rounded-2xl border border-blue-200 bg-linear-to-br from-blue-50/90 via-white to-purple-50/80 p-3.5 text-left shadow-sm"
        >
          <div className="flex items-start gap-2.5">
            <div className="mt-0.5 flex h-6 w-6 shrink-0 items-center justify-center rounded-lg bg-blue-100 text-blue-600">
              <Lightbulb className="w-3.5 h-3.5" aria-hidden="true" />
            </div>
            <div className="min-w-0">
              <p className="text-xs font-bold text-zinc-900">{title}</p>
              <p className="mt-1 text-xs leading-relaxed text-zinc-600">{content}</p>
              {tip && (
                <p className="mt-1.5 text-[11px] font-medium text-blue-700">Tip: {tip}</p>
              )}
            </div>
          </div>
        </div>
      )}

      {!guidedMode && isOpen && (
        <div
          id={popoverId}
          role="dialog"
          aria-label={title}
          className={`absolute top-full z-40 mt-2 w-72 sm:w-80 rounded-2xl border border-blue-200 bg-white p-4 text-left shadow-xl ${
            align === "right" ? "right-0" : "left-0"
          }`}
        >
          <div className="flex items-start justify-between gap-2 mb-1.5">
            <div className="flex items-center gap-2">
              <div className="flex h-6 w-6 shrink-0 items-center justify-center rounded-lg bg-blue-50 text-blue-600">
                <Lightbulb className="w-3.5 h-3.5" aria-hidden="true" />
              </div>
              <p className="text-xs font-bold text-zinc-900">{title}</p>
            </div>
            <button
              type="button"
              aria-label="Close help tip"
              onClick={() => setIsOpen(false)}
              className="rounded-lg p-1 text-zinc-400 hover:bg-zinc-100 hover:text-zinc-600"
            >
              <X className="w-3.5 h-3.5" aria-hidden="true" />
            </button>
          </div>
          <p className="text-xs leading-relaxed text-zinc-600">{content}</p>
          {tip && (
            <p className="mt-2 rounded-xl bg-blue-50/70 px-2.5 py-1.5 text-[11px] font-medium text-blue-700">
              Tip: {tip}
            </p>
          )}
        </div>
      )}
    </div>
  );
}
