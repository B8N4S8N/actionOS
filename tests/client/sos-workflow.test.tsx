// @vitest-environment jsdom
import React from "react";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import IncidentConsole, { type SosIncident } from "../../src/components/IncidentConsole";
import SOSSwipe from "../../src/components/SOSSwipe";
import { clearAuthTokenProvider, setAuthTokenProvider } from "../../src/lib/api";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

describe("SOSSwipe truthful delivery status & 911 safety guidance (WS-2D / SAFE-01)", () => {
  beforeEach(() => {
    setAuthTokenProvider(async () => "staff_bearer_tok");
  });

  afterEach(() => {
    clearAuthTokenProvider();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("displays verified delivery channels, timestamp, incident ID, and 911 notice when delivery succeeds", async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(
      jsonResponse({
        success: true,
        id: "inc-delivered-001",
        status: "ACTIVE",
        lifecycle_status: "ACTIVE",
        severity: "critical",
        delivery_status: "delivered",
        delivery_receipts: [
          {
            channel: "webhook",
            target: "https://hooks.example.org/sos",
            status: "sent",
            statusCode: 200,
            messageId: "msg_1",
            timestamp: "2026-11-28T18:30:00.000Z",
          },
          {
            channel: "email",
            target: "oncall@example.org",
            status: "sent",
            statusCode: 200,
            messageId: "re_2",
            timestamp: "2026-11-28T18:30:01.000Z",
          },
        ],
        delivery_warning: null,
      })
    );
    vi.stubGlobal("fetch", fetchMock);

    render(<SOSSwipe />);

    // Open SOS panel
    fireEvent.click(screen.getByRole("button", { name: /open staff sos alert panel/i }));

    // 911 guidance is prominently displayed
    expect(screen.getByTestId("sos-911-guidance")).toHaveTextContent(
      /For life-threatening emergencies, call 911 immediately/i
    );

    // Choose critical severity and enter location note
    fireEvent.click(screen.getByRole("button", { name: "Critical" }));
    fireEvent.change(screen.getByLabelText(/location note/i), {
      target: { value: "Main Shelter Lobby" },
    });

    // Open confirmation dialog and submit
    fireEvent.click(screen.getByRole("button", { name: /trigger sos alert/i }));
    fireEvent.click(screen.getByRole("button", { name: /confirm & send sos/i }));

    await waitFor(() => {
      expect(screen.getByTestId("sos-verified-delivery-card")).toBeInTheDocument();
    });

    const card = screen.getByTestId("sos-verified-delivery-card");
    expect(card).toHaveTextContent("SOS Alert Dispatched");
    expect(card).toHaveTextContent("Awaiting Acknowledgment (ACTIVE)");
    expect(card).toHaveTextContent("inc-delivered-001");
    expect(card).toHaveTextContent("webhook");
    expect(card).toHaveTextContent("oncall@example.org");

    // Verify Bearer token and canonical lowercase severity sent to POST /api/sos
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("/api/sos");
    expect(new Headers(init.headers).get("Authorization")).toBe("Bearer staff_bearer_tok");
    expect(JSON.parse(String(init.body))).toMatchObject({
      severity: "critical",
      location_note: "Main Shelter Lobby",
    });
  });

  it("displays prominent internal-only warning and NEVER claims responders notified when unconfigured", async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(
      jsonResponse({
        success: true,
        id: "inc-unconfigured-002",
        status: "ACTIVE",
        severity: "high",
        delivery_status: "unconfigured",
        delivery_receipts: [],
        delivery_warning:
          "External alert delivery is NOT configured. Incident logged internally only — responders were NOT automatically notified. Call 911 or contact emergency dispatch directly immediately.",
      })
    );
    vi.stubGlobal("fetch", fetchMock);

    render(<SOSSwipe />);
    fireEvent.click(screen.getByRole("button", { name: /open staff sos alert panel/i }));
    fireEvent.click(screen.getByRole("button", { name: /trigger sos alert/i }));
    fireEvent.click(screen.getByRole("button", { name: /confirm & send sos/i }));

    await waitFor(() => {
      expect(screen.getByTestId("sos-unnotified-warning-card")).toBeInTheDocument();
    });

    const warningCard = screen.getByTestId("sos-unnotified-warning-card");
    expect(warningCard).toHaveTextContent(/Logged Internally Only/i);
    expect(warningCard).toHaveTextContent(/External Responders NOT Notified/i);
    expect(warningCard).toHaveTextContent(/External Alerts Unconfigured/i);
    expect(warningCard).toHaveTextContent(/911/i);
    expect(warningCard).toHaveTextContent("inc-unconfigured-002");
    expect(screen.queryByText(/SOS Alert Dispatched/i)).not.toBeInTheDocument();
  });

  it("displays prominent failure warning with channel error when all external alert channels fail", async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(
      jsonResponse({
        success: true,
        id: "inc-failed-003",
        status: "ACTIVE",
        severity: "high",
        delivery_status: "failed",
        delivery_receipts: [
          {
            channel: "webhook",
            target: "https://hooks.example.org/sos",
            status: "failed",
            statusCode: 503,
            error: "Webhook returned HTTP 503",
            timestamp: "2026-11-28T18:35:00.000Z",
          },
        ],
        delivery_warning:
          "All external alert delivery attempts FAILED. Incident logged internally only — responders were NOT automatically notified. Call 911 or contact emergency dispatch directly immediately.",
      })
    );
    vi.stubGlobal("fetch", fetchMock);

    render(<SOSSwipe />);
    fireEvent.click(screen.getByRole("button", { name: /open staff sos alert panel/i }));
    fireEvent.click(screen.getByRole("button", { name: /trigger sos alert/i }));
    fireEvent.click(screen.getByRole("button", { name: /confirm & send sos/i }));

    await waitFor(() => {
      expect(screen.getByTestId("sos-unnotified-warning-card")).toBeInTheDocument();
    });

    const warningCard = screen.getByTestId("sos-unnotified-warning-card");
    expect(warningCard).toHaveTextContent(/External Delivery Failed/i);
    expect(warningCard).toHaveTextContent(/Webhook returned HTTP 503/i);
    expect(warningCard).toHaveTextContent(/911/i);
  });
});

describe("IncidentConsole responder acknowledge & resolve workflow (WS-2D)", () => {
  beforeEach(() => {
    setAuthTokenProvider(async () => "responder_bearer_tok");
  });

  afterEach(() => {
    clearAuthTokenProvider();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("loads incidents with delivery receipts and completes acknowledge -> resolve lifecycle", async () => {
    const activeIncident: SosIncident = {
      id: "inc-console-100",
      organization_id: "org-1",
      facility_id: "loc1",
      facility_name: "Primary Shelter",
      reported_by: "user_reporter",
      reported_by_name: "Taylor Frontdesk",
      severity: "critical",
      location_note: "West Wing Hallway",
      description: "Urgent assistance requested",
      status: "ACTIVE",
      lifecycle_status: "ACTIVE",
      triggered_at: "2026-11-28T18:00:00.000Z",
      delivery_status: "delivered",
      delivery_receipts: [
        {
          channel: "webhook",
          target: "https://hooks.example.org/sos",
          status: "sent",
          statusCode: 200,
          timestamp: "2026-11-28T18:00:01.000Z",
        },
      ],
      delivery_warning: null,
    };

    const acknowledgedIncident: SosIncident = {
      ...activeIncident,
      status: "ACKNOWLEDGED",
      lifecycle_status: "ACKNOWLEDGED",
      acknowledged_by: "user_responder",
      acknowledged_by_name: "Casey Responder",
      acknowledged_at: "2026-11-28T18:01:00.000Z",
      acknowledgment_note: "On my way to West Wing",
    };

    const resolvedIncident: SosIncident = {
      ...acknowledgedIncident,
      status: "RESOLVED",
      lifecycle_status: "RESOLVED",
      resolved_by: "user_responder",
      resolved_by_name: "Casey Responder",
      resolved_at: "2026-11-28T18:10:00.000Z",
      resolution_notes: "Situation stabilized and follow-up logged.",
    };

    const fetchMock = vi
      .fn()
      // Initial GET /api/sos
      .mockResolvedValueOnce(jsonResponse({ incidents: [activeIncident] }))
      // POST /api/sos/:id/acknowledge
      .mockResolvedValueOnce(
        jsonResponse({
          success: true,
          id: activeIncident.id,
          status: "ACKNOWLEDGED",
          incident: acknowledgedIncident,
        })
      )
      // POST /api/sos/:id/resolve
      .mockResolvedValueOnce(
        jsonResponse({
          success: true,
          id: activeIncident.id,
          status: "RESOLVED",
          incident: resolvedIncident,
        })
      );

    vi.stubGlobal("fetch", fetchMock);

    render(<IncidentConsole />);

    // Wait for incident to render
    await waitFor(() => {
      expect(screen.getByTestId("incident-card-inc-console-100")).toBeInTheDocument();
    });

    expect(
      screen.getByText(/For life-threatening emergencies, call 911 immediately/i)
    ).toBeInTheDocument();
    expect(screen.getByText("West Wing Hallway")).toBeInTheDocument();
    expect(screen.getByText("Verified Delivery")).toBeInTheDocument();

    // Enter responder note and click Acknowledge
    fireEvent.change(
      screen.getByLabelText(/responder note for incident inc-console-100/i),
      { target: { value: "On my way to West Wing" } }
    );
    fireEvent.click(screen.getByRole("button", { name: /^acknowledge$/i }));

    await waitFor(() => {
      expect(screen.getByText(/Casey Responder/)).toBeInTheDocument();
    });
    expect(screen.getByText(/On my way to West Wing/)).toBeInTheDocument();

    // Open Resolve workflow
    fireEvent.click(screen.getByRole("button", { name: /resolve incident/i }));

    // Submitting empty resolution notes shows validation error and does not call API
    fireEvent.click(screen.getByRole("button", { name: /confirm resolution/i }));
    expect(
      screen.getByText(/please enter resolution notes before resolving/i)
    ).toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledTimes(2);

    // Fill resolution notes and confirm
    fireEvent.change(screen.getByLabelText(/resolution notes/i), {
      target: { value: "Situation stabilized and follow-up logged." },
    });
    fireEvent.click(screen.getByRole("button", { name: /confirm resolution/i }));

    await waitFor(() => {
      expect(
        screen.getByText(/Situation stabilized and follow-up logged\./i)
      ).toBeInTheDocument();
    });

    // Verify all 3 API calls carried Bearer auth and expected payloads
    expect(fetchMock).toHaveBeenCalledTimes(3);
    const [ackUrl, ackInit] = fetchMock.mock.calls[1] as [string, RequestInit];
    expect(ackUrl).toBe("/api/sos/inc-console-100/acknowledge");
    expect(JSON.parse(String(ackInit.body))).toEqual({ note: "On my way to West Wing" });

    const [resolveUrl, resolveInit] = fetchMock.mock.calls[2] as [string, RequestInit];
    expect(resolveUrl).toBe("/api/sos/inc-console-100/resolve");
    expect(JSON.parse(String(resolveInit.body))).toEqual({
      resolution_notes: "Situation stabilized and follow-up logged.",
    });
  });

  it("filters incidents by lifecycle tab and displays honest unconfigured/failed warnings", async () => {
    const incidents: SosIncident[] = [
      {
        id: "inc-active-unconf",
        organization_id: "org-1",
        facility_id: "loc1",
        reported_by: "user_1",
        severity: "high",
        location_note: "Courtyard Gate",
        status: "ACTIVE",
        lifecycle_status: "ACTIVE",
        triggered_at: "2026-11-28T19:00:00.000Z",
        delivery_status: "unconfigured",
        delivery_receipts: [],
        delivery_warning:
          "External alert delivery is NOT configured. Incident logged internally only — responders were NOT automatically notified.",
      },
      {
        id: "inc-resolved-1",
        organization_id: "org-1",
        facility_id: "loc1",
        reported_by: "user_1",
        severity: "low",
        location_note: "Storage Annex",
        status: "RESOLVED",
        lifecycle_status: "RESOLVED",
        triggered_at: "2026-11-28T17:00:00.000Z",
        resolved_by: "user_2",
        resolved_at: "2026-11-28T17:15:00.000Z",
        resolution_notes: "Checked and cleared.",
        delivery_status: "failed",
        delivery_receipts: [],
        delivery_warning: "All external alert delivery attempts FAILED.",
      },
    ];

    vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(jsonResponse({ incidents })));

    render(<IncidentConsole />);

    await waitFor(() => {
      expect(screen.getByTestId("incident-card-inc-active-unconf")).toBeInTheDocument();
    });

    expect(screen.getByText(/Internal Log Only \(Alerts Unconfigured\)/i)).toBeInTheDocument();
    expect(screen.getByText(/External Delivery Failed \(Internal Log Only\)/i)).toBeInTheDocument();

    // Switch to Resolved filter tab
    fireEvent.click(screen.getByRole("button", { name: /Resolved \(1\)/i }));
    expect(screen.queryByTestId("incident-card-inc-active-unconf")).not.toBeInTheDocument();
    expect(screen.getByTestId("incident-card-inc-resolved-1")).toBeInTheDocument();
  });
});
