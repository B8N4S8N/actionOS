// @vitest-environment jsdom
import React from "react";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const clerkMockState = vi.hoisted(() => ({
  isLoaded: true,
  isSignedIn: true,
  sessionId: "sess_test_123" as string | null,
  user: {
    id: "user_new_founder",
    firstName: "Avery",
    lastName: "Founder",
    primaryEmailAddress: { emailAddress: "founder@hopeharbor.org" },
  } as null | {
    id: string;
    firstName: string | null;
    lastName: string | null;
    primaryEmailAddress: { emailAddress: string } | null;
  },
  getToken: vi.fn(async () => "tok_test_123"),
  signOut: vi.fn(async () => undefined),
}));

vi.mock("@clerk/clerk-react", () => ({
  useUser: () => ({
    isLoaded: clerkMockState.isLoaded,
    isSignedIn: clerkMockState.isSignedIn,
    user: clerkMockState.user,
  }),
  useAuth: () => ({
    isLoaded: clerkMockState.isLoaded,
    isSignedIn: clerkMockState.isSignedIn,
    getToken: clerkMockState.getToken,
    sessionId: clerkMockState.sessionId,
    signOut: clerkMockState.signOut,
  }),
  SignUp: ({ forceRedirectUrl }: { forceRedirectUrl?: string }) => (
    <div data-testid="clerk-signup" data-redirect={forceRedirectUrl}>
      Clerk SignUp Widget
    </div>
  ),
  SignIn: ({ forceRedirectUrl }: { forceRedirectUrl?: string }) => (
    <div data-testid="clerk-signin" data-redirect={forceRedirectUrl}>
      Clerk SignIn Widget
    </div>
  ),
}));

import OnboardingWizard from "../../src/pages/OnboardingWizard";
import AcceptInvite, {
  clearPendingInviteToken,
  getPendingInviteToken,
  setPendingInviteToken,
} from "../../src/pages/AcceptInvite";
import InviteManager from "../../src/components/InviteManager";
import ProtectedRoute from "../../src/components/ProtectedRoute";
import RoleRouter from "../../src/components/RoleRouter";
import { AuthProvider, useAuthSafe } from "../../src/contexts/AuthContext";

describe("OnboardingWizard & HelpBalloon UX (DEC-15)", () => {
  beforeEach(() => {
    clerkMockState.isLoaded = true;
    clerkMockState.isSignedIn = true;
    clerkMockState.sessionId = "sess_test_123";
    clerkMockState.user = {
      id: "user_new_founder",
      firstName: "Avery",
      lastName: "Founder",
      primaryEmailAddress: { emailAddress: "founder@hopeharbor.org" },
    };
    clerkMockState.getToken.mockReset().mockResolvedValue("tok_test_123");
    clerkMockState.signOut.mockReset().mockResolvedValue(undefined);
    clearPendingInviteToken();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("walks through all 5 steps with interactive Help Balloons and launches a Free Full Access workspace", async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          id: "user_new_founder",
          organization_id: "org-123",
          roles: ["admin"],
          capabilities: ["operations:read", "users:write"],
          facilities: [{ id: "loc_1", name: "Harbor House" }],
          invitations: [],
        }),
        { status: 201, headers: { "Content-Type": "application/json" } }
      )
    );
    vi.stubGlobal("fetch", fetchMock);

    render(
      <MemoryRouter initialEntries={["/onboarding"]}>
        <Routes>
          <Route path="/onboarding" element={<OnboardingWizard />} />
          <Route path="/dashboard" element={<div>Launched Dashboard</div>} />
        </Routes>
      </MemoryRouter>
    );

    // Step 1: Guided Tips on by default, renders Help Balloon note
    expect(screen.getByText(/Why an isolated workspace\?/i)).toBeTruthy();

    // Toggle Guided Tips Off, then open contextual popover via Help button
    const tipsToggle = screen.getByRole("button", { name: /Guided Tips: On/i });
    fireEvent.click(tipsToggle);
    expect(screen.getByRole("button", { name: /Guided Tips: Off/i })).toBeTruthy();
    expect(screen.queryByRole("note", { name: /Why an isolated workspace\?/i })).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: /Help: Why an isolated workspace\?/i }));
    expect(screen.getByRole("dialog", { name: /Why an isolated workspace\?/i })).toBeTruthy();

    // Fill Step 1 and advance
    fireEvent.change(screen.getByRole("textbox", { name: /Organization Name/i }), {
      target: { value: "Hope Harbor Services" },
    });
    fireEvent.click(screen.getByRole("button", { name: /Continue/i }));

    // Step 2: First Facility
    expect(screen.getByText(/2\. First Facility \/ Site Setup/i)).toBeTruthy();
    fireEvent.change(screen.getByRole("textbox", { name: /Facility \/ Site Name/i }), {
      target: { value: "Harbor House" },
    });
    fireEvent.change(screen.getByRole("textbox", { name: /Street Address/i }), {
      target: { value: "100 Harbor Way" },
    });
    fireEvent.click(screen.getByRole("button", { name: /Continue/i }));

    // Step 3: Modules & Free Full Access
    expect(screen.getByText(/Free Full Access — All Features Unlocked to Explore/i)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /Continue/i }));

    // Step 4: Optional Team Invites (add one teammate)
    expect(screen.getByText(/4\. Invite Your Team/i)).toBeTruthy();
    fireEvent.change(screen.getByLabelText(/Teammate Email/i), {
      target: { value: "case@hopeharbor.org" },
    });
    fireEvent.click(screen.getByRole("button", { name: /^Add$/i }));
    expect(screen.getByText("case@hopeharbor.org")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /Continue/i }));

    // Step 5: Review & Launch
    expect(screen.getByText(/5\. Review & Launch/i)).toBeTruthy();
    expect(screen.getByText("Hope Harbor Services")).toBeTruthy();
    expect(screen.getByText("Harbor House")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: /Launch Workspace/i }));

    await waitFor(() => {
      expect(screen.getByText("Launched Dashboard")).toBeTruthy();
    });

    expect(fetchMock).toHaveBeenCalledWith(
      "/api/onboarding/organization",
      expect.objectContaining({ method: "POST" })
    );
  });

  it("hydrates AuthProvider with org_admin access after onboarding and renders ProtectedRoute staff dashboard without a racing user-data wipe", async () => {
    function DashboardProbe() {
      const { organizationId, roles, hasCapability, isProvisioned } = useAuthSafe();
      return (
        <div>
          <span data-testid="probe-provisioned">{String(isProvisioned)}</span>
          <span data-testid="probe-org">{organizationId}</span>
          <span data-testid="probe-roles">{roles.join(",")}</span>
          <span data-testid="probe-org-manage">{String(hasCapability("org:manage"))}</span>
        </div>
      );
    }

    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url === "/api/auth/user-data") {
        return new Response(
          JSON.stringify({
            error: "Your account is not authorized for this workspace yet.",
            code: "ACCESS_NOT_PROVISIONED",
            needsOnboarding: true,
          }),
          { status: 403, headers: { "Content-Type": "application/json" } }
        );
      }
      if (url === "/api/onboarding/organization") {
        return new Response(
          JSON.stringify({
            id: "user_new_founder",
            organization_id: "org-hydrated-1",
            roles: ["org_admin"],
            capabilities: ["org:manage", "facility:read", "incidents:read", "operations:read"],
            facilities: [{ id: "fac-1", name: "Harbor House" }],
            access: [
              {
                role_id: "org_admin",
                role_name: "Organization Admin",
                location_id: "fac-1",
                location_name: "Harbor House",
                organization_id: "org-hydrated-1",
              },
            ],
            invitations: [],
          }),
          { status: 201, headers: { "Content-Type": "application/json" } }
        );
      }
      return new Response("{}", { status: 404 });
    });
    vi.stubGlobal("fetch", fetchMock);

    render(
      <AuthProvider>
        <MemoryRouter initialEntries={["/onboarding"]}>
          <Routes>
            <Route path="/onboarding" element={<OnboardingWizard />} />
            <Route
              path="/dashboard"
              element={
                <ProtectedRoute staffOnly>
                  <DashboardProbe />
                </ProtectedRoute>
              }
            />
          </Routes>
        </MemoryRouter>
      </AuthProvider>
    );

    // Wait for initial mount /api/auth/user-data 403 to settle
    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        "/api/auth/user-data",
        expect.anything()
      );
    });

    // Complete wizard
    fireEvent.change(screen.getByRole("textbox", { name: /Organization Name/i }), {
      target: { value: "Hydrated Org" },
    });
    fireEvent.click(screen.getByRole("button", { name: /Continue/i }));
    fireEvent.change(screen.getByRole("textbox", { name: /Facility \/ Site Name/i }), {
      target: { value: "Harbor House" },
    });
    fireEvent.click(screen.getByRole("button", { name: /Continue/i }));
    fireEvent.click(screen.getByRole("button", { name: /Continue/i }));
    fireEvent.click(screen.getByRole("button", { name: /Skip & Review/i }));
    fireEvent.click(screen.getByRole("button", { name: /Launch Workspace/i }));

    await waitFor(() => {
      expect(screen.getByTestId("probe-provisioned").textContent).toBe("true");
    });
    expect(screen.getByTestId("probe-org").textContent).toBe("org-hydrated-1");
    expect(screen.getByTestId("probe-roles").textContent).toBe("org_admin");
    expect(screen.getByTestId("probe-org-manage").textContent).toBe("true");

    // Ensure OnboardingWizard did NOT fire a racing second /api/auth/user-data request after launch
    const userDataCalls = fetchMock.mock.calls.filter((call) => call[0] === "/api/auth/user-data");
    expect(userDataCalls).toHaveLength(1);
  });
});

describe("AcceptInvite & RoleRouter Onboarding Routing (DEC-15)", () => {
  beforeEach(() => {
    clerkMockState.isLoaded = true;
    clerkMockState.isSignedIn = false;
    clerkMockState.sessionId = null;
    clerkMockState.user = null;
    clerkMockState.getToken.mockReset().mockResolvedValue("tok_test_123");
    clerkMockState.signOut.mockReset().mockResolvedValue(undefined);
    clearPendingInviteToken();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("shows invitation preview and Clerk SignUp/SignIn for signed-out visitors while saving invite token", async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          organizationName: "Org Alpha",
          role: "case_manager",
          roleName: "Case Manager",
          maskedEmail: "c***r@h***r.org",
          expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
          status: "pending",
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      )
    );
    vi.stubGlobal("fetch", fetchMock);

    render(
      <MemoryRouter initialEntries={["/invite/secure-token-xyz123456789"]}>
        <Routes>
          <Route path="/invite/:token" element={<AcceptInvite />} />
        </Routes>
      </MemoryRouter>
    );

    expect(await screen.findByText(/You're invited to join Org Alpha/i)).toBeTruthy();
    expect(screen.getAllByText("Case Manager").length).toBeGreaterThan(0);
    expect(screen.getByTestId("clerk-signup")).toBeTruthy();
    expect(getPendingInviteToken()).toBe("secure-token-xyz123456789");

    // Switch to Sign In tab
    fireEvent.click(screen.getByRole("tab", { name: /Sign In/i }));
    expect(screen.getByTestId("clerk-signin")).toBeTruthy();
  });

  it("handles email mismatch on acceptance with Switch Account recovery while preserving token", async () => {
    clerkMockState.isSignedIn = true;
    clerkMockState.sessionId = "sess_wrong";
    clerkMockState.user = {
      id: "user_wrong",
      firstName: "Wrong",
      lastName: "Account",
      primaryEmailAddress: { emailAddress: "wrong@other.org" },
    };

    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            organizationName: "Org Alpha",
            role: "case_manager",
            roleName: "Case Manager",
            maskedEmail: "c***r@h***r.org",
            expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
            status: "pending",
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        )
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            code: "INVITE_EMAIL_MISMATCH",
            error: "Signed in with a different email address.",
            expectedMaskedEmail: "c***r@h***r.org",
            currentEmail: "wrong@other.org",
          }),
          { status: 403, headers: { "Content-Type": "application/json" } }
        )
      );
    vi.stubGlobal("fetch", fetchMock);

    render(
      <MemoryRouter initialEntries={["/invite/secure-token-mismatch1234"]}>
        <Routes>
          <Route path="/invite/:token" element={<AcceptInvite />} />
        </Routes>
      </MemoryRouter>
    );

    expect(
      await screen.findByRole("heading", { name: /Signed In With a Different Email/i })
    ).toBeTruthy();
    const switchBtn = screen.getByRole("button", { name: /Sign Out & Switch Account/i });
    fireEvent.click(switchBtn);

    await waitFor(() => {
      expect(clerkMockState.signOut).toHaveBeenCalledTimes(1);
    });
    expect(getPendingInviteToken()).toBe("secure-token-mismatch1234");
  });

  it("routes RoleRouter to /onboarding when /api/auth/sync returns needsOnboarding: true", async () => {
    clerkMockState.isSignedIn = true;
    clerkMockState.sessionId = "sess_unprovisioned";
    clerkMockState.user = {
      id: "user_brand_new",
      firstName: "New",
      lastName: "User",
      primaryEmailAddress: { emailAddress: "new@agency.org" },
    };

    const fetchMock = vi.fn().mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          error: "Not provisioned yet",
          code: "ACCESS_NOT_PROVISIONED",
          needsOnboarding: true,
        }),
        { status: 403, headers: { "Content-Type": "application/json" } }
      )
    );
    vi.stubGlobal("fetch", fetchMock);

    render(
      <MemoryRouter initialEntries={["/router"]}>
        <Routes>
          <Route path="/router" element={<RoleRouter />} />
          <Route path="/onboarding" element={<div>Onboarding Wizard Destination</div>} />
        </Routes>
      </MemoryRouter>
    );

    expect(await screen.findByText("Onboarding Wizard Destination")).toBeTruthy();
  });

  it("routes RoleRouter straight back to /invite/:token when a pending invite token is stored", async () => {
    clerkMockState.isSignedIn = true;
    clerkMockState.sessionId = "sess_invited";
    clerkMockState.user = {
      id: "user_invited",
      firstName: "Invited",
      lastName: "Staff",
      primaryEmailAddress: { emailAddress: "staff@agency.org" },
    };
    setPendingInviteToken("saved-token-999999999999");

    render(
      <MemoryRouter initialEntries={["/router"]}>
        <Routes>
          <Route path="/router" element={<RoleRouter />} />
          <Route path="/invite/:token" element={<div>Invite Acceptance Destination</div>} />
        </Routes>
      </MemoryRouter>
    );

    expect(await screen.findByText("Invite Acceptance Destination")).toBeTruthy();
  });
});

describe("InviteManager Admin Component (DEC-15)", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("creates invitations, shows honest email status + copyable URL, and revokes pending invites", async () => {
    const fetchMock = vi
      .fn()
      // Initial GET /api/invitations
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            invitations: [],
            emailProvider: { configured: false, provider: "none", from: "Action-OS" },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        )
      )
      // POST /api/invitations
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            invitation: {
              id: "inv-1",
              organization_id: "org-1",
              email: "teammate@org.org",
              role: "case_manager",
              role_name: "Case Manager",
              facility_ids: ["loc-1"],
              status: "pending",
              expires_at: new Date(Date.now() + 86_400_000).toISOString(),
              accepted_at: null,
              created_at: new Date().toISOString(),
            },
            emailSent: false,
            provider: "none",
            notice: "Email sending is not yet configured.",
            inviteUrl: "https://app.actionos.org/invite/tok-123456",
          }),
          { status: 201, headers: { "Content-Type": "application/json" } }
        )
      )
      // Reload GET /api/invitations
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            invitations: [
              {
                id: "inv-1",
                organization_id: "org-1",
                email: "teammate@org.org",
                role: "case_manager",
                role_name: "Case Manager",
                facility_ids: ["loc-1"],
                status: "pending",
                expires_at: new Date(Date.now() + 86_400_000).toISOString(),
                accepted_at: null,
                created_at: new Date().toISOString(),
              },
            ],
            emailProvider: { configured: false, provider: "none", from: "Action-OS" },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        )
      )
      // DELETE /api/invitations/inv-1
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ id: "inv-1", status: "revoked" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        })
      )
      // Reload GET /api/invitations after revoke
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            invitations: [
              {
                id: "inv-1",
                organization_id: "org-1",
                email: "teammate@org.org",
                role: "case_manager",
                role_name: "Case Manager",
                facility_ids: ["loc-1"],
                status: "revoked",
                expires_at: new Date(Date.now() + 86_400_000).toISOString(),
                accepted_at: null,
                created_at: new Date().toISOString(),
              },
            ],
            emailProvider: { configured: false, provider: "none", from: "Action-OS" },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        )
      );

    vi.stubGlobal("fetch", fetchMock);

    render(<InviteManager locations={[{ id: "loc-1", name: "Main Shelter" }]} />);

    expect(await screen.findByText(/Email Not Configured — Copyable Invite Links/i)).toBeTruthy();

    fireEvent.change(screen.getByLabelText(/Teammate Email/i), {
      target: { value: "teammate@org.org" },
    });
    fireEvent.click(screen.getByRole("button", { name: /Send Invite/i }));

    expect(
      await screen.findByText(/Email not configured — copy invite link below/i)
    ).toBeTruthy();
    expect(screen.getByDisplayValue("https://app.actionos.org/invite/tok-123456")).toBeTruthy();

    // Revoke pending invite
    const revokeBtn = await screen.findByRole("button", { name: /Revoke/i });
    fireEvent.click(revokeBtn);

    expect(await screen.findByText("revoked")).toBeTruthy();
  });
});
