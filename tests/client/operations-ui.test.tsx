// @vitest-environment jsdom
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import ActionButton from "../../src/components/ActionButton";
import Dashboard from "../../src/pages/Dashboard";
import Facilities from "../../src/pages/Facilities";
import HRDashboard from "../../src/pages/HRDashboard";

vi.mock("../../src/contexts/AuthContext", () => ({
  useAuthSafe: () => ({
    siteId: "loc-a1",
    activeRole: "admin",
    userId: "user-admin-a",
    organizationId: "org-a",
    isLoaded: true,
    isSignedIn: true,
    signOut: vi.fn(),
  }),
}));

const apiFetchMock = vi.fn();

vi.mock("../../src/lib/api", () => ({
  apiFetch: (...args: unknown[]) => apiFetchMock(...args),
}));

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

describe("WS-2B Client UI: Dashboard error banner, partial failures, and Retry refetch (UX-01)", () => {
  beforeEach(() => {
    apiFetchMock.mockReset();
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it("displays an error alert banner without fake zeroes on failure and reloads cleanly when Retry is clicked", async () => {
    // First load: occupancy and tasks fail, logs and incidents succeed
    apiFetchMock
      .mockResolvedValueOnce(jsonResponse({ logs: [] }))
      .mockResolvedValueOnce(jsonResponse({ error: "Tasks service unavailable" }, 500))
      .mockResolvedValueOnce(jsonResponse({ incidents: [] }))
      .mockResolvedValueOnce(jsonResponse({ error: "Occupancy query failed" }, 503));

    render(<Dashboard />);

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(/Some operational feeds failed to load/i);
    expect(alert).toHaveTextContent(/Tasks service unavailable/i);
    expect(alert).toHaveTextContent(/Occupancy query failed/i);

    // Failed cards render Unavailable rather than fake 0
    expect(screen.getAllByText("Unavailable")).toHaveLength(2);
    // Hardcoded tenant name must not appear
    expect(screen.queryByText(/ARCHES Lodge/i)).not.toBeInTheDocument();

    // Retry succeeds across all 4 feeds
    apiFetchMock
      .mockResolvedValueOnce(
        jsonResponse({
          logs: [
            {
              id: "log-1",
              organization_id: "org-a",
              user_id: "u1",
              site_id: "loc-a1",
              raw_content: "Morning shelter rounds completed",
              ai_summary: "All hallways clear.",
              tags: ["Rounds"],
              created_at: new Date().toISOString(),
            },
          ],
        })
      )
      .mockResolvedValueOnce(
        jsonResponse({
          tasks: [
            {
              id: "task-1",
              organization_id: "org-a",
              created_by: "u1",
              assigned_to: null,
              assigned_to_role: "Facilities",
              site_id: "loc-a1",
              category: "Maintenance",
              priority: "High",
              title: null,
              description: "Fix hallway light",
              status: "Open",
              linked_log_id: "log-1",
              created_at: new Date().toISOString(),
            },
          ],
        })
      )
      .mockResolvedValueOnce(jsonResponse({ incidents: [] }))
      .mockResolvedValueOnce(
        jsonResponse({
          site_id: "loc-a1",
          total: 20,
          occupied: 12,
          available: 8,
          total_beds: 20,
          occupied_beds: 12,
          available_beds: 8,
          total_rooms: 10,
          available_rooms: 4,
          partially_occupied_rooms: 2,
          full_rooms: 4,
          maintenance_rooms: 0,
        })
      );

    fireEvent.click(screen.getByRole("button", { name: /^Retry$/i }));

    await waitFor(() => {
      expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    });

    expect(screen.getByText("8 beds available")).toBeInTheDocument();
    expect(screen.getByText("Morning shelter rounds completed")).toBeInTheDocument();
    expect(apiFetchMock).toHaveBeenCalledTimes(8);
  });
});

describe("WS-2B Client UI: ActionButton propose -> review/edit -> confirm & 503 fallback (API-02, DEC-08)", () => {
  beforeEach(() => {
    apiFetchMock.mockReset();
  });

  it("keeps Voice and Photo disabled as prototypes and runs propose -> edit -> confirm -> commit", async () => {
    render(<ActionButton />);

    fireEvent.click(screen.getByRole("button", { name: /open action assistant/i }));

    const voiceBtn = screen.getByRole("button", { name: /voice/i });
    const photoBtn = screen.getByRole("button", { name: /photo/i });
    expect(voiceBtn).toBeDisabled();
    expect(photoBtn).toBeDisabled();
    expect(screen.getAllByText(/coming soon \(prototype\)/i).length).toBeGreaterThanOrEqual(2);

    fireEvent.click(screen.getByRole("button", { name: /^Text$/i }));
    fireEvent.change(screen.getByLabelText(/operational note/i), {
      target: { value: "Lobby door hinge loose" },
    });

    apiFetchMock.mockResolvedValueOnce(
      jsonResponse({
        success: true,
        requiresConfirmation: true,
        proposal: {
          proposal_id: "prop-1",
          raw_content: "Lobby door hinge loose",
          summary: "Lobby door hinge needs tightening.",
          tags: ["Maintenance"],
          tasks: [
            {
              description: "Tighten lobby door hinge",
              assigned_to_role: "Facilities",
              priority: "Medium",
            },
          ],
          source: "ai_proposal",
          generated_at: new Date().toISOString(),
        },
      })
    );

    fireEvent.click(screen.getByRole("button", { name: /draft proposal/i }));

    // Review screen appears; no commit call yet!
    const summaryInput = (await screen.findByLabelText(/summary/i)) as HTMLTextAreaElement;
    expect(summaryInput.value).toBe("Lobby door hinge needs tightening.");
    expect(apiFetchMock).toHaveBeenCalledTimes(1);
    expect(apiFetchMock.mock.calls[0][0]).toBe("/api/action/propose");

    // Human edits summary before confirming
    fireEvent.change(summaryInput, {
      target: { value: "Lobby entrance door hinge requires immediate tightening." },
    });

    apiFetchMock.mockResolvedValueOnce(
      jsonResponse(
        {
          success: true,
          log: {
            id: "log-99",
            organization_id: "org-a",
            user_id: "user-admin-a",
            site_id: "loc-a1",
            raw_content: "Lobby door hinge loose",
            ai_summary: "Lobby entrance door hinge requires immediate tightening.",
            tags: ["Maintenance"],
            created_at: new Date().toISOString(),
          },
          tasks: [
            {
              id: "t-99",
              organization_id: "org-a",
              created_by: "user-admin-a",
              assigned_to: null,
              assigned_to_role: "Facilities",
              site_id: "loc-a1",
              category: "Maintenance",
              priority: "Medium",
              title: null,
              description: "Tighten lobby door hinge",
              status: "Open",
              linked_log_id: "log-99",
              created_at: new Date().toISOString(),
            },
          ],
          task_count: 1,
        },
        201
      )
    );

    fireEvent.click(screen.getByRole("button", { name: /confirm & save/i }));

    await screen.findByText(/Action Saved/i);
    expect(apiFetchMock).toHaveBeenCalledTimes(2);
    expect(apiFetchMock.mock.calls[1][0]).toBe("/api/action/commit");
    const commitPayload = JSON.parse(apiFetchMock.mock.calls[1][1].body as string);
    expect(commitPayload.summary).toBe("Lobby entrance door hinge requires immediate tightening.");
  });

  it("falls back cleanly to editable manual draft when AI propose returns 503", async () => {
    render(<ActionButton />);

    fireEvent.click(screen.getByRole("button", { name: /open action assistant/i }));
    fireEvent.click(screen.getByRole("button", { name: /^Text$/i }));
    fireEvent.change(screen.getByLabelText(/operational note/i), {
      target: { value: "Restock blankets in dorm B" },
    });

    apiFetchMock.mockResolvedValueOnce(
      jsonResponse(
        {
          error: "GEMINI_API_KEY not configured.",
          code: "AI_UNAVAILABLE",
          manualFallbackAllowed: true,
        },
        503
      )
    );

    fireEvent.click(screen.getByRole("button", { name: /draft proposal/i }));

    expect(await screen.findByRole("status")).toHaveTextContent(/switched to manual entry/i);
    expect(screen.getByText(/Manual Draft \(Not Yet Saved\)/i)).toBeInTheDocument();
  });
});

describe("WS-2B Client UI: HRDashboard staff contract & Facilities checkout/maintenance", () => {
  beforeEach(() => {
    apiFetchMock.mockReset();
  });

  it("renders deduplicated staff with role_name and supports error retry on HRDashboard", async () => {
    apiFetchMock.mockResolvedValueOnce(jsonResponse({ error: "HR service offline" }, 500));

    render(<HRDashboard />);

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(/HR service offline/i);

    apiFetchMock.mockResolvedValueOnce(
      jsonResponse({
        organization_id: "org-a",
        stats: { activeStaff: 1, pendingUsers: 0, disabledUsers: 0, totalUsers: 1 },
        users: [
          {
            id: "u-1",
            email: "alice@org-a.org",
            firstName: "Alice",
            lastName: "Admin",
            status: "Active",
            role_id: "admin",
            role_name: "Administrator",
            location_id: "loc-a1",
            location_name: "Main Shelter",
            assignments: [
              {
                role_id: "admin",
                role_name: "Administrator",
                location_id: "loc-a1",
                location_name: "Main Shelter",
              },
              {
                role_id: "director",
                role_name: "Director",
                location_id: "loc-a2",
                location_name: "North Annex",
              },
            ],
          },
        ],
      })
    );

    fireEvent.click(screen.getByRole("button", { name: /^Retry$/i }));

    await screen.findByRole("heading", { name: "Alice Admin" });
    expect(screen.getByText(/Administrator · Main Shelter/i)).toBeInTheDocument();
    expect(screen.getByText(/Director \(North Annex\)/i)).toBeInTheDocument();
  });

  it("handles room checkout and maintenance request description round-trip in Facilities", async () => {
    const initialRoom = {
      id: "room-204",
      organization_id: "org-a",
      location_id: "loc-a1",
      room_number: "204",
      capacity: 3,
      occupied_beds: 2,
      current_occupancy: 2,
      available_beds: 1,
      status: "partially_occupied",
      occupants: [],
    };

    const checkedOutRoom = {
      ...initialRoom,
      occupied_beds: 1,
      current_occupancy: 1,
      available_beds: 2,
    };

    // Initial load: locations, rooms, occupancy, maintenance
    apiFetchMock
      .mockResolvedValueOnce(
        jsonResponse([
          { id: "loc-a1", organization_id: "org-a", name: "Main Shelter", address: "100 Main St", type: "Shelter" },
        ])
      )
      .mockResolvedValueOnce(jsonResponse([initialRoom]))
      .mockResolvedValueOnce(
        jsonResponse({
          site_id: "loc-a1",
          total: 3,
          occupied: 2,
          available: 1,
          total_beds: 3,
          occupied_beds: 2,
          available_beds: 1,
          total_rooms: 1,
          available_rooms: 0,
          partially_occupied_rooms: 1,
          full_rooms: 0,
          maintenance_rooms: 0,
        })
      )
      .mockResolvedValueOnce(jsonResponse([]));

    render(<Facilities />);

    await screen.findByRole("heading", { name: "Room 204" });
    expect(screen.getByText(/2\/3 beds occupied/i)).toBeInTheDocument();

    // Click Check Out -> POST /api/rooms/room-204/check-out + reload (rooms, occupancy, maintenance)
    apiFetchMock
      .mockResolvedValueOnce(jsonResponse({ success: true, checked_out_count: 1, room: checkedOutRoom }))
      .mockResolvedValueOnce(jsonResponse([checkedOutRoom]))
      .mockResolvedValueOnce(
        jsonResponse({
          site_id: "loc-a1",
          total: 3,
          occupied: 1,
          available: 2,
          total_beds: 3,
          occupied_beds: 1,
          available_beds: 2,
          total_rooms: 1,
          available_rooms: 0,
          partially_occupied_rooms: 1,
          full_rooms: 0,
          maintenance_rooms: 0,
        })
      )
      .mockResolvedValueOnce(jsonResponse([]));

    fireEvent.click(screen.getByRole("button", { name: /check out/i }));

    await screen.findByText(/1\/3 beds occupied/i);

    // Submit a maintenance request with description and verify it renders
    fireEvent.change(screen.getByLabelText(/description/i), {
      target: { value: "Broken shower head in Room 204" },
    });
    fireEvent.change(screen.getByLabelText(/priority/i), {
      target: { value: "High" },
    });
    fireEvent.change(screen.getByLabelText(/room \(optional\)/i), {
      target: { value: "room-204" },
    });

    apiFetchMock.mockResolvedValueOnce(
      jsonResponse(
        {
          success: true,
          id: "maint-1",
          request: {
            id: "maint-1",
            organization_id: "org-a",
            location_id: "loc-a1",
            location_name: "Main Shelter",
            room_id: "room-204",
            room_number: "204",
            reported_by: "user-admin-a",
            description: "Broken shower head in Room 204",
            issue_description: "Broken shower head in Room 204",
            priority: "High",
            status: "Open",
            created_at: new Date().toISOString(),
            resolved_at: null,
          },
        },
        201
      )
    );

    fireEvent.click(screen.getByRole("button", { name: /submit request/i }));

    await screen.findByText("Broken shower head in Room 204");
  });
});
