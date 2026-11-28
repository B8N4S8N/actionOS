import { useEffect, useState, type DragEvent } from "react";
import {
  AlertTriangle,
  ArrowDown,
  ArrowUp,
  CheckCircle2,
  Columns2,
  Eye,
  EyeOff,
  GripVertical,
  Loader2,
  Maximize2,
  RotateCcw,
  Save,
  X,
} from "lucide-react";
import type {
  DashboardLayoutItem,
  DashboardModuleDefinition,
  DashboardModuleKey,
  DashboardModuleWidth,
  DashboardTemplateSummary,
} from "../../shared/modules";
import { apiFetch } from "../lib/api";
import { getRegisteredModule } from "../modules/registry";

export interface DashboardCustomizerProps {
  isOpen: boolean;
  onClose: () => void;
  authorizedModules: DashboardModuleDefinition[];
  layout: DashboardLayoutItem[];
  customized: boolean;
  activeTemplate: DashboardTemplateSummary;
  onLayoutSaved: (nextLayout: DashboardLayoutItem[], customized: boolean) => void;
}

export default function DashboardCustomizer({
  isOpen,
  onClose,
  authorizedModules,
  layout,
  customized,
  activeTemplate,
  onLayoutSaved,
}: DashboardCustomizerProps) {
  const [draft, setDraft] = useState<DashboardLayoutItem[]>(layout);
  const [draggedKey, setDraggedKey] = useState<DashboardModuleKey | null>(null);
  const [dragOverKey, setDragOverKey] = useState<DashboardModuleKey | null>(null);
  const [isSaving, setIsSaving] = useState(false);
  const [isResetting, setIsResetting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  useEffect(() => {
    if (isOpen) {
      setDraft(layout.map((item, idx) => ({ ...item, order: idx })));
      setError(null);
      setNotice(null);
    }
  }, [isOpen, layout]);

  if (!isOpen) {
    return null;
  }

  const moduleByKey = new Map(authorizedModules.map((m) => [m.key, m]));

  const reorderList = (fromIndex: number, toIndex: number) => {
    if (
      fromIndex < 0 ||
      toIndex < 0 ||
      fromIndex >= draft.length ||
      toIndex >= draft.length ||
      fromIndex === toIndex
    ) {
      return;
    }
    const next = [...draft];
    const [moved] = next.splice(fromIndex, 1);
    next.splice(toIndex, 0, moved);
    setDraft(next.map((item, idx) => ({ ...item, order: idx })));
    setNotice(null);
  };

  const toggleVisibility = (moduleKey: DashboardModuleKey) => {
    setDraft((prev) =>
      prev.map((item) =>
        item.moduleKey === moduleKey ? { ...item, visible: !item.visible } : item
      )
    );
    setNotice(null);
  };

  const setWidth = (moduleKey: DashboardModuleKey, width: DashboardModuleWidth) => {
    setDraft((prev) =>
      prev.map((item) =>
        item.moduleKey === moduleKey ? { ...item, width } : item
      )
    );
    setNotice(null);
  };

  const handleDragStart = (
    event: DragEvent<HTMLLIElement>,
    moduleKey: DashboardModuleKey
  ) => {
    setDraggedKey(moduleKey);
    event.dataTransfer.effectAllowed = "move";
    event.dataTransfer.setData("text/plain", moduleKey);
  };

  const handleDragOver = (
    event: DragEvent<HTMLLIElement>,
    moduleKey: DashboardModuleKey
  ) => {
    event.preventDefault();
    event.dataTransfer.dropEffect = "move";
    if (dragOverKey !== moduleKey) {
      setDragOverKey(moduleKey);
    }
  };

  const handleDrop = (
    event: DragEvent<HTMLLIElement>,
    targetKey: DashboardModuleKey
  ) => {
    event.preventDefault();
    const sourceKey =
      draggedKey ?? (event.dataTransfer.getData("text/plain") as DashboardModuleKey);
    const fromIndex = draft.findIndex((item) => item.moduleKey === sourceKey);
    const toIndex = draft.findIndex((item) => item.moduleKey === targetKey);
    reorderList(fromIndex, toIndex);
    setDraggedKey(null);
    setDragOverKey(null);
  };

  const handleDragEnd = () => {
    setDraggedKey(null);
    setDragOverKey(null);
  };

  const handleSave = async () => {
    setIsSaving(true);
    setError(null);
    setNotice(null);
    try {
      const payload = {
        layout: draft.map((item, idx) => ({
          moduleKey: item.moduleKey,
          visible: item.visible,
          width: item.width,
          order: idx,
        })),
      };

      const res = await apiFetch("/api/dashboard/layout", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });

      const body = (await res.json().catch(() => ({}))) as {
        layout?: DashboardLayoutItem[];
        error?: string;
      };

      if (!res.ok) {
        setError(body.error || `Failed to save layout (HTTP ${res.status})`);
        return;
      }

      const savedLayout = Array.isArray(body.layout) ? body.layout : payload.layout;
      onLayoutSaved(savedLayout, true);
      setNotice("Workspace layout saved.");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Network error while saving layout.");
    } finally {
      setIsSaving(false);
    }
  };

  const handleReset = async () => {
    setIsResetting(true);
    setError(null);
    setNotice(null);
    try {
      const res = await apiFetch("/api/dashboard/layout", {
        method: "DELETE",
      });

      const body = (await res.json().catch(() => ({}))) as {
        layout?: DashboardLayoutItem[];
        error?: string;
      };

      if (!res.ok) {
        setError(body.error || `Failed to reset layout (HTTP ${res.status})`);
        return;
      }

      if (Array.isArray(body.layout)) {
        setDraft(body.layout);
        onLayoutSaved(body.layout, false);
        setNotice(`Reset to "${activeTemplate.name}" template defaults.`);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "Network error while resetting layout.");
    } finally {
      setIsResetting(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex justify-end bg-zinc-950/70 backdrop-blur-xs"
      role="dialog"
      aria-modal="true"
      aria-label="Customize Workspace Layout"
    >
      <div className="w-full max-w-lg bg-zinc-950 text-zinc-100 border-l border-zinc-800 shadow-2xl flex flex-col h-full">
        <div className="px-6 py-5 border-b border-zinc-800 flex items-center justify-between gap-4">
          <div>
            <h2 className="text-lg font-bold text-white">Customize Workspace</h2>
            <p className="text-xs text-zinc-400 mt-0.5">
              Reorder modules, toggle visibility, or adjust card widths. Base template:{" "}
              <span className="text-blue-400 font-medium">{activeTemplate.name}</span>
              {customized ? " (Customized)" : ""}
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close Customizer"
            className="p-2 rounded-xl bg-zinc-900 border border-zinc-800 text-zinc-400 hover:text-white hover:bg-zinc-800 transition-colors"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="flex-1 overflow-y-auto px-6 py-5 space-y-4">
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

          <p className="text-xs text-zinc-400">
            Drag items by the handle or use the arrow buttons to change module order. Only
            server-authorized modules for your role and organization are available.
          </p>

          <ul className="space-y-2.5" aria-label="Authorized workspace modules">
            {draft.map((item, index) => {
              const def = moduleByKey.get(item.moduleKey);
              if (!def) return null;
              const reg = getRegisteredModule(item.moduleKey);
              const Icon = reg.icon;
              const isDropTarget = dragOverKey === item.moduleKey && draggedKey !== item.moduleKey;

              return (
                <li
                  key={item.moduleKey}
                  draggable
                  onDragStart={(e) => handleDragStart(e, item.moduleKey)}
                  onDragOver={(e) => handleDragOver(e, item.moduleKey)}
                  onDrop={(e) => handleDrop(e, item.moduleKey)}
                  onDragEnd={handleDragEnd}
                  className={`rounded-2xl border p-3.5 transition-all ${
                    isDropTarget
                      ? "border-blue-500 bg-blue-950/30"
                      : item.visible
                        ? "border-zinc-800 bg-zinc-900/90"
                        : "border-zinc-800/60 bg-zinc-900/40 opacity-75"
                  }`}
                >
                  <div className="flex items-start justify-between gap-3">
                    <div className="flex items-center gap-3 min-w-0">
                      <span
                        className="cursor-grab text-zinc-500 hover:text-zinc-300"
                        title="Drag to reorder"
                        aria-hidden="true"
                      >
                        <GripVertical className="w-4 h-4" />
                      </span>
                      <div
                        className={`w-9 h-9 rounded-xl flex items-center justify-center shrink-0 ${reg.accentClasses.iconBg} ${reg.accentClasses.iconText}`}
                      >
                        <Icon className="w-4 h-4" />
                      </div>
                      <div className="min-w-0">
                        <p className="text-sm font-semibold text-white truncate">
                          {def.title}
                        </p>
                        <p className="text-[11px] text-zinc-400 capitalize">
                          {def.category} · Position {index + 1}
                        </p>
                      </div>
                    </div>

                    <div className="flex items-center gap-1 shrink-0">
                      <button
                        type="button"
                        onClick={() => reorderList(index, index - 1)}
                        disabled={index === 0}
                        aria-label={`Move ${def.title} up`}
                        className="p-1.5 rounded-lg border border-zinc-800 bg-zinc-950 text-zinc-300 hover:text-white hover:border-zinc-700 disabled:opacity-30"
                      >
                        <ArrowUp className="w-3.5 h-3.5" />
                      </button>
                      <button
                        type="button"
                        onClick={() => reorderList(index, index + 1)}
                        disabled={index === draft.length - 1}
                        aria-label={`Move ${def.title} down`}
                        className="p-1.5 rounded-lg border border-zinc-800 bg-zinc-950 text-zinc-300 hover:text-white hover:border-zinc-700 disabled:opacity-30"
                      >
                        <ArrowDown className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  </div>

                  <div className="mt-3 pt-3 border-t border-zinc-800/80 flex flex-wrap items-center justify-between gap-2">
                    <button
                      type="button"
                      onClick={() => toggleVisibility(item.moduleKey)}
                      aria-pressed={item.visible}
                      aria-label={`${item.visible ? "Hide" : "Show"} ${def.title}`}
                      className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold border transition-colors ${
                        item.visible
                          ? "bg-emerald-500/15 border-emerald-500/30 text-emerald-300 hover:bg-emerald-500/25"
                          : "bg-zinc-950 border-zinc-800 text-zinc-400 hover:text-zinc-200"
                      }`}
                    >
                      {item.visible ? (
                        <>
                          <Eye className="w-3.5 h-3.5" /> Visible
                        </>
                      ) : (
                        <>
                          <EyeOff className="w-3.5 h-3.5" /> Hidden
                        </>
                      )}
                    </button>

                    <div
                      className="inline-flex rounded-lg border border-zinc-800 bg-zinc-950 p-0.5"
                      role="group"
                      aria-label={`Width for ${def.title}`}
                    >
                      <button
                        type="button"
                        onClick={() => setWidth(item.moduleKey, "half")}
                        aria-pressed={item.width === "half"}
                        aria-label={`Set ${def.title} width to half`}
                        className={`inline-flex items-center gap-1 px-2.5 py-1 rounded-md text-xs font-semibold transition-colors ${
                          item.width === "half"
                            ? "bg-blue-600 text-white"
                            : "text-zinc-400 hover:text-white"
                        }`}
                      >
                        <Columns2 className="w-3 h-3" />
                        Half
                      </button>
                      <button
                        type="button"
                        onClick={() => setWidth(item.moduleKey, "full")}
                        aria-pressed={item.width === "full"}
                        aria-label={`Set ${def.title} width to full`}
                        className={`inline-flex items-center gap-1 px-2.5 py-1 rounded-md text-xs font-semibold transition-colors ${
                          item.width === "full"
                            ? "bg-blue-600 text-white"
                            : "text-zinc-400 hover:text-white"
                        }`}
                      >
                        <Maximize2 className="w-3 h-3" />
                        Full
                      </button>
                    </div>
                  </div>
                </li>
              );
            })}
          </ul>
        </div>

        <div className="px-6 py-4 border-t border-zinc-800 bg-zinc-900/80 flex items-center justify-between gap-3">
          <button
            type="button"
            onClick={() => void handleReset()}
            disabled={isResetting || isSaving}
            className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl border border-zinc-700 bg-zinc-900 text-zinc-200 hover:bg-zinc-800 text-xs font-semibold transition-colors disabled:opacity-50"
          >
            {isResetting ? (
              <Loader2 className="w-3.5 h-3.5 animate-spin" />
            ) : (
              <RotateCcw className="w-3.5 h-3.5" />
            )}
            Reset to Default
          </button>

          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={onClose}
              className="px-3.5 py-2 rounded-xl border border-zinc-800 text-zinc-400 hover:text-white text-xs font-semibold transition-colors"
            >
              Cancel
            </button>
            <button
              type="button"
              onClick={() => void handleSave()}
              disabled={isSaving || isResetting}
              className="inline-flex items-center gap-1.5 px-4 py-2 rounded-xl bg-blue-600 hover:bg-blue-500 text-white text-xs font-bold shadow-lg shadow-blue-600/20 transition-colors disabled:opacity-50"
            >
              {isSaving ? (
                <Loader2 className="w-3.5 h-3.5 animate-spin" />
              ) : (
                <Save className="w-3.5 h-3.5" />
              )}
              Save Layout
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
