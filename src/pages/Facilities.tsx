import React, { useCallback, useEffect, useState } from "react";
import {
  AlertTriangle,
  BedDouble,
  Building2,
  Loader2,
  LogIn,
  LogOut,
  Plus,
  RefreshCw,
  Wrench,
} from "lucide-react";
import type {
  ApiErrorResponse,
  CreateMaintenanceResponse,
  CreateRoomResponse,
  FacilityLocation,
  FacilityRoom,
  MaintenancePriority,
  MaintenanceRequestItem,
  MaintenanceStatus,
  OccupancySummary,
  RoomCheckInResponse,
  RoomCheckOutResponse,
  RoomStatus,
  UpdateMaintenanceResponse,
  UpdateRoomStatusResponse,
} from "../../shared/contracts";
import PageHeader from "../components/PageHeader";
import { useAuthSafe } from "../contexts/AuthContext";
import { apiFetch } from "../lib/api";

const STATUS_BADGE_STYLES: Record<RoomStatus, string> = {
  available: "bg-emerald-100 text-emerald-700",
  partially_occupied: "bg-blue-100 text-blue-700",
  full: "bg-amber-100 text-amber-800",
  maintenance: "bg-red-100 text-red-700",
};

const STATUS_LABELS: Record<RoomStatus, string> = {
  available: "Available",
  partially_occupied: "Partially Occupied",
  full: "Full",
  maintenance: "Maintenance",
};

const MAINTENANCE_PRIORITIES: MaintenancePriority[] = ["Low", "Medium", "High", "Critical"];
const MAINTENANCE_STATUSES: MaintenanceStatus[] = [
  "Open",
  "In Progress",
  "Completed",
  "Cancelled",
];

async function extractApiError(res: Response, fallback: string): Promise<string> {
  try {
    const parsed = (await res.json()) as ApiErrorResponse;
    if (parsed?.error) return parsed.error;
  } catch {
    // Non-JSON response
  }
  return `${fallback} (HTTP ${res.status})`;
}

export default function Facilities() {
  const { siteId } = useAuthSafe();
  const [locations, setLocations] = useState<FacilityLocation[]>([]);
  const [selectedLocationId, setSelectedLocationId] = useState<string>(siteId ?? "");
  const locationsLoadedRef = React.useRef(false);
  const [rooms, setRooms] = useState<FacilityRoom[]>([]);
  const [occupancy, setOccupancy] = useState<OccupancySummary | null>(null);
  const [maintenanceRequests, setMaintenanceRequests] = useState<MaintenanceRequestItem[]>([]);

  const [isLoading, setIsLoading] = useState(true);
  const [pageError, setPageError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [actionBusyId, setActionBusyId] = useState<string | null>(null);

  // Add Room form
  const [roomNumber, setRoomNumber] = useState("");
  const [roomCapacity, setRoomCapacity] = useState("2");
  const [isCreatingRoom, setIsCreatingRoom] = useState(false);

  // Create Maintenance Request form
  const [maintDescription, setMaintDescription] = useState("");
  const [maintPriority, setMaintPriority] = useState<MaintenancePriority>("Medium");
  const [maintRoomId, setMaintRoomId] = useState("");
  const [isCreatingMaint, setIsCreatingMaint] = useState(false);

  useEffect(() => {
    if (siteId && !selectedLocationId) {
      setSelectedLocationId(siteId);
    }
  }, [siteId, selectedLocationId]);

  const loadFacilityData = useCallback(
    async (explicitLocationId?: string, signal?: AbortSignal) => {
      setIsLoading(true);
      setPageError(null);

      try {
        let activeLocId = explicitLocationId ?? selectedLocationId;
        if (!activeLocId) {
          const locRes = await apiFetch("/api/admin/locations", { signal });
          if (!locRes.ok) {
            throw new Error(await extractApiError(locRes, "Failed to load facilities"));
          }
          const locData = (await locRes.json()) as FacilityLocation[];
          if (signal?.aborted) return;
          locationsLoadedRef.current = true;
          setLocations(Array.isArray(locData) ? locData : []);
          activeLocId = locData[0]?.id ?? "";
          if (activeLocId) {
            setSelectedLocationId(activeLocId);
          }
        } else if (!locationsLoadedRef.current) {
          const locRes = await apiFetch("/api/admin/locations", { signal });
          if (locRes.ok) {
            const locData = (await locRes.json()) as FacilityLocation[];
            if (!signal?.aborted) {
              locationsLoadedRef.current = true;
              setLocations(Array.isArray(locData) ? locData : []);
            }
          }
        }

        if (!activeLocId) {
          setRooms([]);
          setOccupancy(null);
          setMaintenanceRequests([]);
          return;
        }

        const [roomsRes, occupancyRes, maintRes] = await Promise.all([
          apiFetch(`/api/locations/${encodeURIComponent(activeLocId)}/rooms`, { signal }),
          apiFetch(`/api/occupancy?site_id=${encodeURIComponent(activeLocId)}`, { signal }),
          apiFetch(`/api/maintenance?location_id=${encodeURIComponent(activeLocId)}`, { signal }),
        ]);

        if (signal?.aborted) return;

        const errors: string[] = [];

        if (roomsRes.ok) {
          const roomsData = (await roomsRes.json()) as FacilityRoom[];
          setRooms(Array.isArray(roomsData) ? roomsData : []);
        } else {
          setRooms([]);
          errors.push(await extractApiError(roomsRes, "Rooms"));
        }

        if (occupancyRes.ok) {
          const occData = (await occupancyRes.json()) as OccupancySummary;
          setOccupancy(occData);
        } else {
          setOccupancy(null);
          errors.push(await extractApiError(occupancyRes, "Occupancy"));
        }

        if (maintRes.ok) {
          const maintData = (await maintRes.json()) as MaintenanceRequestItem[];
          setMaintenanceRequests(Array.isArray(maintData) ? maintData : []);
        } else {
          setMaintenanceRequests([]);
          errors.push(await extractApiError(maintRes, "Maintenance"));
        }

        if (errors.length > 0) {
          setPageError(errors.join(" · "));
        }
      } catch (err) {
        if (signal?.aborted) return;
        setPageError(err instanceof Error ? err.message : "Failed to load facility data");
      } finally {
        if (!signal?.aborted) {
          setIsLoading(false);
        }
      }
    },
    [selectedLocationId]
  );

  useEffect(() => {
    const controller = new AbortController();
    void loadFacilityData(selectedLocationId || undefined, controller.signal);
    return () => {
      controller.abort();
    };
  }, [selectedLocationId, loadFacilityData]);

  const handleCreateRoom = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedLocationId || !roomNumber.trim()) return;

    setIsCreatingRoom(true);
    setActionError(null);
    try {
      const res = await apiFetch(
        `/api/locations/${encodeURIComponent(selectedLocationId)}/rooms`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            room_number: roomNumber.trim(),
            capacity: Number(roomCapacity) || 1,
          }),
        }
      );

      if (!res.ok) {
        setActionError(await extractApiError(res, "Could not create room"));
        return;
      }

      const data = (await res.json()) as CreateRoomResponse;
      if (data.room) {
        setRoomNumber("");
        setRoomCapacity("2");
        await loadFacilityData(selectedLocationId);
      }
    } catch {
      setActionError("Network error while creating room.");
    } finally {
      setIsCreatingRoom(false);
    }
  };

  const handleCheckIn = async (roomId: string) => {
    setActionBusyId(roomId);
    setActionError(null);
    try {
      const res = await apiFetch(`/api/rooms/${encodeURIComponent(roomId)}/check-in`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ beds: 1 }),
      });
      if (!res.ok) {
        setActionError(await extractApiError(res, "Check-in failed"));
        return;
      }
      const data = (await res.json()) as RoomCheckInResponse;
      setRooms((prev) => prev.map((r) => (r.id === roomId ? data.room : r)));
      await loadFacilityData(selectedLocationId);
    } catch {
      setActionError("Network error during room check-in.");
    } finally {
      setActionBusyId(null);
    }
  };

  const handleCheckOut = async (roomId: string, rosterId?: string) => {
    setActionBusyId(roomId);
    setActionError(null);
    try {
      const res = await apiFetch(`/api/rooms/${encodeURIComponent(roomId)}/check-out`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(rosterId ? { roster_id: rosterId } : { beds: 1 }),
      });
      if (!res.ok) {
        setActionError(await extractApiError(res, "Check-out failed"));
        return;
      }
      const data = (await res.json()) as RoomCheckOutResponse;
      setRooms((prev) => prev.map((r) => (r.id === roomId ? data.room : r)));
      await loadFacilityData(selectedLocationId);
    } catch {
      setActionError("Network error during room check-out.");
    } finally {
      setActionBusyId(null);
    }
  };

  const handleToggleMaintenance = async (room: FacilityRoom) => {
    setActionBusyId(room.id);
    setActionError(null);
    const nextStatus = room.status === "maintenance" ? "available" : "maintenance";
    try {
      const res = await apiFetch(`/api/rooms/${encodeURIComponent(room.id)}/status`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ status: nextStatus }),
      });
      if (!res.ok) {
        setActionError(await extractApiError(res, "Could not update room status"));
        return;
      }
      const data = (await res.json()) as UpdateRoomStatusResponse;
      setRooms((prev) => prev.map((r) => (r.id === room.id ? data.room : r)));
      await loadFacilityData(selectedLocationId);
    } catch {
      setActionError("Network error while updating room status.");
    } finally {
      setActionBusyId(null);
    }
  };

  const handleCreateMaintenance = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedLocationId || !maintDescription.trim()) return;

    setIsCreatingMaint(true);
    setActionError(null);
    try {
      const res = await apiFetch("/api/maintenance", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          location_id: selectedLocationId,
          room_id: maintRoomId || null,
          description: maintDescription.trim(),
          priority: maintPriority,
        }),
      });
      if (!res.ok) {
        setActionError(await extractApiError(res, "Failed to submit maintenance request"));
        return;
      }
      const data = (await res.json()) as CreateMaintenanceResponse;
      setMaintenanceRequests((prev) => [data.request, ...prev]);
      setMaintDescription("");
      setMaintPriority("Medium");
      setMaintRoomId("");
    } catch {
      setActionError("Network error while creating maintenance request.");
    } finally {
      setIsCreatingMaint(false);
    }
  };

  const handleUpdateMaintenanceStatus = async (
    requestId: string,
    status: MaintenanceStatus
  ) => {
    setActionBusyId(requestId);
    setActionError(null);
    try {
      const res = await apiFetch(`/api/maintenance/${encodeURIComponent(requestId)}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ status }),
      });
      if (!res.ok) {
        setActionError(await extractApiError(res, "Failed to update maintenance status"));
        return;
      }
      const data = (await res.json()) as UpdateMaintenanceResponse;
      setMaintenanceRequests((prev) =>
        prev.map((reqItem) => (reqItem.id === requestId ? data.request : reqItem))
      );
    } catch {
      setActionError("Network error while updating maintenance request.");
    } finally {
      setActionBusyId(null);
    }
  };

  return (
    <div className="min-h-screen bg-zinc-50 p-6 md:p-10">
      <div className="max-w-7xl mx-auto space-y-8">
        <PageHeader
          title="Facilities & Bed Operations"
          subtitle="Track multi-bed room occupancy, check-ins, checkouts, and maintenance work orders"
          icon={<Building2 size={16} />}
          actions={
            <div className="flex items-center gap-3">
              {locations.length > 0 && (
                <select
                  aria-label="Select facility"
                  value={selectedLocationId}
                  onChange={(e) => setSelectedLocationId(e.target.value)}
                  className="bg-white border border-zinc-200 rounded-2xl px-3.5 py-2 text-sm font-medium text-zinc-700 shadow-sm"
                >
                  {locations.map((loc) => (
                    <option key={loc.id} value={loc.id}>
                      {loc.name}
                    </option>
                  ))}
                </select>
              )}
              <button
                type="button"
                onClick={() => void loadFacilityData(selectedLocationId || undefined)}
                disabled={isLoading}
                className="bg-white hover:bg-zinc-50 px-3.5 py-2 rounded-2xl shadow-sm border border-zinc-200 flex items-center gap-2 text-sm font-medium text-zinc-700 disabled:opacity-50"
              >
                <RefreshCw size={15} className={isLoading ? "animate-spin" : ""} />
                Refresh
              </button>
            </div>
          }
        />

        {pageError && (
          <div
            role="alert"
            className="bg-red-50 border border-red-200 rounded-2xl p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-4"
          >
            <div className="flex items-start gap-3">
              <AlertTriangle className="w-5 h-5 text-red-600 shrink-0 mt-0.5" />
              <div>
                <p className="text-sm font-semibold text-red-900">
                  Failed to load facility data
                </p>
                <p className="text-xs text-red-800 mt-0.5">{pageError}</p>
              </div>
            </div>
            <button
              type="button"
              onClick={() => void loadFacilityData(selectedLocationId || undefined)}
              className="inline-flex items-center gap-1.5 px-4 py-2 rounded-xl bg-red-600 hover:bg-red-700 text-white text-xs font-semibold"
            >
              <RefreshCw size={14} />
              Retry
            </button>
          </div>
        )}

        {actionError && (
          <div
            role="alert"
            className="bg-amber-50 border border-amber-200 rounded-2xl p-4 flex items-center justify-between gap-4 text-sm text-amber-900"
          >
            <div className="flex items-center gap-2">
              <AlertTriangle className="w-4 h-4 text-amber-600 shrink-0" />
              <span>{actionError}</span>
            </div>
            <button
              type="button"
              onClick={() => setActionError(null)}
              className="text-xs font-semibold text-amber-800 hover:underline"
            >
              Dismiss
            </button>
          </div>
        )}

        {/* Occupancy Summary KPIs */}
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-6">
          <div className="bg-white p-6 rounded-3xl border border-zinc-200 shadow-sm">
            <div className="flex items-center justify-between mb-3">
              <span className="text-sm font-medium text-zinc-500">Beds Occupied</span>
              <BedDouble className="w-5 h-5 text-blue-600" />
            </div>
            {isLoading ? (
              <Loader2 className="w-5 h-5 animate-spin text-zinc-400" />
            ) : occupancy ? (
              <p className="text-3xl font-bold text-zinc-900">
                {occupancy.occupied_beds}
                <span className="text-lg font-normal text-zinc-400">
                  /{occupancy.total_beds}
                </span>
              </p>
            ) : (
              <p className="text-xl font-bold text-red-600">Unavailable</p>
            )}
          </div>

          <div className="bg-white p-6 rounded-3xl border border-zinc-200 shadow-sm">
            <div className="flex items-center justify-between mb-3">
              <span className="text-sm font-medium text-zinc-500">Available Beds</span>
              <BedDouble className="w-5 h-5 text-emerald-600" />
            </div>
            {isLoading ? (
              <Loader2 className="w-5 h-5 animate-spin text-zinc-400" />
            ) : occupancy ? (
              <p className="text-3xl font-bold text-emerald-600">{occupancy.available_beds}</p>
            ) : (
              <p className="text-xl font-bold text-red-600">Unavailable</p>
            )}
          </div>

          <div className="bg-white p-6 rounded-3xl border border-zinc-200 shadow-sm">
            <div className="flex items-center justify-between mb-3">
              <span className="text-sm font-medium text-zinc-500">Total Rooms</span>
              <Building2 className="w-5 h-5 text-zinc-600" />
            </div>
            {isLoading ? (
              <Loader2 className="w-5 h-5 animate-spin text-zinc-400" />
            ) : occupancy ? (
              <>
                <p className="text-3xl font-bold text-zinc-900">{occupancy.total_rooms}</p>
                <p className="text-xs text-zinc-500 mt-1">
                  {occupancy.available_rooms} open · {occupancy.partially_occupied_rooms} partial ·{" "}
                  {occupancy.full_rooms} full
                </p>
              </>
            ) : (
              <p className="text-xl font-bold text-red-600">Unavailable</p>
            )}
          </div>

          <div className="bg-white p-6 rounded-3xl border border-zinc-200 shadow-sm">
            <div className="flex items-center justify-between mb-3">
              <span className="text-sm font-medium text-zinc-500">Open Maintenance</span>
              <Wrench className="w-5 h-5 text-amber-600" />
            </div>
            {isLoading ? (
              <Loader2 className="w-5 h-5 animate-spin text-zinc-400" />
            ) : (
              <p className="text-3xl font-bold text-zinc-900">
                {maintenanceRequests.filter((m) => m.status === "Open" || m.status === "In Progress").length}
              </p>
            )}
          </div>
        </div>

        {/* Rooms & Multi-Bed Occupancy Section */}
        <section className="grid grid-cols-1 lg:grid-cols-3 gap-8">
          <div className="lg:col-span-2 bg-white rounded-3xl border border-zinc-200 shadow-sm overflow-hidden">
            <div className="px-6 py-4 border-b border-zinc-100 bg-zinc-50/50 flex items-center justify-between">
              <h2 className="font-semibold text-zinc-900">Rooms &amp; Bed Occupancy</h2>
              <span className="text-xs text-zinc-500">{rooms.length} rooms</span>
            </div>

            {isLoading ? (
              <div className="p-8 text-center text-zinc-500">
                <Loader2 className="w-6 h-6 animate-spin mx-auto mb-2" />
                Loading rooms...
              </div>
            ) : rooms.length === 0 ? (
              <div className="p-8 text-center text-zinc-500">
                No rooms configured for this facility yet.
              </div>
            ) : (
              <div className="divide-y divide-zinc-100">
                {rooms.map((room) => {
                  const busy = actionBusyId === room.id;
                  const canCheckIn =
                    room.status !== "maintenance" && room.occupied_beds < room.capacity;
                  const canCheckOut = room.occupied_beds > 0;
                  return (
                    <div
                      key={room.id}
                      data-testid={`room-row-${room.room_number}`}
                      className="p-5 flex flex-col sm:flex-row sm:items-center justify-between gap-4 hover:bg-zinc-50/70 transition-colors"
                    >
                      <div className="space-y-1">
                        <div className="flex items-center gap-2.5">
                          <h3 className="font-semibold text-zinc-900">
                            Room {room.room_number}
                          </h3>
                          <span
                            className={`px-2.5 py-0.5 rounded-full text-xs font-semibold ${STATUS_BADGE_STYLES[room.status]}`}
                          >
                            {STATUS_LABELS[room.status]}
                          </span>
                        </div>
                        <p className="text-sm text-zinc-600">
                          {room.occupied_beds}/{room.capacity} beds occupied ·{" "}
                          <span className="font-medium text-zinc-800">
                            {room.available_beds} available
                          </span>
                        </p>
                        {room.occupants.length > 0 && (
                          <div className="flex flex-wrap gap-1.5 pt-1">
                            {room.occupants.map((occ, idx) => (
                              <span
                                key={occ.roster_id}
                                className="text-[11px] bg-zinc-100 text-zinc-700 px-2 py-0.5 rounded-md"
                              >
                                {occ.client_name || `Bed #${idx + 1}`}
                              </span>
                            ))}
                          </div>
                        )}
                      </div>

                      <div className="flex flex-wrap items-center gap-2">
                        <button
                          type="button"
                          onClick={() => void handleCheckIn(room.id)}
                          disabled={!canCheckIn || busy}
                          className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-blue-600 hover:bg-blue-700 text-white text-xs font-semibold disabled:opacity-40 disabled:cursor-not-allowed"
                        >
                          <LogIn size={14} />
                          Check In
                        </button>
                        <button
                          type="button"
                          onClick={() => void handleCheckOut(room.id)}
                          disabled={!canCheckOut || busy}
                          className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-zinc-900 hover:bg-zinc-800 text-white text-xs font-semibold disabled:opacity-40 disabled:cursor-not-allowed"
                        >
                          <LogOut size={14} />
                          Check Out
                        </button>
                        <button
                          type="button"
                          onClick={() => void handleToggleMaintenance(room)}
                          disabled={busy || (room.status !== "maintenance" && room.occupied_beds > 0)}
                          className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl border border-zinc-200 hover:bg-zinc-100 text-zinc-700 text-xs font-semibold disabled:opacity-40 disabled:cursor-not-allowed"
                        >
                          <Wrench size={14} />
                          {room.status === "maintenance" ? "Reopen Room" : "Maintenance"}
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>

          <div className="bg-white rounded-3xl border border-zinc-200 shadow-sm p-6 h-fit">
            <h2 className="font-semibold text-zinc-900 mb-4 flex items-center gap-2">
              <Plus size={18} className="text-blue-600" />
              Add Room
            </h2>
            <form onSubmit={handleCreateRoom} className="space-y-4">
              <div>
                <label
                  htmlFor="new-room-number"
                  className="block text-xs font-semibold text-zinc-600 uppercase mb-1"
                >
                  Room Number
                </label>
                <input
                  id="new-room-number"
                  type="text"
                  required
                  value={roomNumber}
                  onChange={(e) => setRoomNumber(e.target.value)}
                  placeholder="e.g. 204"
                  className="w-full px-3.5 py-2.5 rounded-xl border border-zinc-200 bg-zinc-50 text-sm"
                />
              </div>
              <div>
                <label
                  htmlFor="new-room-capacity"
                  className="block text-xs font-semibold text-zinc-600 uppercase mb-1"
                >
                  Bed Capacity
                </label>
                <input
                  id="new-room-capacity"
                  type="number"
                  min={1}
                  max={500}
                  required
                  value={roomCapacity}
                  onChange={(e) => setRoomCapacity(e.target.value)}
                  className="w-full px-3.5 py-2.5 rounded-xl border border-zinc-200 bg-zinc-50 text-sm"
                />
              </div>
              <button
                type="submit"
                disabled={isCreatingRoom || !selectedLocationId || !roomNumber.trim()}
                className="w-full py-2.5 rounded-xl bg-blue-600 hover:bg-blue-700 text-white text-sm font-semibold disabled:opacity-50"
              >
                {isCreatingRoom ? "Creating..." : "Create Room"}
              </button>
            </form>
          </div>
        </section>

        {/* Maintenance Requests Section */}
        <section className="grid grid-cols-1 lg:grid-cols-3 gap-8">
          <div className="bg-white rounded-3xl border border-zinc-200 shadow-sm p-6 h-fit">
            <h2 className="font-semibold text-zinc-900 mb-4 flex items-center gap-2">
              <Wrench size={18} className="text-amber-600" />
              New Maintenance Request
            </h2>
            <form onSubmit={handleCreateMaintenance} className="space-y-4">
              <div>
                <label
                  htmlFor="maintenance-description"
                  className="block text-xs font-semibold text-zinc-600 uppercase mb-1"
                >
                  Description
                </label>
                <textarea
                  id="maintenance-description"
                  rows={3}
                  required
                  value={maintDescription}
                  onChange={(e) => setMaintDescription(e.target.value)}
                  placeholder="Describe the repair or maintenance issue..."
                  className="w-full px-3.5 py-2.5 rounded-xl border border-zinc-200 bg-zinc-50 text-sm"
                />
              </div>

              <div>
                <label
                  htmlFor="maintenance-priority"
                  className="block text-xs font-semibold text-zinc-600 uppercase mb-1"
                >
                  Priority
                </label>
                <select
                  id="maintenance-priority"
                  value={maintPriority}
                  onChange={(e) => setMaintPriority(e.target.value as MaintenancePriority)}
                  className="w-full px-3.5 py-2.5 rounded-xl border border-zinc-200 bg-zinc-50 text-sm"
                >
                  {MAINTENANCE_PRIORITIES.map((p) => (
                    <option key={p} value={p}>
                      {p}
                    </option>
                  ))}
                </select>
              </div>

              <div>
                <label
                  htmlFor="maintenance-room"
                  className="block text-xs font-semibold text-zinc-600 uppercase mb-1"
                >
                  Room (Optional)
                </label>
                <select
                  id="maintenance-room"
                  value={maintRoomId}
                  onChange={(e) => setMaintRoomId(e.target.value)}
                  className="w-full px-3.5 py-2.5 rounded-xl border border-zinc-200 bg-zinc-50 text-sm"
                >
                  <option value="">General facility / common area</option>
                  {rooms.map((room) => (
                    <option key={room.id} value={room.id}>
                      Room {room.room_number}
                    </option>
                  ))}
                </select>
              </div>

              <button
                type="submit"
                disabled={isCreatingMaint || !selectedLocationId || !maintDescription.trim()}
                className="w-full py-2.5 rounded-xl bg-amber-600 hover:bg-amber-700 text-white text-sm font-semibold disabled:opacity-50"
              >
                {isCreatingMaint ? "Submitting..." : "Submit Request"}
              </button>
            </form>
          </div>

          <div className="lg:col-span-2 bg-white rounded-3xl border border-zinc-200 shadow-sm overflow-hidden">
            <div className="px-6 py-4 border-b border-zinc-100 bg-zinc-50/50 flex items-center justify-between">
              <h2 className="font-semibold text-zinc-900">Maintenance Queue</h2>
              <span className="text-xs text-zinc-500">
                {maintenanceRequests.length} request{maintenanceRequests.length === 1 ? "" : "s"}
              </span>
            </div>

            {isLoading ? (
              <div className="p-8 text-center text-zinc-500">
                <Loader2 className="w-6 h-6 animate-spin mx-auto mb-2" />
                Loading maintenance requests...
              </div>
            ) : maintenanceRequests.length === 0 ? (
              <div className="p-8 text-center text-zinc-500">
                No maintenance requests for this facility.
              </div>
            ) : (
              <div className="divide-y divide-zinc-100">
                {maintenanceRequests.map((reqItem) => (
                  <div
                    key={reqItem.id}
                    className="p-5 flex flex-col sm:flex-row sm:items-center justify-between gap-4 hover:bg-zinc-50/60"
                  >
                    <div className="space-y-1">
                      <p className="font-medium text-zinc-900">{reqItem.description}</p>
                      <div className="flex flex-wrap items-center gap-2 text-xs text-zinc-500">
                        {reqItem.room_number && (
                          <span className="px-2 py-0.5 rounded-md bg-zinc-100 text-zinc-700 font-medium">
                            Room {reqItem.room_number}
                          </span>
                        )}
                        {reqItem.location_name && <span>{reqItem.location_name}</span>}
                        <span
                          className={`px-2 py-0.5 rounded-full font-semibold ${
                            reqItem.priority === "Critical" || reqItem.priority === "High"
                              ? "bg-red-100 text-red-700"
                              : reqItem.priority === "Medium"
                                ? "bg-amber-100 text-amber-800"
                                : "bg-zinc-100 text-zinc-700"
                          }`}
                        >
                          {reqItem.priority}
                        </span>
                      </div>
                    </div>

                    <div className="flex items-center gap-2">
                      <select
                        aria-label={`Status for ${reqItem.description}`}
                        value={reqItem.status}
                        disabled={actionBusyId === reqItem.id}
                        onChange={(e) =>
                          void handleUpdateMaintenanceStatus(
                            reqItem.id,
                            e.target.value as MaintenanceStatus
                          )
                        }
                        className="px-3 py-1.5 rounded-xl border border-zinc-200 bg-white text-xs font-semibold text-zinc-700"
                      >
                        {MAINTENANCE_STATUSES.map((statusOpt) => (
                          <option key={statusOpt} value={statusOpt}>
                            {statusOpt}
                          </option>
                        ))}
                      </select>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        </section>
      </div>
    </div>
  );
}
