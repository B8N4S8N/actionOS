import { useCallback, useEffect, useState } from "react";
import { format } from "date-fns";
import {
  Activity,
  AlertCircle,
  AlertTriangle,
  CheckCircle2,
  Clock,
  Loader2,
  MapPin,
  MessageSquare,
  RefreshCw,
  ShieldAlert,
  Users,
} from "lucide-react";
import type {
  ActivityLogItem,
  ApiErrorResponse,
  IncidentSosItem,
  IncidentsResponse,
  LogsResponse,
  OccupancySummary,
  TasksResponse,
  WorkOrderTaskItem,
} from "../../shared/contracts";
import { useAuthSafe } from "../contexts/AuthContext";
import { apiFetch } from "../lib/api";
import PageHeader from "../components/PageHeader";

type FeedKey = "occupancy" | "tasks" | "incidents" | "logs";

interface FeedStatus {
  status: "loading" | "success" | "error";
  error: string | null;
}

type FeedsStatusMap = Record<FeedKey, FeedStatus>;

const INITIAL_FEED_STATUS: FeedsStatusMap = {
  occupancy: { status: "loading", error: null },
  tasks: { status: "loading", error: null },
  incidents: { status: "loading", error: null },
  logs: { status: "loading", error: null },
};

async function readErrorMessage(response: Response, label: string): Promise<string> {
  try {
    const parsed = (await response.json()) as ApiErrorResponse;
    if (parsed?.error) {
      return `${label}: ${parsed.error}`;
    }
  } catch {
    // Non-JSON error body
  }
  return `${label}: Request failed (HTTP ${response.status})`;
}

function buildShiftSummary(
  logs: ActivityLogItem[],
  tasks: WorkOrderTaskItem[],
  incidents: IncidentSosItem[],
  occupancy: OccupancySummary | null,
  feeds: FeedsStatusMap
): string {
  const parts: string[] = [];

  if (feeds.occupancy.status === "success" && occupancy) {
    parts.push(
      `Bed occupancy: ${occupancy.occupied}/${occupancy.total} beds occupied (${occupancy.available} available).`
    );
  } else if (feeds.occupancy.status === "error") {
    parts.push("Bed occupancy data is currently unavailable.");
  }

  if (feeds.tasks.status === "success") {
    const openTasks = tasks.filter((t) => t.status === "Open");
    const maintenanceTasks = openTasks.filter(
      (t) => t.assigned_to_role === "Facilities" || t.category === "Maintenance"
    );
    if (maintenanceTasks.length > 0) {
      parts.push(
        `${maintenanceTasks.length} maintenance item${maintenanceTasks.length > 1 ? "s" : ""} pending.`
      );
    } else if (openTasks.length > 0) {
      parts.push(`${openTasks.length} open task${openTasks.length > 1 ? "s" : ""} active.`);
    }
  }

  if (feeds.incidents.status === "success") {
    const activeIncidents = incidents.filter((i) => i.status === "ACTIVE");
    if (activeIncidents.length > 0) {
      parts.push(
        `${activeIncidents.length} active incident${activeIncidents.length > 1 ? "s" : ""} requiring attention.`
      );
    }
  }

  if (feeds.logs.status === "success" && logs.length > 0) {
    parts.push(`${logs.length} recent activity log${logs.length > 1 ? "s" : ""} recorded.`);
  }

  if (parts.length === 0) {
    return "No recent operational data to report yet.";
  }

  return parts.join(" ");
}

export interface DashboardProps {
  embedded?: boolean;
}

export default function Dashboard({ embedded = false }: DashboardProps) {
  const { siteId } = useAuthSafe();
  const [logs, setLogs] = useState<ActivityLogItem[]>([]);
  const [tasks, setTasks] = useState<WorkOrderTaskItem[]>([]);
  const [incidents, setIncidents] = useState<IncidentSosItem[]>([]);
  const [occupancy, setOccupancy] = useState<OccupancySummary | null>(null);
  const [feeds, setFeeds] = useState<FeedsStatusMap>(INITIAL_FEED_STATUS);
  const [isRefreshing, setIsRefreshing] = useState(false);

  const loadDashboard = useCallback(
    async (signal?: AbortSignal) => {
      setIsRefreshing(true);
      setFeeds(INITIAL_FEED_STATUS);

      const query = siteId ? `?site_id=${encodeURIComponent(siteId)}` : "";

      const [logsResult, tasksResult, incidentsResult, occupancyResult] =
        await Promise.allSettled([
          apiFetch(`/api/logs${query}`, { signal }),
          apiFetch(`/api/tasks${query}`, { signal }),
          apiFetch(`/api/incidents${query}`, { signal }),
          apiFetch(`/api/occupancy${query}`, { signal }),
        ]);

      if (signal?.aborted) {
        return;
      }

      const nextFeeds: FeedsStatusMap = {
        occupancy: { status: "error", error: null },
        tasks: { status: "error", error: null },
        incidents: { status: "error", error: null },
        logs: { status: "error", error: null },
      };

      // Logs
      if (logsResult.status === "fulfilled") {
        if (logsResult.value.ok) {
          const data = (await logsResult.value.json()) as LogsResponse;
          setLogs(Array.isArray(data.logs) ? data.logs : []);
          nextFeeds.logs = { status: "success", error: null };
        } else {
          setLogs([]);
          nextFeeds.logs = {
            status: "error",
            error: await readErrorMessage(logsResult.value, "Activity Logs"),
          };
        }
      } else {
        setLogs([]);
        nextFeeds.logs = {
          status: "error",
          error: `Activity Logs: ${logsResult.reason instanceof Error ? logsResult.reason.message : "Network error"}`,
        };
      }

      // Tasks
      if (tasksResult.status === "fulfilled") {
        if (tasksResult.value.ok) {
          const data = (await tasksResult.value.json()) as TasksResponse;
          setTasks(Array.isArray(data.tasks) ? data.tasks : []);
          nextFeeds.tasks = { status: "success", error: null };
        } else {
          setTasks([]);
          nextFeeds.tasks = {
            status: "error",
            error: await readErrorMessage(tasksResult.value, "Tasks"),
          };
        }
      } else {
        setTasks([]);
        nextFeeds.tasks = {
          status: "error",
          error: `Tasks: ${tasksResult.reason instanceof Error ? tasksResult.reason.message : "Network error"}`,
        };
      }

      // Incidents
      if (incidentsResult.status === "fulfilled") {
        if (incidentsResult.value.ok) {
          const data = (await incidentsResult.value.json()) as IncidentsResponse;
          setIncidents(Array.isArray(data.incidents) ? data.incidents : []);
          nextFeeds.incidents = { status: "success", error: null };
        } else {
          setIncidents([]);
          nextFeeds.incidents = {
            status: "error",
            error: await readErrorMessage(incidentsResult.value, "Incidents"),
          };
        }
      } else {
        setIncidents([]);
        nextFeeds.incidents = {
          status: "error",
          error: `Incidents: ${incidentsResult.reason instanceof Error ? incidentsResult.reason.message : "Network error"}`,
        };
      }

      // Occupancy
      if (occupancyResult.status === "fulfilled") {
        if (occupancyResult.value.ok) {
          const data = (await occupancyResult.value.json()) as OccupancySummary;
          setOccupancy(data);
          nextFeeds.occupancy = { status: "success", error: null };
        } else {
          setOccupancy(null);
          nextFeeds.occupancy = {
            status: "error",
            error: await readErrorMessage(occupancyResult.value, "Bed Occupancy"),
          };
        }
      } else {
        setOccupancy(null);
        nextFeeds.occupancy = {
          status: "error",
          error: `Bed Occupancy: ${occupancyResult.reason instanceof Error ? occupancyResult.reason.message : "Network error"}`,
        };
      }

      if (!signal?.aborted) {
        setFeeds(nextFeeds);
        setIsRefreshing(false);
      }
    },
    [siteId]
  );

  useEffect(() => {
    const controller = new AbortController();
    void loadDashboard(controller.signal);
    return () => {
      controller.abort();
    };
  }, [loadDashboard]);

  const feedEntries: FeedStatus[] = [
    feeds.occupancy,
    feeds.tasks,
    feeds.incidents,
    feeds.logs,
  ];
  const failedFeeds = feedEntries.filter((f) => f.status === "error");
  const isAnyLoading = feedEntries.some((f) => f.status === "loading");
  const allFailed = !isAnyLoading && failedFeeds.length === feedEntries.length;
  const hasErrors = failedFeeds.length > 0;

  const openTasksCount = tasks.filter((t) => t.status === "Open").length;
  const activeIncidentsCount = incidents.filter((i) => i.status === "ACTIVE").length;
  const shiftSummary = buildShiftSummary(logs, tasks, incidents, occupancy, feeds);

  return (
    <div className={embedded ? "p-5 md:p-6" : "p-6 md:p-10 max-w-7xl mx-auto"}>
      <PageHeader
        title="Operations Dashboard"
        subtitle={siteId ? `Active Facility: ${siteId}` : "Site Operations View"}
        icon={<MapPin size={16} />}
        actions={
          <div className="flex items-center gap-3">
            <div className="bg-white px-4 py-2 rounded-2xl shadow-sm border border-zinc-200 flex items-center gap-2.5">
              <div
                className={`w-2 h-2 rounded-full ${
                  isAnyLoading
                    ? "bg-blue-500 animate-pulse"
                    : allFailed
                      ? "bg-red-500"
                      : hasErrors
                        ? "bg-amber-500"
                        : "bg-emerald-500"
                }`}
              />
              <span className="text-sm font-medium">
                {isAnyLoading
                  ? "Syncing..."
                  : allFailed
                    ? "Connection Error"
                    : hasErrors
                      ? "Partial Data"
                      : "System Online"}
              </span>
            </div>
            <button
              type="button"
              onClick={() => void loadDashboard()}
              disabled={isRefreshing}
              className="bg-white hover:bg-zinc-50 px-3.5 py-2 rounded-2xl shadow-sm border border-zinc-200 flex items-center gap-2 text-sm font-medium text-zinc-700 disabled:opacity-50"
            >
              <RefreshCw size={15} className={isRefreshing ? "animate-spin" : ""} />
              Refresh
            </button>
          </div>
        }
      />

      {hasErrors && (
        <div
          role="alert"
          className="mb-6 bg-red-50 border border-red-200 rounded-2xl p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-4"
        >
          <div className="flex items-start gap-3">
            <AlertTriangle className="w-5 h-5 text-red-600 shrink-0 mt-0.5" />
            <div className="space-y-1">
              <p className="text-sm font-semibold text-red-900">
                {allFailed
                  ? "Failed to load dashboard operational data"
                  : "Some operational feeds failed to load"}
              </p>
              <ul className="text-xs text-red-800 space-y-0.5 list-disc pl-4">
                {failedFeeds.map((f, index) => (
                  <li key={index}>{f.error}</li>
                ))}
              </ul>
            </div>
          </div>
          <button
            type="button"
            onClick={() => void loadDashboard()}
            disabled={isRefreshing}
            className="self-start sm:self-center inline-flex items-center gap-1.5 px-4 py-2 rounded-xl bg-red-600 hover:bg-red-700 text-white text-xs font-semibold transition-colors disabled:opacity-50"
          >
            <RefreshCw size={14} className={isRefreshing ? "animate-spin" : ""} />
            Retry
          </button>
        </div>
      )}

      <div className="grid grid-cols-1 md:grid-cols-3 gap-6 mb-8">
        <div className="bg-white p-6 rounded-3xl shadow-sm border border-zinc-200">
          <div className="flex items-center gap-3 mb-4 text-blue-600">
            <Users size={24} />
            <h3 className="font-semibold">Bed Capacity</h3>
          </div>
          {feeds.occupancy.status === "loading" ? (
            <div className="flex items-center gap-2 text-zinc-400">
              <Loader2 className="w-5 h-5 animate-spin" />
              <span className="text-sm">Loading...</span>
            </div>
          ) : feeds.occupancy.status === "error" || !occupancy ? (
            <div>
              <p className="text-2xl font-bold text-red-600 mb-1">Unavailable</p>
              <p className="text-xs text-zinc-500">Could not load bed occupancy</p>
            </div>
          ) : (
            <>
              <p className="text-4xl font-bold mb-1">
                {occupancy.occupied}
                <span className="text-xl text-zinc-400 font-normal">/{occupancy.total}</span>
              </p>
              <p
                className={`text-sm font-medium ${
                  occupancy.available > 5
                    ? "text-emerald-600"
                    : occupancy.available > 0
                      ? "text-orange-600"
                      : "text-red-600"
                }`}
              >
                {occupancy.available} {occupancy.available === 1 ? "bed" : "beds"} available
              </p>
            </>
          )}
        </div>

        <div className="bg-white p-6 rounded-3xl shadow-sm border border-zinc-200">
          <div className="flex items-center gap-3 mb-4 text-orange-600">
            <Activity size={24} />
            <h3 className="font-semibold">Active Tasks</h3>
          </div>
          {feeds.tasks.status === "loading" ? (
            <div className="flex items-center gap-2 text-zinc-400">
              <Loader2 className="w-5 h-5 animate-spin" />
              <span className="text-sm">Loading...</span>
            </div>
          ) : feeds.tasks.status === "error" ? (
            <div>
              <p className="text-2xl font-bold text-red-600 mb-1">Unavailable</p>
              <p className="text-xs text-zinc-500">Could not load tasks</p>
            </div>
          ) : (
            <>
              <p className="text-4xl font-bold mb-1">{openTasksCount}</p>
              <p className="text-sm text-zinc-500">Needs attention</p>
            </>
          )}
        </div>

        <div className="bg-white p-6 rounded-3xl shadow-sm border border-zinc-200">
          <div className="flex items-center gap-3 mb-4 text-red-600">
            <ShieldAlert size={24} />
            <h3 className="font-semibold">Recent Incidents</h3>
          </div>
          {feeds.incidents.status === "loading" ? (
            <div className="flex items-center gap-2 text-zinc-400">
              <Loader2 className="w-5 h-5 animate-spin" />
              <span className="text-sm">Loading...</span>
            </div>
          ) : feeds.incidents.status === "error" ? (
            <div>
              <p className="text-2xl font-bold text-red-600 mb-1">Unavailable</p>
              <p className="text-xs text-zinc-500">Could not load incidents</p>
            </div>
          ) : (
            <>
              <p className="text-4xl font-bold mb-1">{activeIncidentsCount}</p>
              <p className="text-sm text-zinc-500">Active incidents</p>
            </>
          )}
        </div>
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-2 gap-8">
        <section>
          <h2 className="text-xl font-bold mb-4 flex items-center gap-2">
            <MessageSquare size={20} className="text-blue-500" />
            Shift Operational Summary
          </h2>
          <div className="bg-blue-50/50 p-6 rounded-3xl border border-blue-100 space-y-4">
            {isAnyLoading ? (
              <div className="flex items-center gap-2 text-zinc-400 py-4">
                <Loader2 className="w-5 h-5 animate-spin" />
                <span>Loading operational summary...</span>
              </div>
            ) : allFailed ? (
              <p className="text-sm text-red-700">
                Summary unavailable while operational feeds are offline. Use Retry above to reload.
              </p>
            ) : (
              <>
                <p className="text-zinc-700 leading-relaxed">
                  <strong className="text-blue-900">Current Status:</strong> {shiftSummary}
                </p>
                <div className="flex gap-2 flex-wrap">
                  {feeds.tasks.status === "success" &&
                    tasks.filter(
                      (t) =>
                        t.status === "Open" &&
                        (t.assigned_to_role === "Facilities" || t.category === "Maintenance")
                    ).length > 0 && (
                      <span className="px-3 py-1 bg-blue-100 text-blue-700 rounded-full text-xs font-medium">
                        Maintenance Needed
                      </span>
                    )}
                  {feeds.tasks.status === "success" &&
                    tasks.filter(
                      (t) => t.status === "Open" && t.assigned_to_role === "Case Manager"
                    ).length > 0 && (
                      <span className="px-3 py-1 bg-emerald-100 text-emerald-700 rounded-full text-xs font-medium">
                        Case Work
                      </span>
                    )}
                  {feeds.incidents.status === "success" && activeIncidentsCount > 0 && (
                    <span className="px-3 py-1 bg-red-100 text-red-700 rounded-full text-xs font-medium">
                      Active Incidents
                    </span>
                  )}
                  {feeds.occupancy.status === "success" &&
                    occupancy &&
                    occupancy.total > 0 &&
                    occupancy.available < 5 &&
                    occupancy.available > 0 && (
                      <span className="px-3 py-1 bg-orange-100 text-orange-700 rounded-full text-xs font-medium">
                        Low Bed Capacity
                      </span>
                    )}
                </div>
              </>
            )}
          </div>
        </section>

        <section>
          <h2 className="text-xl font-bold mb-4 flex items-center gap-2">
            <Clock size={20} className="text-zinc-500" />
            Recent Activity
          </h2>
          <div className="space-y-4">
            {feeds.logs.status === "loading" ? (
              <div className="text-center p-8 text-zinc-500 bg-white rounded-2xl border border-zinc-200">
                <Loader2 className="w-6 h-6 animate-spin mx-auto mb-2" />
                Loading activity...
              </div>
            ) : feeds.logs.status === "error" ? (
              <div className="text-center p-8 text-red-700 bg-red-50 rounded-2xl border border-red-200">
                <AlertCircle className="w-6 h-6 mx-auto mb-2 text-red-500" />
                <p className="text-sm font-medium">Unable to load activity logs.</p>
                <p className="text-xs text-red-600 mt-1">{feeds.logs.error}</p>
              </div>
            ) : (
              <>
                {logs.slice(0, 5).map((log) => (
                  <div
                    key={log.id}
                    className="bg-white p-5 rounded-2xl shadow-sm border border-zinc-200 flex gap-4"
                  >
                    <div className="mt-1">
                      {log.ai_summary ? (
                        <CheckCircle2 className="text-emerald-500" size={20} />
                      ) : (
                        <AlertCircle className="text-orange-500" size={20} />
                      )}
                    </div>
                    <div>
                      <p className="text-sm text-zinc-500 mb-1">
                        {log.created_at
                          ? format(new Date(log.created_at), "MMM d, h:mm a")
                          : "Unknown date"}
                      </p>
                      <p className="text-zinc-800 font-medium mb-2">
                        {log.raw_content || "No content"}
                      </p>
                      {log.ai_summary && (
                        <div className="bg-zinc-50 p-3 rounded-xl border border-zinc-100 text-sm text-zinc-600">
                          <span className="font-semibold text-zinc-900 mr-2">Summary:</span>
                          {log.ai_summary}
                        </div>
                      )}
                    </div>
                  </div>
                ))}
                {logs.length === 0 && (
                  <div className="text-center p-8 text-zinc-500 bg-white rounded-2xl border border-zinc-200 border-dashed">
                    No recent activity logs.
                  </div>
                )}
              </>
            )}
          </div>
        </section>
      </div>
    </div>
  );
}
