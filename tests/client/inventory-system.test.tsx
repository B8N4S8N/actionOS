// @vitest-environment jsdom
import React from "react";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const qrMocks = vi.hoisted(() => {
  const start = vi.fn().mockResolvedValue(undefined);
  const stop = vi.fn().mockResolvedValue(undefined);
  const clear = vi.fn();
  const instances: Array<{ start: typeof start; stop: typeof stop; clear: typeof clear }> = [];

  class MockHtml5Qrcode {
    start = start;
    stop = stop;
    clear = clear;
    constructor(_elementId: string) {
      instances.push(this);
    }
  }

  return { MockHtml5Qrcode, start, stop, clear, instances };
});

vi.mock("html5-qrcode", () => ({
  Html5Qrcode: qrMocks.MockHtml5Qrcode,
}));

import InventorySystem from "../../src/components/InventorySystem";
import { clearAuthTokenProvider, setAuthTokenProvider } from "../../src/lib/api";

const SAMPLE_LOCATIONS = [
  { id: "fac_alpha", name: "Alpha Shelter", type: "Shelter" },
  { id: "fac_beta", name: "Beta Pantry", type: "Pantry" },
];

const SAMPLE_ITEMS = [
  {
    id: "item_blankets",
    location_id: "fac_alpha",
    location_name: "Alpha Shelter",
    category: "Facility",
    item_name: "Wool Blankets",
    quantity: 4,
    unit: "each",
    low_stock_limit: 10,
    is_low_stock: true,
    qr_data: "QR-BLANKET-1",
  },
  {
    id: "item_water",
    location_id: "fac_alpha",
    location_name: "Alpha Shelter",
    category: "Food",
    item_name: "Bottled Water",
    quantity: 25,
    unit: "cases",
    low_stock_limit: 5,
    is_low_stock: false,
    qr_data: null,
  },
];

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

describe("InventorySystem UI reliability, scanner cleanup, and Vision AI fallback (WS-2A)", () => {
  const originalMediaDevices = navigator.mediaDevices;
  const originalGetContext = HTMLCanvasElement.prototype.getContext;
  const originalToDataURL = HTMLCanvasElement.prototype.toDataURL;

  beforeEach(() => {
    qrMocks.start.mockReset().mockResolvedValue(undefined);
    qrMocks.stop.mockReset().mockResolvedValue(undefined);
    qrMocks.clear.mockReset();
    qrMocks.instances.length = 0;

    setAuthTokenProvider(async () => "test_clerk_token");

    // Mock canvas methods for jsdom pile capture
    HTMLCanvasElement.prototype.getContext = vi.fn(() => ({
      drawImage: vi.fn(),
    })) as unknown as typeof HTMLCanvasElement.prototype.getContext;
    HTMLCanvasElement.prototype.toDataURL = vi.fn(
      () => "data:image/jpeg;base64,/9j/4AAQSkZJRgABAQAAAQABAAD"
    );
  });

  afterEach(() => {
    clearAuthTokenProvider();
    Object.defineProperty(navigator, "mediaDevices", {
      value: originalMediaDevices,
      configurable: true,
      writable: true,
    });
    HTMLCanvasElement.prototype.getContext = originalGetContext;
    HTMLCanvasElement.prototype.toDataURL = originalToDataURL;
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  function createBaseFetchMock(overrides?: (url: string, init?: RequestInit) => Response | null) {
    return vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (overrides) {
        const custom = overrides(url, init);
        if (custom) return custom;
      }
      if (url.startsWith("/api/admin/locations")) {
        return jsonResponse(SAMPLE_LOCATIONS);
      }
      if (url.startsWith("/api/inventory/transactions")) {
        return jsonResponse([]);
      }
      if (url.startsWith("/api/inventory")) {
        return jsonResponse(SAMPLE_ITEMS);
      }
      if (url.startsWith("/api/clients")) {
        return jsonResponse([]);
      }
      return jsonResponse({ error: "Not mocked" }, 404);
    });
  }

  it("cleanly stops MediaStream camera tracks on modal close and on component unmount", async () => {
    const trackStop = vi.fn();
    const fakeStream = {
      getTracks: () => [{ stop: trackStop }],
    } as unknown as MediaStream;
    const getUserMedia = vi.fn().mockResolvedValue(fakeStream);

    Object.defineProperty(navigator, "mediaDevices", {
      value: { getUserMedia },
      configurable: true,
      writable: true,
    });

    vi.stubGlobal("fetch", createBaseFetchMock());

    const { unmount } = render(<InventorySystem />);
    expect(await screen.findByText("Wool Blankets")).toBeInTheDocument();

    // Open Pile Scan -> camera starts
    fireEvent.click(screen.getByRole("button", { name: /Pile Scan/i }));
    await waitFor(() => expect(getUserMedia).toHaveBeenCalledTimes(1));

    // Close modal -> tracks stopped
    fireEvent.click(screen.getByRole("button", { name: /Close pile scan/i }));
    expect(trackStop).toHaveBeenCalledTimes(1);

    // Re-open Pile Scan and unmount without closing -> tracks stopped on unmount
    fireEvent.click(screen.getByRole("button", { name: /Pile Scan/i }));
    await waitFor(() => expect(getUserMedia).toHaveBeenCalledTimes(2));

    unmount();
    expect(trackStop).toHaveBeenCalledTimes(2);
  });

  it("cleanly stops and clears Html5Qrcode scanner on modal close and unmount without unhandled rejections", async () => {
    vi.stubGlobal("fetch", createBaseFetchMock());

    const { unmount } = render(<InventorySystem />);
    expect(await screen.findByText("Wool Blankets")).toBeInTheDocument();

    // Open QR scanner -> wait for start()
    fireEvent.click(screen.getByRole("button", { name: /Scan QR/i }));
    await waitFor(() => expect(qrMocks.start).toHaveBeenCalledTimes(1));

    // Close modal -> stop() and clear() called
    fireEvent.click(screen.getByRole("button", { name: /Close QR scanner/i }));
    await waitFor(() => {
      expect(qrMocks.stop).toHaveBeenCalledTimes(1);
      expect(qrMocks.clear).toHaveBeenCalledTimes(1);
    });

    // Simulate stop() rejecting during unmount -> must be caught cleanly without unhandled rejection
    qrMocks.stop.mockRejectedValueOnce(new Error("Scanner already stopped"));
    fireEvent.click(screen.getByRole("button", { name: /Scan QR/i }));
    await waitFor(() => expect(qrMocks.start).toHaveBeenCalledTimes(2));

    await act(async () => {
      unmount();
    });

    await waitFor(() => {
      expect(qrMocks.stop).toHaveBeenCalledTimes(2);
    });
  });

  it("degrades gracefully to manual batch stock entry when Vision AI returns 503 AI_UNAVAILABLE", async () => {
    const trackStop = vi.fn();
    Object.defineProperty(navigator, "mediaDevices", {
      value: {
        getUserMedia: vi.fn().mockResolvedValue({
          getTracks: () => [{ stop: trackStop }],
        }),
      },
      configurable: true,
      writable: true,
    });

    const txBodies: Array<Record<string, unknown>> = [];
    const fetchMock = createBaseFetchMock((url, init) => {
      if (url === "/api/inventory/vision" && init?.method === "POST") {
        return jsonResponse(
          {
            error: "AI vision service is not configured. Use manual stock entry instead.",
            code: "AI_UNAVAILABLE",
            fallback: "manual",
          },
          503
        );
      }
      if (url === "/api/inventory/transaction" && init?.method === "POST") {
        txBodies.push(JSON.parse(String(init.body)));
        return jsonResponse({ success: true, id: "tx_manual_1" }, 200);
      }
      return null;
    });
    vi.stubGlobal("fetch", fetchMock);

    render(<InventorySystem />);
    expect(await screen.findByText("Wool Blankets")).toBeInTheDocument();

    // Open Pile Scan and capture
    fireEvent.click(screen.getByRole("button", { name: /Pile Scan/i }));
    await waitFor(() =>
      expect(screen.getByRole("button", { name: /Capture pile photo/i })).toBeInTheDocument()
    );
    fireEvent.click(screen.getByRole("button", { name: /Capture pile photo/i }));

    // Camera stopped and Manual Batch Stock Entry opens with clear fallback notice
    expect(
      await screen.findByRole("heading", { name: /Manual Batch Stock Entry/i })
    ).toBeInTheDocument();
    expect(screen.getByRole("alert")).toHaveTextContent(/AI vision unavailable/i);
    expect(trackStop).toHaveBeenCalled();

    // Nothing was silently committed before human confirmation
    expect(txBodies).toHaveLength(0);

    // User completes manual entry and confirms commit
    fireEvent.change(screen.getByPlaceholderText(/Describe facility use/i), {
      target: { value: "Evening intake kits" },
    });
    fireEvent.click(screen.getByRole("button", { name: /Confirm & Commit/i }));

    await waitFor(() => expect(txBodies).toHaveLength(1));
    expect(txBodies[0]).toMatchObject({
      type: "OUT",
      use_case: "Evening intake kits",
      location_id: "fac_alpha",
      items: [{ id: "item_blankets", quantity_change: 1 }],
    });
  });

  it("enforces propose -> review/edit -> confirm for Vision AI without silent writes (DEC-08)", async () => {
    Object.defineProperty(navigator, "mediaDevices", {
      value: {
        getUserMedia: vi.fn().mockResolvedValue({
          getTracks: () => [{ stop: vi.fn() }],
        }),
      },
      configurable: true,
      writable: true,
    });

    const txBodies: Array<Record<string, unknown>> = [];
    vi.stubGlobal(
      "fetch",
      createBaseFetchMock((url, init) => {
        if (url === "/api/inventory/vision" && init?.method === "POST") {
          return jsonResponse({
            status: "proposal",
            requires_confirmation: true,
            location_id: "fac_alpha",
            recognized: [
              {
                name: "Wool Blankets",
                qty: 3,
                item_id: "item_blankets",
                current_quantity: 4,
                unit: "each",
                matched: true,
              },
            ],
            unknown: [],
          });
        }
        if (url === "/api/inventory/transaction" && init?.method === "POST") {
          txBodies.push(JSON.parse(String(init.body)));
          return jsonResponse({ success: true, id: "tx_confirmed_1" });
        }
        return null;
      })
    );

    render(<InventorySystem />);
    expect(await screen.findByText("Wool Blankets")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: /Pile Scan/i }));
    await waitFor(() =>
      expect(screen.getByRole("button", { name: /Capture pile photo/i })).toBeInTheDocument()
    );
    fireEvent.click(screen.getByRole("button", { name: /Capture pile photo/i }));

    expect(
      await screen.findByRole("heading", { name: /Review AI Scan Proposal/i })
    ).toBeInTheDocument();
    // Strictly propose-only until confirmed
    expect(txBodies).toHaveLength(0);

    // Edit proposed quantity from 3 -> 2 (controlled input)
    const qtyInput = screen.getByLabelText(/Quantity for Wool Blankets/i);
    fireEvent.change(qtyInput, { target: { value: "2" } });
    fireEvent.change(screen.getByPlaceholderText(/Describe facility use/i), {
      target: { value: "Dorm B distribution" },
    });

    fireEvent.click(screen.getByRole("button", { name: /Confirm & Commit/i }));

    await waitFor(() => expect(txBodies).toHaveLength(1));
    expect(txBodies[0]).toMatchObject({
      type: "OUT",
      use_case: "Dorm B distribution",
      items: [{ id: "item_blankets", quantity_change: 2 }],
    });
  });

  it("surfaces 409 INSUFFICIENT_STOCK clearly with live stock refresh and supports facility selector scoping", async () => {
    const requestedUrls: string[] = [];
    let currentBlanketQty = 4;

    const fetchMock = createBaseFetchMock((url, init) => {
      requestedUrls.push(url);
      if (url === "/api/inventory/transaction" && init?.method === "POST") {
        currentBlanketQty = 2; // Another user withdrew 2 concurrently
        return jsonResponse(
          {
            error: 'Insufficient stock for "Wool Blankets": requested 5, available 2.',
            code: "INSUFFICIENT_STOCK",
            details: {
              item_id: "item_blankets",
              item_name: "Wool Blankets",
              requested: 5,
              available: 2,
              unit: "each",
            },
          },
          409
        );
      }
      if (url.startsWith("/api/inventory") && !url.includes("transactions")) {
        return jsonResponse(
          SAMPLE_ITEMS.map((item) =>
            item.id === "item_blankets" ? { ...item, quantity: currentBlanketQty } : item
          )
        );
      }
      return null;
    });
    vi.stubGlobal("fetch", fetchMock);

    render(<InventorySystem />);
    expect(await screen.findByText("Wool Blankets")).toBeInTheDocument();

    // Open single-item Check Out modal for Wool Blankets
    fireEvent.click(screen.getByRole("button", { name: /Check out Wool Blankets/i }));
    const qtyInput = screen.getByLabelText(/Adjustment quantity/i);
    fireEvent.change(qtyInput, { target: { value: "5" } });
    fireEvent.change(screen.getByPlaceholderText(/Describe facility use/i), {
      target: { value: "Floor restock" },
    });
    fireEvent.click(screen.getByRole("button", { name: /Confirm Checkout/i }));

    // Structured 409 INSUFFICIENT_STOCK error appears visibly inside modal
    const alertBanner = await screen.findByRole("alert");
    expect(alertBanner).toHaveTextContent(/Insufficient stock/i);
    expect(alertBanner).toHaveTextContent(/available 2/i);

    // Close modal and switch facility -> refetches scoped to fac_beta with Bearer token
    fireEvent.click(screen.getByRole("button", { name: /Close stock movement modal/i }));
    const facilitySelect = screen.getByLabelText("Facility");
    fireEvent.change(facilitySelect, { target: { value: "fac_beta" } });

    await waitFor(() => {
      expect(requestedUrls).toContain("/api/inventory?location_id=fac_beta");
      expect(requestedUrls).toContain("/api/inventory/transactions?location_id=fac_beta");
    });

    // Verify Bearer token header was attached by apiFetch
    const lastCall = fetchMock.mock.calls[fetchMock.mock.calls.length - 1];
    const headers = new Headers((lastCall?.[1] as RequestInit | undefined)?.headers);
    expect(headers.get("Authorization")).toBe("Bearer test_clerk_token");
  });
});
