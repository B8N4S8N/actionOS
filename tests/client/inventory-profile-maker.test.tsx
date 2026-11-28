// @vitest-environment jsdom
import React from "react";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("html5-qrcode", () => ({
  Html5Qrcode: class MockHtml5Qrcode {
    start = vi.fn().mockResolvedValue(undefined);
    stop = vi.fn().mockResolvedValue(undefined);
    clear = vi.fn();
  },
}));

import InventorySystem from "../../src/components/InventorySystem";
import { clearAuthTokenProvider, setAuthTokenProvider } from "../../src/lib/api";

const SAMPLE_LOCATIONS = [
  { id: "fac_alpha", name: "Alpha Shelter", type: "Shelter" },
];

const INITIAL_ITEMS = [
  {
    id: "item_water",
    location_id: "fac_alpha",
    location_name: "Alpha Shelter",
    category: "Food",
    item_name: "Purified Drinking Water",
    brand: "Kirkland Signature",
    sku_upc: "096619756803",
    unit_size: "40-pack / 16.9 oz bottles",
    storage_notes: "Store off floor in cool dry area",
    tags: ["hydration", "beverage"],
    quantity: 6,
    unit: "cases",
    low_stock_limit: 5,
    is_low_stock: false,
    qr_data: "096619756803",
  },
];

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

describe("DEC-16 AI Product Profile Maker UI (InventorySystem + ProductProfileReview)", () => {
  const originalMediaDevices = navigator.mediaDevices;
  const originalGetContext = HTMLCanvasElement.prototype.getContext;
  const originalToDataURL = HTMLCanvasElement.prototype.toDataURL;

  beforeEach(() => {
    setAuthTokenProvider(async () => "test_clerk_token");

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
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  function createFetchMock(
    itemsRef: { current: typeof INITIAL_ITEMS },
    overrides?: (url: string, init?: RequestInit) => Response | null
  ) {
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
        return jsonResponse(itemsRef.current);
      }
      if (url.startsWith("/api/clients")) {
        return jsonResponse([]);
      }
      return jsonResponse({ error: "Not mocked" }, 404);
    });
  }

  it("deterministically cleans up MediaStream tracks on mode switch (camera -> upload), modal close, and unmount", async () => {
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

    const itemsRef = { current: [...INITIAL_ITEMS] };
    vi.stubGlobal("fetch", createFetchMock(itemsRef));

    const { unmount } = render(<InventorySystem />);
    expect(await screen.findByText("Purified Drinking Water")).toBeInTheDocument();

    // Rich profile metadata renders cleanly on inventory cards
    expect(screen.getByText(/Kirkland Signature/i)).toBeInTheDocument();
    expect(screen.getByText(/40-pack \/ 16\.9 oz bottles/i)).toBeInTheDocument();
    expect(screen.getByText(/SKU: 096619756803/i)).toBeInTheDocument();
    expect(screen.getByText(/#hydration/i)).toBeInTheDocument();

    // 1. Open AI Profile Maker -> starts camera
    fireEvent.click(screen.getByRole("button", { name: /AI Profile Maker/i }));
    await waitFor(() => expect(getUserMedia).toHaveBeenCalledTimes(1));

    // 2. Switch to Upload Photo mode -> stops live camera tracks immediately
    fireEvent.click(screen.getByRole("button", { name: /Upload Photo/i }));
    expect(trackStop).toHaveBeenCalledTimes(1);

    // 3. Switch back to Live Camera -> starts camera again; closing modal stops tracks
    fireEvent.click(screen.getByRole("button", { name: /Live Camera/i }));
    await waitFor(() => expect(getUserMedia).toHaveBeenCalledTimes(2));
    fireEvent.click(screen.getByRole("button", { name: /Close AI profile maker/i }));
    expect(trackStop).toHaveBeenCalledTimes(2);

    // 4. Re-open AI Profile Maker and unmount -> stops tracks on unmount
    fireEvent.click(screen.getByRole("button", { name: /AI Profile Maker/i }));
    await waitFor(() => expect(getUserMedia).toHaveBeenCalledTimes(3));
    unmount();
    expect(trackStop).toHaveBeenCalledTimes(3);
  });

  it("synthesizes editable Product Profile Cards, allows editing fields and removing false detections before committing (DEC-08, DEC-16)", async () => {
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

    const itemsRef = { current: [...INITIAL_ITEMS] };
    const commitPayloads: Array<Record<string, unknown>> = [];

    vi.stubGlobal(
      "fetch",
      createFetchMock(itemsRef, (url, init) => {
        if (url === "/api/inventory/profile/propose" && init?.method === "POST") {
          return jsonResponse({
            status: "proposal",
            requires_confirmation: true,
            facility_id: "fac_alpha",
            pipeline: {
              stages_completed: ["vision_extraction", "profile_enrichment_dedup"],
              detected_count: 2,
              matched_existing_count: 1,
              new_profile_count: 1,
              scene_summary: "Detected nitrile gloves and bottled water cases.",
            },
            profiles: [
              {
                temp_id: "p_new_gloves",
                action: "create_new",
                match_status: "new_product",
                matched_item_id: null,
                matched_item_name: null,
                matched_current_quantity: null,
                match_reason: null,
                name: "Nitrile Exam Gloves",
                brand: "Medline",
                category: "Medical",
                sku_upc: "080196722344",
                unit: "boxes",
                unit_size: "100-count box",
                suggested_min_threshold: 6,
                storage_notes: "Keep dry, ambient temp",
                description: "Powder-free gloves",
                tags: ["ppe", "gloves"],
                estimated_quantity: 3,
                confidence: "high",
                agent_reasoning: "Identified Medline label and 100-count box markings.",
              },
              {
                temp_id: "p_false_positive",
                action: "create_new",
                match_status: "new_product",
                matched_item_id: null,
                matched_item_name: null,
                matched_current_quantity: null,
                match_reason: null,
                name: "Background Cardboard Box",
                brand: "",
                category: "Facility",
                sku_upc: "",
                unit: "pcs",
                unit_size: "",
                suggested_min_threshold: 5,
                storage_notes: "",
                description: "False positive background object",
                tags: [],
                estimated_quantity: 1,
                confidence: "low",
                agent_reasoning: "Low-confidence background box.",
              },
            ],
          });
        }
        if (url === "/api/inventory/profile/commit" && init?.method === "POST") {
          commitPayloads.push(JSON.parse(String(init.body)));
          return jsonResponse({
            success: true,
            created_count: 1,
            restocked_count: 0,
            items: [],
          });
        }
        return null;
      })
    );

    render(<InventorySystem />);
    expect(await screen.findByText("Purified Drinking Water")).toBeInTheDocument();

    // Open AI Profile Maker and capture photo
    fireEvent.click(screen.getByRole("button", { name: /AI Profile Maker/i }));
    await waitFor(() =>
      expect(screen.getByRole("button", { name: /Capture product photo/i })).toBeInTheDocument()
    );
    fireEvent.click(screen.getByRole("button", { name: /Capture product photo/i }));

    // Review modal appears with both proposed cards & agent reasoning; ZERO commits yet
    expect(
      await screen.findByRole("heading", { name: /Review & Edit Proposed Product Profiles/i })
    ).toBeInTheDocument();
    expect(screen.getByText(/Identified Medline label/i)).toBeInTheDocument();
    expect(commitPayloads).toHaveLength(0);
    expect(trackStop).toHaveBeenCalled();

    // Remove the false positive second card
    fireEvent.click(
      screen.getByRole("button", { name: /Remove profile Background Cardboard Box/i })
    );
    expect(screen.queryByDisplayValue("Background Cardboard Box")).not.toBeInTheDocument();

    // Edit synthesized fields on the remaining card before committing
    fireEvent.change(screen.getByLabelText("Product Name 1"), {
      target: { value: "Nitrile Exam Gloves (Large)" },
    });
    fireEvent.change(screen.getByLabelText("Quantity 1"), {
      target: { value: "5" },
    });
    fireEvent.change(screen.getByLabelText("Storage Notes 1"), {
      target: { value: "Keep sealed in intake supply closet" },
    });
    fireEvent.change(screen.getByLabelText("Tags 1"), {
      target: { value: "ppe, gloves, intake" },
    });

    // Confirm & Save Profiles -> commits edited payload
    fireEvent.click(screen.getByRole("button", { name: /Confirm & Save Profiles/i }));

    await waitFor(() => expect(commitPayloads).toHaveLength(1));
    expect(commitPayloads[0]).toMatchObject({
      facility_id: "fac_alpha",
      source: "ai_camera",
      profiles: [
        expect.objectContaining({
          action: "create_new",
          name: "Nitrile Exam Gloves (Large)",
          brand: "Medline",
          category: "Medical",
          sku_upc: "080196722344",
          unit: "boxes",
          unit_size: "100-count box",
          suggested_min_threshold: 6,
          storage_notes: "Keep sealed in intake supply closet",
          tags: ["ppe", "gloves", "intake"],
          quantity: 5,
        }),
      ],
    });
  });

  it("degrades gracefully to manual Product Profile creation when /api/inventory/profile/propose returns 503 AI_UNAVAILABLE", async () => {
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

    const itemsRef = { current: [...INITIAL_ITEMS] };
    const commitPayloads: Array<Record<string, unknown>> = [];

    vi.stubGlobal(
      "fetch",
      createFetchMock(itemsRef, (url, init) => {
        if (url === "/api/inventory/profile/propose" && init?.method === "POST") {
          return jsonResponse(
            {
              error: "AI Product Profile Maker is not configured (GEMINI_API_KEY is unset).",
              code: "AI_UNAVAILABLE",
              manualFallbackAllowed: true,
              fallback: "manual",
              facility_id: "fac_alpha",
              draft_profiles: [
                {
                  temp_id: "draft_1",
                  action: "create_new",
                  match_status: "new_product",
                  matched_item_id: null,
                  matched_item_name: null,
                  matched_current_quantity: null,
                  match_reason: null,
                  name: "",
                  brand: "",
                  category: "Facility",
                  sku_upc: "123456789012",
                  unit: "pcs",
                  unit_size: "",
                  suggested_min_threshold: 10,
                  storage_notes: "",
                  description: "",
                  tags: [],
                  estimated_quantity: 1,
                  confidence: "low",
                  agent_reasoning: "Pre-seeded manual product profile draft.",
                },
              ],
            },
            503
          );
        }
        if (url === "/api/inventory/profile/commit" && init?.method === "POST") {
          commitPayloads.push(JSON.parse(String(init.body)));
          return jsonResponse({
            success: true,
            created_count: 1,
            restocked_count: 0,
            items: [],
          });
        }
        return null;
      })
    );

    render(<InventorySystem />);
    expect(await screen.findByText("Purified Drinking Water")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: /AI Profile Maker/i }));
    await waitFor(() =>
      expect(screen.getByRole("button", { name: /Capture product photo/i })).toBeInTheDocument()
    );

    // Provide barcode context then capture
    fireEvent.change(screen.getByLabelText(/Barcode \/ UPC/i), {
      target: { value: "123456789012" },
    });
    fireEvent.click(screen.getByRole("button", { name: /Capture product photo/i }));

    // Graceful fallback to Manual Product Profile Builder with pre-seeded SKU/UPC
    expect(
      await screen.findByRole("heading", { name: /Complete Product Profile Manually/i })
    ).toBeInTheDocument();
    expect(screen.getByRole("alert")).toHaveTextContent(/AI unavailable/i);
    expect(screen.getByLabelText("SKU/UPC 1")).toHaveValue("123456789012");
    expect(trackStop).toHaveBeenCalled();

    // Staff finishes manual profile and commits cleanly
    fireEvent.change(screen.getByLabelText("Product Name 1"), {
      target: { value: "Thermal Emergency Blankets" },
    });
    fireEvent.change(screen.getByLabelText("Brand 1"), {
      target: { value: "RescueTech" },
    });
    fireEvent.change(screen.getByLabelText("Quantity 1"), {
      target: { value: "20" },
    });

    fireEvent.click(screen.getByRole("button", { name: /Confirm & Save Profiles/i }));

    await waitFor(() => expect(commitPayloads).toHaveLength(1));
    expect(commitPayloads[0]).toMatchObject({
      facility_id: "fac_alpha",
      source: "manual",
      profiles: [
        expect.objectContaining({
          action: "create_new",
          name: "Thermal Emergency Blankets",
          brand: "RescueTech",
          sku_upc: "123456789012",
          quantity: 20,
        }),
      ],
    });
  });
});
