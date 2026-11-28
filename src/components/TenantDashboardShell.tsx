import {
  Component,
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useState,
  type ErrorInfo,
  type ReactNode,
} from "react";
import { useParams, useSearchParams } from "react-router-dom";
import {
  AlertTriangle,
  ArrowLeft,
  LayoutGrid,
  Loader2,
  Maximize2,
  Menu,
  RefreshCw,
  Shield,
  ShieldAlert,
  SlidersHorizontal,
  Sparkles,
  X,
} from "lucide-react";
import {
  isDashboardModuleKey,
  type DashboardConfigResponse,
  type DashboardLayoutItem,
  type DashboardModuleKey,
} from "../../shared/modules";
import { useAuthSafe } from "../contexts/AuthContext";
import { apiFetch } from "../lib/api";
import { getRegisteredModule } from "../modules/registry";
import ActionButton from "./ActionButton";
import DashboardAdminControls from "./DashboardAdminControls";
import DashboardCustomizer from "./DashboardCustomizer";
import SOSSwipe from "./SOSSwipe";
import UserNav from "./UserNav";

interface ModuleErrorBoundaryProps {
  moduleTitle: string;
  children: ReactNode;
}

interface ModuleErrorBoundaryState {
  hasError: boolean;
  errorMessage: string | null;
}

class ModuleErrorBoundary extends Component<
  ModuleErrorBoundaryProps,
  ModuleErrorBoundaryState
> {
  declare props: ModuleErrorBoundaryProps;
  declare setState: (state: ModuleErrorBoundaryState) => void;
  state: ModuleErrorBoundaryState = { hasError: false, errorMessage: null };

  static getDerivedStateFromError(error: Error): ModuleErrorBoundaryState {
    return {
      hasError: true,
      errorMessage: error.message || "Unexpected rendering error.",
    };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error(`Module "${this.props.moduleTitle}" failed to render:`, error, info);
  }

  render() {
    if (this.state.hasError) {
      return (
        <div
          role="alert"
          className="p-6 rounded-2xl bg-red-50 border border-red-200 text-red-900 space-y-2"
        >
          <div className="flex items-center gap-2 font-bold text-sm">
            <AlertTriangle className="w-4 h-4 text-red-600" />
            {this.props.moduleTitle} encountered an error
          </div>
          <p className="text-xs text-red-700">{this.state.errorMessage}</p>
          <button
            type="button"
            onClick={() => this.setState({ hasError: false, errorMessage: null })}
            className="px-3 py-1.5 rounded-lg bg-red-600 text-white text-xs font-semibold hover:bg-red-700"
          >
            Retry Module
          </button>
        </div>
      );
    }
    return this.props.children;
  }
}

function ModuleSuspenseFallback({ title }: { title: string }) {
  return (
    <div className="flex items-center justify-center py-16 text-zinc-500 gap-2.5 text-sm">
      <Loader2 className="w-5 h-5 animate-spin text-blue-600" />
      <span>Loading {title}...</span>
    </div>
  );
}

export default function TenantDashboardShell() {
  const { organizationId, hasCapability, roles } = useAuthSafe();
  const [searchParams, setSearchParams] = useSearchParams();
  const params = useParams<{ moduleKey?: string }>();

  const [config, setConfig] = useState<DashboardConfigResponse | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [isCustomizerOpen, setIsCustomizerOpen] = useState(false);
  const [isAdminControlsOpen, setIsAdminControlsOpen] = useState(false);
  const [isMobileNavOpen, setIsMobileNavOpen] = useState(false);

  const loadConfig = useCallback(async () => {
    setIsLoading(true);
    setError(null);
    try {
      const res = await apiFetch("/api/dashboard/config");
      const body = (await res.json().catch(() => ({}))) as DashboardConfigResponse & {
        error?: string;
      };
      if (!res.ok) {
        setError(body.error || `Unable to load dashboard configuration (HTTP ${res.status}).`);
        return;
      }
      setConfig(body);
    } catch (err) {
      setError(
        err instanceof Error
          ? err.message
          : "Network error while loading dashboard configuration."
      );
    } finally {
      setIsLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadConfig();
  }, [loadConfig, organizationId]);

  const rawRequestedModule = searchParams.get("module") || params.moduleKey || null;

  const authorizedModuleMap = useMemo(() => {
    const map = new Map<DashboardModuleKey, DashboardConfigResponse["authorizedModules"][number]>();
    for (const mod of config?.authorizedModules ?? []) {
      map.set(mod.key, mod);
    }
    return map;
  }, [config]);

  const activeFocusedModuleKey: DashboardModuleKey | null =
    rawRequestedModule &&
    isDashboardModuleKey(rawRequestedModule) &&
    authorizedModuleMap.has(rawRequestedModule)
      ? rawRequestedModule
      : null;

  const isUnauthorizedModuleRequest = Boolean(
    config && rawRequestedModule && !activeFocusedModuleKey
  );

  const selectModule = useCallback(
    (moduleKey: DashboardModuleKey | null) => {
      const next = new URLSearchParams(searchParams);
      if (moduleKey) {
        next.set("module", moduleKey);
      } else {
        next.delete("module");
      }
      setSearchParams(next, { replace: false });
      setIsMobileNavOpen(false);
    },
    [searchParams, setSearchParams]
  );

  const handleLayoutSaved = useCallback(
    (nextLayout: DashboardLayoutItem[], customized: boolean) => {
      setConfig((prev) =>
        prev
          ? {
              ...prev,
              layout: nextLayout,
              customized,
            }
          : prev
      );
    },
    []
  );

  const orderedVisibleModules = useMemo(() => {
    if (!config) return [];
    return [...config.layout]
      .sort((a, b) => a.order - b.order)
      .filter((item) => item.visible && authorizedModuleMap.has(item.moduleKey));
  }, [config, authorizedModuleMap]);

  const orderedNavModules = useMemo(() => {
    if (!config) return [];
    const seen = new Set<DashboardModuleKey>();
    const ordered: DashboardModuleKey[] = [];
    for (const item of [...config.layout].sort((a, b) => a.order - b.order)) {
      if (authorizedModuleMap.has(item.moduleKey) && !seen.has(item.moduleKey)) {
        seen.add(item.moduleKey);
        ordered.push(item.moduleKey);
      }
    }
    for (const mod of config.authorizedModules) {
      if (!seen.has(mod.key)) {
        seen.add(mod.key);
        ordered.push(mod.key);
      }
    }
    return ordered;
  }, [config, authorizedModuleMap]);

  const canShowAdminControls = Boolean(
    config &&
      (config.canManageTemplates ||
        config.canManageGrants ||
        config.canManageEntitlements)
  );

  const canTriggerSOS = hasCapability("incidents:write");
  const canUseActionButton = hasCapability("operations:write");

  const renderSidebarNav = () => (
    <div className="flex flex-col h-full">
      <div className="px-5 py-5 border-b border-zinc-800/90 flex items-center justify-between gap-2">
        <div className="flex items-center gap-3 min-w-0">
          <div className="w-9 h-9 rounded-xl bg-linear-to-br from-blue-600 to-purple-600 flex items-center justify-center text-white font-black text-sm shadow-lg shadow-blue-600/25 shrink-0">
            AO
          </div>
          <div className="min-w-0">
            <p className="text-sm font-extrabold tracking-tight text-white truncate">
              Action-OS
            </p>
            <p className="text-[11px] text-zinc-400 truncate">
              {config?.organizationName || "Staff Command Shell"}
            </p>
          </div>
        </div>
        <button
          type="button"
          onClick={() => setIsMobileNavOpen(false)}
          aria-label="Close navigation menu"
          className="lg:hidden p-1.5 rounded-lg text-zinc-400 hover:text-white hover:bg-zinc-800"
        >
          <X className="w-4 h-4" />
        </button>
      </div>

      <nav
        aria-label="Dashboard modules"
        className="flex-1 overflow-y-auto px-3 py-4 space-y-1.5"
      >
        <button
          type="button"
          onClick={() => selectModule(null)}
          aria-current={!activeFocusedModuleKey && !isUnauthorizedModuleRequest ? "page" : undefined}
          className={`w-full flex items-center gap-3 px-3.5 py-2.5 rounded-xl text-sm font-semibold border transition-all ${
            !activeFocusedModuleKey && !isUnauthorizedModuleRequest
              ? "bg-blue-600/20 text-white border-blue-500/50 shadow-sm"
              : "border-transparent text-zinc-400 hover:text-white hover:bg-zinc-900"
          }`}
        >
          <LayoutGrid className="w-4 h-4 shrink-0 text-blue-400" />
          <span className="truncate">Workspace Grid</span>
        </button>

        {orderedNavModules.length > 0 && (
          <div className="pt-3 pb-1 px-3">
            <p className="text-[10px] font-bold uppercase tracking-widest text-zinc-500">
              Authorized Modules
            </p>
          </div>
        )}

        {orderedNavModules.map((moduleKey) => {
          const def = authorizedModuleMap.get(moduleKey);
          if (!def) return null;
          const reg = getRegisteredModule(moduleKey);
          const Icon = reg.icon;
          const isActive = activeFocusedModuleKey === moduleKey;

          return (
            <button
              key={moduleKey}
              type="button"
              onClick={() => selectModule(moduleKey)}
              aria-current={isActive ? "page" : undefined}
              className={`w-full flex items-center gap-3 px-3.5 py-2.5 rounded-xl text-sm font-medium border transition-all text-left ${
                isActive
                  ? reg.accentClasses.activeNav
                  : "border-transparent text-zinc-400 hover:text-white hover:bg-zinc-900"
              }`}
            >
              <Icon className={`w-4 h-4 shrink-0 ${reg.accentClasses.iconText}`} />
              <span className="truncate">{def.title}</span>
            </button>
          );
        })}
      </nav>

      <div className="px-4 py-4 border-t border-zinc-800/90 space-y-2 bg-zinc-950/80">
        {config && (
          <div className="rounded-xl bg-zinc-900 border border-zinc-800 px-3 py-2.5">
            <p className="text-[10px] font-bold uppercase tracking-wider text-zinc-500">
              Active Template
            </p>
            <p className="text-xs font-semibold text-zinc-200 truncate mt-0.5">
              {config.activeTemplate.name}
            </p>
            <p className="text-[11px] text-zinc-400 mt-0.5 capitalize">
              Role: {roles.join(", ") || "staff"}
            </p>
          </div>
        )}
      </div>
    </div>
  );

  return (
    <div className="min-h-screen bg-zinc-100 text-zinc-900 flex flex-col lg:flex-row">
      {/* Desktop Command Sidebar */}
      <aside className="hidden lg:flex lg:flex-col lg:w-68 xl:w-72 shrink-0 bg-zinc-950 text-zinc-100 border-r border-zinc-800 sticky top-0 h-screen">
        {renderSidebarNav()}
      </aside>

      {/* Mobile Navigation Drawer */}
      {isMobileNavOpen && (
        <div
          className="fixed inset-0 z-50 lg:hidden flex bg-zinc-950/75 backdrop-blur-xs"
          role="dialog"
          aria-modal="true"
          aria-label="Mobile Dashboard Navigation"
        >
          <div className="w-72 max-w-[85vw] bg-zinc-950 text-zinc-100 border-r border-zinc-800 h-full shadow-2xl">
            {renderSidebarNav()}
          </div>
          <button
            type="button"
            aria-label="Dismiss navigation overlay"
            className="flex-1"
            onClick={() => setIsMobileNavOpen(false)}
          />
        </div>
      )}

      {/* Main Shell Area */}
      <div className="flex-1 flex flex-col min-w-0">
        {/* Top Command Header */}
        <header className="sticky top-0 z-30 bg-zinc-950/95 backdrop-blur-md text-white border-b border-zinc-800 px-4 sm:px-6 lg:px-8 py-3.5">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-3 min-w-0">
              <button
                type="button"
                onClick={() => setIsMobileNavOpen(true)}
                aria-label="Open navigation menu"
                className="lg:hidden p-2 rounded-xl bg-zinc-900 border border-zinc-800 text-zinc-300 hover:text-white"
              >
                <Menu className="w-5 h-5" />
              </button>

              <div className="min-w-0">
                <div className="flex items-center gap-2">
                  <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-bold uppercase tracking-wider bg-blue-600/20 text-blue-300 border border-blue-500/30">
                    <Sparkles className="w-3 h-3" />
                    Unified Staff Workspace
                  </span>
                  {config?.customized && (
                    <span className="px-2 py-0.5 rounded-full text-[10px] font-semibold bg-purple-500/20 text-purple-300 border border-purple-500/30">
                      Customized
                    </span>
                  )}
                </div>
                <h1 className="text-base sm:text-lg font-extrabold tracking-tight text-white truncate mt-0.5">
                  {activeFocusedModuleKey
                    ? authorizedModuleMap.get(activeFocusedModuleKey)?.title
                    : config?.organizationName
                      ? `${config.organizationName} Command Center`
                      : "Operations Command Center"}
                </h1>
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-2.5">
              <button
                type="button"
                onClick={() => void loadConfig()}
                disabled={isLoading}
                aria-label="Refresh Workspace Config"
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-zinc-900 hover:bg-zinc-800 border border-zinc-800 text-xs font-semibold text-zinc-300 hover:text-white transition-colors disabled:opacity-50"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${isLoading ? "animate-spin" : ""}`} />
                <span className="hidden sm:inline">Sync</span>
              </button>

              {config && config.authorizedModules.length > 0 && (
                <button
                  type="button"
                  onClick={() => setIsCustomizerOpen(true)}
                  className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-xl bg-zinc-900 hover:bg-zinc-800 border border-zinc-700 text-xs font-semibold text-white transition-colors"
                >
                  <SlidersHorizontal className="w-3.5 h-3.5 text-blue-400" />
                  Customize
                </button>
              )}

              {canShowAdminControls && (
                <button
                  type="button"
                  onClick={() => setIsAdminControlsOpen(true)}
                  className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-xl bg-linear-to-r from-blue-600 to-purple-600 hover:from-blue-500 hover:to-purple-500 text-xs font-bold text-white shadow-md shadow-blue-600/20 transition-all"
                >
                  <Shield className="w-3.5 h-3.5" />
                  Compose &amp; Grants
                </button>
              )}

              <UserNav embedded />
            </div>
          </div>
        </header>

        {/* Workspace Canvas */}
        <main className="flex-1 p-4 sm:p-6 lg:p-8 max-w-[1600px] w-full mx-auto">
          {isLoading && !config ? (
            <div className="flex flex-col items-center justify-center py-24 text-zinc-500 gap-3">
              <Loader2 className="w-8 h-8 animate-spin text-blue-600" />
              <p className="text-sm font-semibold text-zinc-700">
                Loading your authorized workspace modules...
              </p>
            </div>
          ) : error && !config ? (
            <div
              role="alert"
              className="max-w-xl mx-auto my-12 rounded-3xl border border-red-200 bg-white p-8 shadow-sm text-center space-y-4"
            >
              <div className="w-12 h-12 rounded-2xl bg-red-50 text-red-600 flex items-center justify-center mx-auto">
                <AlertTriangle className="w-6 h-6" />
              </div>
              <h2 className="text-lg font-bold text-zinc-900">
                Unable to Load Dashboard Configuration
              </h2>
              <p className="text-sm text-zinc-600">{error}</p>
              <button
                type="button"
                onClick={() => void loadConfig()}
                className="inline-flex items-center gap-2 px-5 py-2.5 rounded-xl bg-zinc-900 hover:bg-zinc-800 text-white text-sm font-semibold"
              >
                <RefreshCw className="w-4 h-4" />
                Retry
              </button>
            </div>
          ) : config ? (
            <>
              {error && (
                <div
                  role="alert"
                  className="mb-6 rounded-2xl border border-red-200 bg-red-50 px-4 py-3 text-xs text-red-800 flex items-center justify-between gap-3"
                >
                  <span>{error}</span>
                  <button
                    type="button"
                    onClick={() => void loadConfig()}
                    className="px-3 py-1 rounded-lg bg-red-600 text-white font-semibold"
                  >
                    Retry
                  </button>
                </div>
              )}

              {/* Unauthorized deep-link guard */}
              {isUnauthorizedModuleRequest ? (
                <div
                  role="alert"
                  className="max-w-xl mx-auto my-10 rounded-3xl border border-amber-200 bg-white p-8 shadow-sm text-center space-y-4"
                >
                  <div className="w-14 h-14 rounded-2xl bg-amber-50 text-amber-600 flex items-center justify-center mx-auto">
                    <ShieldAlert className="w-7 h-7" />
                  </div>
                  <h2 className="text-xl font-bold text-zinc-900">Module Not Authorized</h2>
                  <p className="text-sm text-zinc-600">
                    The requested module{" "}
                    <code className="px-1.5 py-0.5 rounded bg-zinc-100 text-zinc-800 font-mono text-xs">
                      {rawRequestedModule}
                    </code>{" "}
                    is not enabled for your organization or role.
                  </p>
                  <button
                    type="button"
                    onClick={() => selectModule(null)}
                    className="inline-flex items-center gap-2 px-5 py-2.5 rounded-xl bg-zinc-900 hover:bg-zinc-800 text-white text-sm font-semibold"
                  >
                    <ArrowLeft className="w-4 h-4" />
                    Return to Workspace Grid
                  </button>
                </div>
              ) : activeFocusedModuleKey ? (
                /* Focused Full-Space Module View */
                (() => {
                  const def = authorizedModuleMap.get(activeFocusedModuleKey)!;
                  const reg = getRegisteredModule(activeFocusedModuleKey);
                  const ModuleComponent = reg.component;
                  const Icon = reg.icon;

                  return (
                    <section
                      aria-label={`${def.title} focused view`}
                      className="space-y-4"
                    >
                      <div className="flex flex-wrap items-center justify-between gap-3 bg-white rounded-2xl border border-zinc-200 px-5 py-3.5 shadow-xs">
                        <div className="flex items-center gap-3">
                          <button
                            type="button"
                            onClick={() => selectModule(null)}
                            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-zinc-100 hover:bg-zinc-200 text-zinc-800 text-xs font-semibold transition-colors"
                          >
                            <ArrowLeft className="w-3.5 h-3.5" />
                            Back to Workspace Grid
                          </button>
                          <div className="h-5 w-px bg-zinc-200 hidden sm:block" />
                          <div className="flex items-center gap-2">
                            <Icon className="w-4 h-4 text-blue-600" />
                            <span className="text-sm font-bold text-zinc-900">
                              {def.title}
                            </span>
                          </div>
                        </div>
                        <p className="text-xs text-zinc-500">{def.description}</p>
                      </div>

                      <div className="bg-white rounded-3xl border border-zinc-200 shadow-xs overflow-hidden">
                        <ModuleErrorBoundary moduleTitle={def.title}>
                          <Suspense fallback={<ModuleSuspenseFallback title={def.title} />}>
                            <ModuleComponent embedded />
                          </Suspense>
                        </ModuleErrorBoundary>
                      </div>
                    </section>
                  );
                })()
              ) : orderedVisibleModules.length === 0 ? (
                <div className="max-w-lg mx-auto my-14 rounded-3xl border border-dashed border-zinc-300 bg-white p-10 text-center space-y-4">
                  <LayoutGrid className="w-10 h-10 text-zinc-400 mx-auto" />
                  <h2 className="text-lg font-bold text-zinc-900">
                    No Visible Modules in Your Grid
                  </h2>
                  <p className="text-sm text-zinc-600">
                    {config.authorizedModules.length > 0
                      ? "All of your authorized modules are currently hidden. Open Customize to enable modules or reset to your organization's default template."
                      : "Your account does not currently have any enabled dashboard modules. Contact an organization administrator to update module entitlements or grants."}
                  </p>
                  {config.authorizedModules.length > 0 && (
                    <button
                      type="button"
                      onClick={() => setIsCustomizerOpen(true)}
                      className="inline-flex items-center gap-2 px-5 py-2.5 rounded-xl bg-blue-600 hover:bg-blue-500 text-white text-sm font-semibold"
                    >
                      <SlidersHorizontal className="w-4 h-4" />
                      Customize Workspace
                    </button>
                  )}
                </div>
              ) : (
                /* Customizable Workspace Grid View */
                <div
                  data-testid="workspace-grid"
                  className="grid grid-cols-1 xl:grid-cols-2 gap-6 items-start"
                >
                  {orderedVisibleModules.map((item) => {
                    const def = authorizedModuleMap.get(item.moduleKey);
                    if (!def) return null;
                    const reg = getRegisteredModule(item.moduleKey);
                    const ModuleComponent = reg.component;
                    const Icon = reg.icon;

                    return (
                      <article
                        key={item.moduleKey}
                        data-testid={`module-card-${item.moduleKey}`}
                        data-module-width={item.width}
                        className={`bg-white rounded-3xl border border-zinc-200 shadow-xs overflow-hidden flex flex-col ${
                          item.width === "full" ? "xl:col-span-2" : "xl:col-span-1"
                        }`}
                      >
                        <div className="px-5 py-3.5 bg-zinc-950 text-white border-b border-zinc-800 flex items-center justify-between gap-3">
                          <div className="flex items-center gap-3 min-w-0">
                            <div
                              className={`w-8 h-8 rounded-xl flex items-center justify-center shrink-0 ${reg.accentClasses.iconBg} ${reg.accentClasses.iconText}`}
                            >
                              <Icon className="w-4 h-4" />
                            </div>
                            <div className="min-w-0">
                              <h2 className="text-sm font-bold text-white truncate">
                                {def.title}
                              </h2>
                              <p className="text-[11px] text-zinc-400 truncate">
                                {def.description}
                              </p>
                            </div>
                          </div>

                          <div className="flex items-center gap-2 shrink-0">
                            <span className="hidden sm:inline-block px-2 py-0.5 rounded-full text-[10px] font-semibold uppercase tracking-wider bg-zinc-800 text-zinc-300">
                              {item.width}
                            </span>
                            <button
                              type="button"
                              onClick={() => selectModule(item.moduleKey)}
                              aria-label={`Focus ${def.title}`}
                              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-zinc-900 hover:bg-blue-600 border border-zinc-700 hover:border-blue-500 text-xs font-semibold text-zinc-200 hover:text-white transition-colors"
                            >
                              <Maximize2 className="w-3.5 h-3.5" />
                              Focus
                            </button>
                          </div>
                        </div>

                        <div className="overflow-x-auto">
                          <ModuleErrorBoundary moduleTitle={def.title}>
                            <Suspense fallback={<ModuleSuspenseFallback title={def.title} />}>
                              <ModuleComponent embedded />
                            </Suspense>
                          </ModuleErrorBoundary>
                        </div>
                      </article>
                    );
                  })}
                </div>
              )}
            </>
          ) : null}
        </main>
      </div>

      {/* Phase 3 Customize Drawer */}
      {config && (
        <DashboardCustomizer
          isOpen={isCustomizerOpen}
          onClose={() => setIsCustomizerOpen(false)}
          authorizedModules={config.authorizedModules}
          layout={config.layout}
          customized={config.customized}
          activeTemplate={config.activeTemplate}
          onLayoutSaved={handleLayoutSaved}
        />
      )}

      {/* Phase 1 & 2 Admin Compose & Grants Drawer */}
      {config && canShowAdminControls && (
        <DashboardAdminControls
          isOpen={isAdminControlsOpen}
          onClose={() => setIsAdminControlsOpen(false)}
          currentLayout={config.layout}
          availableTemplates={config.availableTemplates}
          entitlements={config.entitlements}
          canManageTemplates={config.canManageTemplates}
          canManageGrants={config.canManageGrants}
          canManageEntitlements={config.canManageEntitlements}
          onConfigChanged={loadConfig}
        />
      )}

      {/* Staff-Only Floating Controls (strictly inside the staff shell) */}
      {canTriggerSOS && <SOSSwipe />}
      {canUseActionButton && <ActionButton />}
    </div>
  );
}
