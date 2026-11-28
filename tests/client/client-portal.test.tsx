// @vitest-environment jsdom
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import ClientPortal from "../../src/pages/ClientPortal";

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

function createProfile(overrides: Record<string, unknown> = {}) {
  return {
    user: { id: "user_res_a1", firstName: "Elena", lastName: "Rivera" },
    organization: { id: "org-a", name: "Harbor Community Services" },
    facility: {
      id: "fac-a1",
      name: "Harbor North Center",
      address: "410 Oak Ave",
      type: "Shelter",
    },
    language: "en",
    counts: {
      requests: {
        total: 0,
        active: 0,
        submitted: 0,
        in_review: 0,
        scheduled: 0,
        completed: 0,
      },
      messages: 0,
      documents: 0,
    },
    capabilities: {
      storageConfigured: false,
      phiUploadsEnabled: false,
      maxFileSizeBytes: 10 * 1024 * 1024,
      allowedMimeTypes: ["application/pdf", "image/jpeg", "image/png", "image/webp"],
    },
    ...overrides,
  };
}

describe("WS-3B ClientPortal UI", () => {
  beforeEach(() => {
    apiFetchMock.mockReset();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("renders tenant branding from /api/portal/me, supports bilingual toggle, and contains zero prototype banners or staff controls", async () => {
    apiFetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url === "/api/portal/me" && init?.method === "PATCH") {
        return jsonResponse({ language: "es" });
      }
      if (url === "/api/portal/me") return jsonResponse(createProfile());
      if (url === "/api/portal/requests") return jsonResponse({ requests: [] });
      if (url === "/api/portal/messages") return jsonResponse({ messages: [] });
      if (url === "/api/portal/documents") {
        return jsonResponse({
          documents: [],
          storageConfigured: false,
          phiUploadsEnabled: false,
        });
      }
      return jsonResponse({ error: "Not found" }, 404);
    });

    render(<ClientPortal />);

    expect(await screen.findByText("Harbor Community Services")).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Resident Portal" })).toBeInTheDocument();
    expect(screen.getByText("Harbor North Center")).toBeInTheDocument();

    // No Wave 0 prototype banner, no hardcoded ARCHES/MWVCAA branding, no staff controls
    expect(screen.queryByText(/Prototype \/ Demo View/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/ARCHES|MWVCAA/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/SOS/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/Quick Action/i)).not.toBeInTheDocument();

    // Toggle language from English to Spanish
    const langSelect = screen.getByLabelText(/Portal Language/i);
    fireEvent.change(langSelect, { target: { value: "es" } });

    expect(
      await screen.findByRole("heading", { name: "Portal de Residentes" })
    ).toBeInTheDocument();
    expect(screen.getByText(/Bienvenido, Elena/i)).toBeInTheDocument();

    await waitFor(() => {
      expect(apiFetchMock).toHaveBeenCalledWith(
        "/api/portal/me",
        expect.objectContaining({
          method: "PATCH",
          body: JSON.stringify({ language: "es" }),
        })
      );
    });
  });

  it("submits real service requests and care team messages via apiFetch and renders persisted records", async () => {
    const storedRequests: Array<Record<string, unknown>> = [];
    const storedMessages: Array<Record<string, unknown>> = [];

    apiFetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      const method = init?.method ?? "GET";
      if (url === "/api/portal/me") {
        return jsonResponse(
          createProfile({
            counts: {
              requests: {
                total: storedRequests.length,
                active: storedRequests.length,
                submitted: storedRequests.length,
                in_review: 0,
                scheduled: 0,
                completed: 0,
              },
              messages: storedMessages.length,
              documents: 0,
            },
          })
        );
      }
      if (url === "/api/portal/requests" && method === "GET") {
        return jsonResponse({ requests: storedRequests });
      }
      if (url === "/api/portal/requests" && method === "POST") {
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        const created = {
          id: "req-1",
          ...body,
          status: "submitted",
          created_at: new Date().toISOString(),
        };
        storedRequests.unshift(created);
        return jsonResponse({ request: created }, 201);
      }
      if (url === "/api/portal/messages" && method === "GET") {
        return jsonResponse({ messages: storedMessages });
      }
      if (url === "/api/portal/messages" && method === "POST") {
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        const created = {
          id: "msg-1",
          sender_type: "resident",
          ...body,
          created_at: new Date().toISOString(),
        };
        storedMessages.unshift(created);
        return jsonResponse({ message: created }, 201);
      }
      if (url === "/api/portal/documents") {
        return jsonResponse({
          documents: [],
          storageConfigured: false,
          phiUploadsEnabled: false,
        });
      }
      return jsonResponse({ error: "Not found" }, 404);
    });

    render(<ClientPortal />);

    await screen.findByText("Harbor Community Services");

    // Open and submit a service request
    fireEvent.click(screen.getAllByText(/Submit a Request/i)[0]);
    fireEvent.change(screen.getByLabelText(/Request Category/i), {
      target: { value: "maintenance" },
    });
    fireEvent.change(screen.getByLabelText(/Short Title/i), {
      target: { value: "Sink leak in unit 4B" },
    });
    fireEvent.change(screen.getByLabelText(/Details/i), {
      target: { value: "Slow drip under the bathroom sink." },
    });
    fireEvent.click(screen.getByRole("button", { name: /^Submit Request$/i }));

    expect(await screen.findByText("Your request was submitted.")).toBeInTheDocument();
    expect(await screen.findByText("Sink leak in unit 4B")).toBeInTheDocument();

    // Open and send a care team message
    fireEvent.click(screen.getByText(/Care Team Messages/i));
    fireEvent.change(screen.getByLabelText(/Subject/i), {
      target: { value: "Maintenance follow-up" },
    });
    fireEvent.change(screen.getByLabelText(/^Message$/i), {
      target: { value: "I am available after 3 PM for the repair." },
    });
    fireEvent.click(screen.getByRole("button", { name: /^Send Message$/i }));

    expect(
      await screen.findByText("Your message was sent to your care team.")
    ).toBeInTheDocument();
    expect(
      await screen.findByText("I am available after 3 PM for the repair.")
    ).toBeInTheDocument();
  });

  it("displays truthful error alerts for failed loads, unconfigured storage (503), and disabled PHI uploads (403)", async () => {
    // Part 1: Failed initial load renders error alert with Retry button
    apiFetchMock
      .mockResolvedValueOnce(jsonResponse({ error: "Portal profile unavailable" }, 500))
      .mockResolvedValueOnce(jsonResponse({ requests: [] }))
      .mockResolvedValueOnce(jsonResponse({ messages: [] }))
      .mockResolvedValueOnce(jsonResponse({ documents: [] }));

    render(<ClientPortal />);

    const loadAlert = await screen.findByRole("alert");
    expect(loadAlert).toHaveTextContent(/Portal profile unavailable/i);

    // Part 2: Retry succeeds, then test truthful 503 STORAGE_NOT_CONFIGURED and 403 PHI_NOT_ENABLED
    apiFetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url === "/api/portal/me") return jsonResponse(createProfile());
      if (url === "/api/portal/requests") return jsonResponse({ requests: [] });
      if (url === "/api/portal/messages") return jsonResponse({ messages: [] });
      if (url === "/api/portal/documents") {
        return jsonResponse({
          documents: [],
          storageConfigured: false,
          phiUploadsEnabled: false,
        });
      }
      if (url === "/api/portal/documents/upload-url" && init?.method === "POST") {
        const body = JSON.parse(String(init.body ?? "{}")) as { category?: string };
        if (body.category === "medical_record") {
          return jsonResponse(
            { error: "PHI uploads disabled", code: "PHI_NOT_ENABLED" },
            403
          );
        }
        return jsonResponse(
          { error: "Storage not configured", code: "STORAGE_NOT_CONFIGURED" },
          503
        );
      }
      return jsonResponse({ error: "Not found" }, 404);
    });

    fireEvent.click(screen.getByRole("button", { name: /^Retry$/i }));
    await screen.findByText("Harbor Community Services");

    // Open Document Upload modal
    fireEvent.click(screen.getByText(/Document Locker/i));
    const fileInput = screen.getByLabelText(/Select File/i) as HTMLInputElement;
    const samplePdf = new File(["%PDF-1.4"], "residency.pdf", {
      type: "application/pdf",
    });
    fireEvent.change(fileInput, { target: { files: [samplePdf] } });
    fireEvent.click(screen.getByRole("button", { name: /^Upload Document$/i }));

    expect(await screen.findByRole("alert")).toHaveTextContent(
      /Private document storage is not configured/i
    );

    // Switch to clinical/PHI category and attempt upload -> truthful 403 PHI message
    fireEvent.change(screen.getByLabelText(/Document Category/i), {
      target: { value: "medical_record" },
    });
    fireEvent.click(screen.getByRole("button", { name: /^Upload Document$/i }));

    expect(await screen.findByRole("alert")).toHaveTextContent(
      /Clinical and medical \(PHI\) document uploads are disabled/i
    );
  });

  it("completes the private signed upload flow (upload-url -> PUT binary -> register metadata) when storage is configured", async () => {
    const storedDocs: Array<Record<string, unknown>> = [];
    const globalFetchMock = vi
      .fn()
      .mockResolvedValue(new Response(null, { status: 200 }));
    vi.stubGlobal("fetch", globalFetchMock);

    apiFetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      const method = init?.method ?? "GET";
      if (url === "/api/portal/me") {
        return jsonResponse(
          createProfile({
            counts: {
              requests: {
                total: 0,
                active: 0,
                submitted: 0,
                in_review: 0,
                scheduled: 0,
                completed: 0,
              },
              messages: 0,
              documents: storedDocs.length,
            },
            capabilities: {
              storageConfigured: true,
              phiUploadsEnabled: false,
              maxFileSizeBytes: 10 * 1024 * 1024,
              allowedMimeTypes: ["application/pdf", "image/jpeg", "image/png", "image/webp"],
            },
          })
        );
      }
      if (url === "/api/portal/requests") return jsonResponse({ requests: [] });
      if (url === "/api/portal/messages") return jsonResponse({ messages: [] });
      if (url === "/api/portal/documents" && method === "GET") {
        return jsonResponse({
          documents: storedDocs,
          storageConfigured: true,
          phiUploadsEnabled: false,
        });
      }
      if (url === "/api/portal/documents/upload-url" && method === "POST") {
        return jsonResponse({
          uploadUrl: "https://storage.example.test/signed-put?token=abc",
          storageKey: "org/org-a/user/user_res_a1/11111111-1111-4111-8111-111111111111.pdf",
          bucket: "portal-private-docs",
          method: "PUT",
          headers: { "Content-Type": "application/pdf" },
        });
      }
      if (url === "/api/portal/documents" && method === "POST") {
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        const created = {
          id: "doc-1",
          ...body,
          contains_phi: false,
          upload_status: "uploaded",
          created_at: new Date().toISOString(),
        };
        storedDocs.unshift(created);
        return jsonResponse({ document: created }, 201);
      }
      return jsonResponse({ error: "Not found" }, 404);
    });

    render(<ClientPortal />);

    await screen.findByText("Private Storage Ready");
    fireEvent.click(screen.getByText(/Document Locker/i));

    const fileInput = screen.getByLabelText(/Select File/i) as HTMLInputElement;
    const pdfFile = new File(["%PDF-1.4 content"], "lease-proof.pdf", {
      type: "application/pdf",
    });
    fireEvent.change(fileInput, { target: { files: [pdfFile] } });
    fireEvent.change(screen.getByLabelText(/Notes/i), {
      target: { value: "Current month proof" },
    });
    fireEvent.click(screen.getByRole("button", { name: /^Upload Document$/i }));

    expect(
      await screen.findByText("Your document was uploaded securely.")
    ).toBeInTheDocument();
    expect(await screen.findByText("lease-proof.pdf")).toBeInTheDocument();
    expect(globalFetchMock).toHaveBeenCalledWith(
      "https://storage.example.test/signed-put?token=abc",
      expect.objectContaining({
        method: "PUT",
        headers: { "Content-Type": "application/pdf" },
        body: pdfFile,
      })
    );
  });
});
