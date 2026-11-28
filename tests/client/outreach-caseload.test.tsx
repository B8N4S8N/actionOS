// @vitest-environment jsdom
import React from "react";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import CaseManagerDashboard from "../../src/pages/CaseManagerDashboard";
import OutreachPanel from "../../src/pages/OutreachPanel";
import { clearAuthTokenProvider, setAuthTokenProvider } from "../../src/lib/api";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const SAMPLE_CLIENTS = [
  {
    id: "client-a",
    firstName: "Elena",
    lastName: "Vance",
    roi_status: "Signed",
    hmis_id: "HMIS-101",
    location_name: "North Shelter",
    room_number: "102",
    summary: "Needs emergency housing voucher and bus pass",
  },
  {
    id: "client-b",
    firstName: "Marcus",
    lastName: "Sterling",
    roi_status: "None",
    hmis_id: "HMIS-202",
    location_name: "West Annex",
    room_number: "204",
    summary: "Needs winter coat and state ID voucher",
  },
];

describe("WS-2C Client Tests: CaseManagerDashboard Race Guard & OutreachPanel Human Review", () => {
  beforeEach(() => {
    setAuthTokenProvider(async () => "test-clerk-token");
  });

  afterEach(() => {
    clearAuthTokenProvider();
    vi.restoreAllMocks();
  });

  it("discards stale out-of-order /api/ai/resources responses and aborts previous request when switching clients (API-03)", async () => {
    const firstDeferred = createDeferred<Response>();
    const secondDeferred = createDeferred<Response>();
    const observedSignals: Array<AbortSignal | undefined> = [];
    let aiCallCount = 0;

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url === "/api/clients") {
        return jsonResponse(SAMPLE_CLIENTS);
      }
      if (url === "/api/clients/phi-status") {
        return jsonResponse({
          phiEnabled: false,
          mode: "non_phi_pilot",
          message: "Non-PHI pilot active",
        });
      }
      if (url.endsWith("/notes")) {
        return jsonResponse([]);
      }
      if (url === "/api/ai/resources") {
        aiCallCount += 1;
        observedSignals.push(init?.signal ?? undefined);
        return aiCallCount === 1 ? firstDeferred.promise : secondDeferred.promise;
      }
      return jsonResponse({});
    });

    vi.stubGlobal("fetch", fetchMock);

    render(<CaseManagerDashboard />);

    // Live caseload count replaces hardcoded "24"
    await waitFor(() => {
      expect(screen.getByTestId("caseload-count")).toHaveTextContent("My Caseload: 2");
    });

    // Select Client A and fire slow AI resource search #1
    fireEvent.click(screen.getByText("Elena Vance"));
    const findBtn = screen.getByRole("button", { name: /Find Best Resources via AI Agent/i });
    fireEvent.click(findBtn);

    await waitFor(() => {
      expect(aiCallCount).toBe(1);
    });

    // Rapidly switch to Client B BEFORE request #1 resolves
    fireEvent.click(screen.getByText("Marcus Sterling"));

    // First request's AbortController signal MUST have been aborted immediately on client switch
    expect(observedSignals[0]?.aborted).toBe(true);

    // Fire AI resource search #2 for Client B
    const findBtnB = screen.getByRole("button", { name: /Find Best Resources via AI Agent/i });
    fireEvent.click(findBtnB);

    await waitFor(() => {
      expect(aiCallCount).toBe(2);
    });

    // Resolve Client B's response FIRST
    await act(async () => {
      secondDeferred.resolve(
        jsonResponse({
          recommendations: "Client B Fresh Recommendation: State ID Voucher & Winter Coat Bank",
          clientId: "client-b",
          requestId: "res-3",
        })
      );
    });

    await waitFor(() => {
      expect(screen.getByTestId("ai-recommendations")).toHaveTextContent(
        "Client B Fresh Recommendation: State ID Voucher & Winter Coat Bank"
      );
    });

    // Now resolve stale Client A response AFTER Client B already rendered
    await act(async () => {
      firstDeferred.resolve(
        jsonResponse({
          recommendations: "STALE Client A Recommendation That Must Be Discarded",
          clientId: "client-a",
          requestId: "res-1",
        })
      );
    });

    // Client B's fresh recommendations must remain; stale Client A result must never appear
    expect(screen.getByTestId("ai-recommendations")).toHaveTextContent(
      "Client B Fresh Recommendation: State ID Voucher & Winter Coat Bank"
    );
    expect(screen.queryByText(/STALE Client A Recommendation/i)).not.toBeInTheDocument();
  });

  it("shows truthful 503 AI_UNAVAILABLE fallback and minimal org-wide intake lookup in CaseManagerDashboard", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url === "/api/clients") return jsonResponse(SAMPLE_CLIENTS);
      if (url === "/api/clients/phi-status") {
        return jsonResponse({
          phiEnabled: false,
          mode: "non_phi_pilot",
          message: "Non-PHI pilot active",
        });
      }
      if (url.endsWith("/notes")) return jsonResponse([]);
      if (url === "/api/ai/resources") {
        return jsonResponse(
          {
            error: "AI resource matching is currently unavailable.",
            code: "AI_UNAVAILABLE",
            manualResources: [
              {
                category: "Housing & Shelter",
                title: "Coordinated Entry Directory",
                description: "Local shelter intake referrals",
                contactHint: "Dial 211",
              },
            ],
          },
          503
        );
      }
      if (url.startsWith("/api/clients/lookup")) {
        return jsonResponse([
          {
            id: "client-other",
            display_name: "Jordan K.",
            initials: "JK",
            status: "active",
            facility_id: "loc1",
            facility_name: "North Shelter",
            assigned_to_me: false,
          },
        ]);
      }
      return jsonResponse({});
    });

    vi.stubGlobal("fetch", fetchMock);

    render(<CaseManagerDashboard />);

    await waitFor(() => {
      expect(screen.getByText("Elena Vance")).toBeInTheDocument();
    });

    // Trigger 503 AI fallback
    fireEvent.click(screen.getByText("Elena Vance"));
    fireEvent.click(screen.getByRole("button", { name: /Find Best Resources via AI Agent/i }));

    await waitFor(() => {
      expect(screen.getByText(/Manual Resource Fallback Active/i)).toBeInTheDocument();
      expect(screen.getByText("Coordinated Entry Directory")).toBeInTheDocument();
    });

    // Switch to Org-Wide Minimal Intake Lookup tab
    fireEvent.click(screen.getByRole("button", { name: /Intake Lookup/i }));
    fireEvent.change(screen.getByLabelText(/Org-wide intake lookup/i), {
      target: { value: "Jordan" },
    });
    fireEvent.click(screen.getByRole("button", { name: /^Lookup$/i }));

    await waitFor(() => {
      expect(screen.getByText(/Jordan K\./i)).toBeInTheDocument();
      expect(screen.getByText("Other Caseload")).toBeInTheDocument();
    });
  });

  it("enforces human-reviewed AI draft -> edit -> confirm flow in OutreachPanel (DEC-08)", async () => {
    const savedLogs: Array<Record<string, unknown>> = [];
    const confirmCalls: Array<Record<string, unknown>> = [];

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url === "/api/outreach" && (!init?.method || init.method === "GET")) {
        return jsonResponse(savedLogs);
      }
      if (url === "/api/clients/phi-status") {
        return jsonResponse({
          phiEnabled: true,
          mode: "phi_enabled",
          message: "PHI enabled",
        });
      }
      if (url === "/api/outreach/ai-draft" && init?.method === "POST") {
        return jsonResponse({
          success: true,
          requiresConfirmation: true,
          committed: false,
          draft: {
            draftId: "draft-123",
            status: "PENDING_REVIEW",
            note: "Met Sam Rivera under 5th St bridge, gave hygiene kit.",
            location_desc: "5th St Bridge",
            extracted: {
              firstName: "Sam",
              lastName: "Rivera",
              age: "",
              gender: "",
              identity: "",
              phone: "",
              medical_issues: "Ankle sprain",
              addictions: "",
              medications: "",
              services_provided: ["hygiene kit"],
              tags: ["field"],
            },
            candidateMatches: [],
          },
        });
      }
      if (url === "/api/outreach/confirm" && init?.method === "POST") {
        const body = JSON.parse(String(init.body)) as Record<string, unknown>;
        confirmCalls.push(body);
        savedLogs.push({
          id: "int-1",
          firstName: "Sam",
          lastName: "Rivera",
          location_desc: body.location_desc,
          services_provided: Array.isArray(body.services_provided)
            ? body.services_provided.join(", ")
            : "",
          notes: body.note,
          created_at: new Date().toISOString(),
        });
        return jsonResponse({ success: true, interaction_id: "int-1" }, 201);
      }
      return jsonResponse({});
    });

    vi.stubGlobal("fetch", fetchMock);

    render(<OutreachPanel />);

    fireEvent.change(screen.getByLabelText(/Location \(Optional\)/i), {
      target: { value: "5th St Bridge" },
    });
    fireEvent.change(screen.getByLabelText(/Interaction Notes/i), {
      target: { value: "Met Sam Rivera under 5th St bridge, gave hygiene kit." },
    });

    // Step 1: Generate draft (must NOT commit yet)
    fireEvent.click(screen.getByRole("button", { name: /Generate AI Draft/i }));

    await waitFor(() => {
      expect(screen.getByTestId("ai-draft-review-panel")).toBeInTheDocument();
      expect(screen.getByText(/AI Draft — Not Saved Yet/i)).toBeInTheDocument();
    });
    expect(confirmCalls).toHaveLength(0);

    // Edit draft note before confirming
    fireEvent.change(screen.getByLabelText(/Reviewed Interaction Note/i), {
      target: { value: "Staff-verified: Met Sam Rivera, provided hygiene kit and water." },
    });

    // Step 2: Explicit human confirmation
    fireEvent.click(screen.getByRole("button", { name: /Confirm & Save Log/i }));

    await waitFor(() => {
      expect(confirmCalls).toHaveLength(1);
      expect(confirmCalls[0].confirmedByHuman).toBe(true);
      expect(confirmCalls[0].note).toBe(
        "Staff-verified: Met Sam Rivera, provided hygiene kit and water."
      );
      expect(
        screen.getByText("Staff-verified: Met Sam Rivera, provided hygiene kit and water.")
      ).toBeInTheDocument();
    });
  });

  it("preserves notes and supports direct manual fallback when AI draft is blocked or unavailable", async () => {
    const manualCalls: Array<Record<string, unknown>> = [];
    const savedLogs: Array<Record<string, unknown>> = [];

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url === "/api/outreach" && (!init?.method || init.method === "GET")) {
        return jsonResponse(savedLogs);
      }
      if (url === "/api/clients/phi-status") {
        return jsonResponse({
          phiEnabled: false,
          mode: "non_phi_pilot",
          message: "Non-PHI pilot active",
        });
      }
      if (url === "/api/outreach/ai-draft" && init?.method === "POST") {
        return jsonResponse(
          {
            error: "PHI processing is disabled for this non-PHI operational pilot.",
            code: "PHI_NOT_ENABLED",
            manualFallbackAvailable: true,
          },
          403
        );
      }
      if (url === "/api/outreach" && init?.method === "POST") {
        const body = JSON.parse(String(init.body)) as Record<string, unknown>;
        manualCalls.push(body);
        savedLogs.push({
          id: "manual-1",
          location_desc: body.location_desc,
          services_provided: "bottled water, blanket",
          notes: body.note,
          created_at: new Date().toISOString(),
        });
        return jsonResponse({ success: true, interaction_id: "manual-1" }, 201);
      }
      return jsonResponse({});
    });

    vi.stubGlobal("fetch", fetchMock);

    render(<OutreachPanel />);

    fireEvent.change(screen.getByLabelText(/Location \(Optional\)/i), {
      target: { value: "Oak Park" },
    });
    fireEvent.change(screen.getByLabelText(/Interaction Notes/i), {
      target: { value: "Provided bottled water and blanket." },
    });
    fireEvent.change(screen.getByLabelText(/Services Provided/i), {
      target: { value: "bottled water, blanket" },
    });

    // Attempt AI draft -> gated with 403 PHI_NOT_ENABLED
    fireEvent.click(screen.getByRole("button", { name: /Generate AI Draft/i }));

    await waitFor(() => {
      expect(screen.getByText(/non-PHI operational pilot/i)).toBeInTheDocument();
    });

    // Notes must remain intact for manual fallback
    expect(screen.getByLabelText(/Interaction Notes/i)).toHaveValue(
      "Provided bottled water and blanket."
    );

    // Save manually (no AI)
    fireEvent.click(screen.getByRole("button", { name: /Save Manually \(No AI\)/i }));

    await waitFor(() => {
      expect(manualCalls).toHaveLength(1);
      expect(manualCalls[0].note).toBe("Provided bottled water and blanket.");
      expect(screen.getByText("Provided bottled water and blanket.")).toBeInTheDocument();
    });
  });
});
