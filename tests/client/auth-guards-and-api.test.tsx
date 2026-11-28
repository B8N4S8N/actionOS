// @vitest-environment jsdom
import React from "react";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const clerkMockState = vi.hoisted(() => ({
  isLoaded: true,
  isSignedIn: true,
  sessionId: "sess_guard_123" as string | null,
  user: {
    id: "user_guard_123",
    firstName: "Alex",
    lastName: "Staff",
    primaryEmailAddress: { emailAddress: "alex@example.org" },
  } as null | {
    id: string;
    firstName: string | null;
    lastName: string | null;
    primaryEmailAddress: { emailAddress: string } | null;
  },
  getToken: vi.fn(async () => "clerk_jwt_token_xyz"),
  signOut: vi.fn(async () => undefined),
}));

vi.mock("@clerk/clerk-react", () => ({
  useUser: () => ({
    isLoaded: clerkMockState.isLoaded,
    isSignedIn: clerkMockState.isSignedIn,
    user: clerkMockState.user,
  }),
  useAuth: () => ({
    isSignedIn: clerkMockState.isSignedIn,
    getToken: clerkMockState.getToken,
    sessionId: clerkMockState.sessionId,
    signOut: clerkMockState.signOut,
  }),
  SignedIn: ({ children }: { children: React.ReactNode }) =>
    clerkMockState.isSignedIn ? <>{children}</> : null,
  SignedOut: ({ children }: { children: React.ReactNode }) =>
    !clerkMockState.isSignedIn ? <>{children}</> : null,
}));

import { AuthProvider } from "../../src/contexts/AuthContext";
import ProtectedRoute from "../../src/components/ProtectedRoute";
import RoleRouter from "../../src/components/RoleRouter";
import {
  apiFetch,
  clearAuthTokenProvider,
  setActiveOrganizationId,
  setAuthTokenProvider,
} from "../../src/lib/api";

describe("Frontend authenticated fetch (apiFetch) and ProtectedRoute guards", () => {
  beforeEach(() => {
    clerkMockState.isLoaded = true;
    clerkMockState.isSignedIn = true;
    clerkMockState.sessionId = "sess_guard_123";
    clerkMockState.user = {
      id: "user_guard_123",
      firstName: "Alex",
      lastName: "Staff",
      primaryEmailAddress: { emailAddress: "alex@example.org" },
    };
    clerkMockState.getToken.mockReset().mockResolvedValue("clerk_jwt_token_xyz");
    clerkMockState.signOut.mockReset().mockResolvedValue(undefined);
    clearAuthTokenProvider();
    setActiveOrganizationId(null);
  });

  afterEach(() => {
    clearAuthTokenProvider();
    setActiveOrganizationId(null);
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("attaches Authorization Bearer token and X-Organization-Id via apiFetch", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue(new Response(JSON.stringify({ ok: true }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    setAuthTokenProvider(async () => "session_tok_999");
    setActiveOrganizationId("00000000-0000-4000-8000-000000000001");

    await apiFetch("/api/clients");

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("/api/clients");
    const headers = new Headers(init.headers);
    expect(headers.get("Authorization")).toBe("Bearer session_tok_999");
    expect(headers.get("X-Organization-Id")).toBe("00000000-0000-4000-8000-000000000001");
  });

  it("sends Authorization Bearer token and empty body on RoleRouter /api/auth/sync (never trusts body email/id)", async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          id: "user_guard_123",
          organization_id: "00000000-0000-4000-8000-000000000001",
          roles: ["case_manager"],
          capabilities: ["client:read", "client:write"],
          access: [{ role_id: "case_manager", role_name: "Case Manager", location_id: "loc1" }],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      )
    );
    vi.stubGlobal("fetch", fetchMock);

    render(
      <MemoryRouter initialEntries={["/router"]}>
        <Routes>
          <Route path="/router" element={<RoleRouter />} />
          <Route path="/dashboard" element={<div>Unified Staff Dashboard Loaded</div>} />
        </Routes>
      </MemoryRouter>
    );

    expect(await screen.findByText("Unified Staff Dashboard Loaded")).toBeInTheDocument();

    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("/api/auth/sync");
    const headers = new Headers(init.headers);
    expect(headers.get("Authorization")).toBe("Bearer clerk_jwt_token_xyz");
    expect(JSON.parse(String(init.body))).toEqual({});
  });

  it("redirects signed-out users to /sign-in on protected routes", async () => {
    clerkMockState.isSignedIn = false;
    clerkMockState.user = null;
    clerkMockState.sessionId = null;
    vi.stubGlobal("fetch", vi.fn());

    render(
      <AuthProvider>
        <MemoryRouter initialEntries={["/admin"]}>
          <Routes>
            <Route path="/sign-in" element={<div>Sign In Screen</div>} />
            <Route
              path="/admin"
              element={
                <ProtectedRoute staffOnly requiredCapabilities={["users:read"]}>
                  <div>Secret Admin Area</div>
                </ProtectedRoute>
              }
            />
          </Routes>
        </MemoryRouter>
      </AuthProvider>
    );

    expect(await screen.findByText("Sign In Screen")).toBeInTheDocument();
    expect(screen.queryByText("Secret Admin Area")).not.toBeInTheDocument();
  });

  it("shows Workspace Access Required with Sign Out recovery when user is unprovisioned", async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          error: "Your account is not authorized for this workspace yet.",
          code: "ACCESS_NOT_PROVISIONED",
          needsOnboarding: true,
        }),
        { status: 403, headers: { "Content-Type": "application/json" } }
      )
    );
    vi.stubGlobal("fetch", fetchMock);

    render(
      <AuthProvider>
        <MemoryRouter initialEntries={["/dashboard"]}>
          <Routes>
            <Route path="/" element={<div>Landing Home</div>} />
            <Route
              path="/dashboard"
              element={
                <ProtectedRoute staffOnly>
                  <div>Staff Dashboard</div>
                </ProtectedRoute>
              }
            />
          </Routes>
        </MemoryRouter>
      </AuthProvider>
    );

    expect(await screen.findByRole("heading", { name: "Workspace Access Required" })).toBeInTheDocument();
    expect(screen.queryByText("Staff Dashboard")).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: /Sign Out \/ Switch Account/i }));
    await waitFor(() => {
      expect(clerkMockState.signOut).toHaveBeenCalledWith({ redirectUrl: "/" });
    });
  });

  it("blocks resident accounts from staffOnly routes while allowing staff with matching capabilities", async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          user_id: "user_guard_123",
          organization_id: "00000000-0000-4000-8000-000000000001",
          site_id: "loc1",
          facility_ids: ["loc1"],
          role_id: "resident",
          role: "Resident",
          roles: ["resident"],
          capabilities: ["resident:self"],
          access: [{ role_id: "resident", role_name: "Resident", location_id: "loc1" }],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      )
    );
    vi.stubGlobal("fetch", fetchMock);

    render(
      <AuthProvider>
        <MemoryRouter initialEntries={["/admin"]}>
          <Routes>
            <Route path="/client" element={<div>Resident Portal</div>} />
            <Route
              path="/admin"
              element={
                <ProtectedRoute staffOnly anyCapability={["users:read"]}>
                  <div>Secret Admin Area</div>
                </ProtectedRoute>
              }
            />
          </Routes>
        </MemoryRouter>
      </AuthProvider>
    );

    expect(await screen.findByRole("heading", { name: "Access Restricted" })).toBeInTheDocument();
    expect(screen.queryByText("Secret Admin Area")).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: /Go to Resident Portal/i }));
    expect(await screen.findByText("Resident Portal")).toBeInTheDocument();
  });

  it("renders protected staff route when user is provisioned with required capability", async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          user_id: "user_guard_123",
          organization_id: "00000000-0000-4000-8000-000000000001",
          site_id: "loc1",
          facility_ids: ["loc1"],
          role_id: "admin",
          role: "Super Admin",
          roles: ["admin"],
          capabilities: ["users:read", "users:write", "facility:read", "facility:write", "audit:read"],
          access: [{ role_id: "admin", role_name: "Super Admin", location_id: "loc1" }],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      )
    );
    vi.stubGlobal("fetch", fetchMock);

    render(
      <AuthProvider>
        <MemoryRouter initialEntries={["/admin"]}>
          <Routes>
            <Route
              path="/admin"
              element={
                <ProtectedRoute staffOnly requiredCapabilities={["users:read"]}>
                  <div>Secret Admin Area</div>
                </ProtectedRoute>
              }
            />
          </Routes>
        </MemoryRouter>
      </AuthProvider>
    );

    expect(await screen.findByText("Secret Admin Area")).toBeInTheDocument();
    // Verify AuthProvider sent Bearer token to /api/auth/user-data without ?clerk_id=
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("/api/auth/user-data");
    const headers = new Headers(init.headers);
    expect(headers.get("Authorization")).toBe("Bearer clerk_jwt_token_xyz");
  });
});
