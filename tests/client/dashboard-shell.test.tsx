// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import type { ReactNode } from "react";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  BUILT_IN_DASHBOARD_TEMPLATES,
  MODULE_CATALOG_BY_KEY,
  SERVER_MODULE_CATALOG,
  type DashboardConfigResponse,
  type DashboardModuleKey,
} from "../../shared/modules";

const clerkMockState = {
  isLoaded: true,
  isSignedIn: true,
  user: {
    id: "user_shell_1",
    primaryEmailAddress: { emailAddress: "staff@shelter.org" },
    firstName: "Sam",
  } as {
    id: string;
    primaryEmailAddress?: { emailAddress?: string };
    firstName?: string | null;
  } | null,
  getToken: vi.fn(async () => "clerk_jwt_shell_token"),
  signOut: vi.fn(async () => undefined),
};

const authContextMockState = {
  user: {
    id: "user_shell_1",
    email: "staff@shelter.org",
    first_name: "Sam",
    last_name: "Staff",
    organization_id: "org-1",
    roles: ["case_manager"],
    capabilities: ["operations:read", "operations:write", "client:read", "incidents:read", "incidents:write"],
    access: [{ role_id: "case_manager", role_name: "Case Manager", location_id: "loc1" }],
  },
  isLoading: false,
  isProvisioned: true,
  organizationId: "org-1",
  roles: ["case_manager"],
  capabilities: [
    "operations:read",
    "operations:write",
    "client:read",
    "incidents:read",
    "incidents:write",
  ],
  siteId: "loc1",
  error: null as string | null,
  errorCode: null as string | null,
  hasRole: (r: string) => authContextMockState.roles.includes(r),
  hasAnyRole: (rs: string[]) => rs.some((r) => authContextMockState.roles.includes(r)),
  hasCapability: (c: string) => authContextMockState.capabilities.includes(c),
  hasAnyCapability: (cs: string[]) => cs.some((c) => authContextMockState.capabilities.includes(c)),
  refreshUserData: vi.fn(async () => undefined),
  applySyncedUser: vi.fn(),
};

vi.mock("@clerk/clerk-react", () => ({
  useUser: () => ({
    isLoaded: clerkMockState.isLoaded,
    isSignedIn: clerkMockState.isSignedIn,
    user: clerkMockState.user,
  }),
  useAuth: () => ({
    getToken: clerkMockState.getToken,
    signOut: clerkMockState.signOut,
    sessionId: "sess_1",
  }),
  UserButton: () => <div data-testid="clerk-user-button">UserButton</div>,
  SignedIn: ({ children }: { children: ReactNode }) => <>{children}</>,
  SignIn: () => <div>SignIn</div>,
  SignUp: () => <div>SignUp</div>,
}));

vi.mock("../../src/contexts/AuthContext", () => ({
  useAuthSafe: () => authContextMockState,
  useAuthContext: () => authContextMockState,
}));

// Stub heavy operational modules so shell integration tests remain fast and deterministic
vi.mock("../../src/pages/Dashboard", () => ({
  default: () => <div data-testid="module-body-overview">Overview Module Body</div>,
}));
vi.mock("../../src/components/InventorySystem", () => ({
  default: () => <div data-testid="module-body-inventory">Inventory Module Body</div>,
}));
vi.mock("../../src/pages/Facilities", () => ({
  default: () => <div data-testid="module-body-facilities">Facilities Module Body</div>,
}));
vi.mock("../../src/pages/CaseManagerDashboard", () => ({
  default: () => <div data-testid="module-body-case-management">Case Management Module Body</div>,
}));
vi.mock("../../src/pages/OutreachPanel", () => ({
  default: () => <div data-testid="module-body-outreach">Outreach Module Body</div>,
}));
vi.mock("../../src/components/IncidentConsole", () => ({
  default: () => <div data-testid="module-body-incidents">Incidents Module Body</div>,
}));
vi.mock("../../src/pages/HRDashboard", () => ({
  default: () => <div data-testid="module-body-hr">HR Module Body</div>,
}));
vi.mock("../../src/pages/AdminPanel", () => ({
  default: () => <div data-testid="module-body-admin">Admin Module Body</div>,
}));
vi.mock("../../src/pages/ClientPortal", () => ({
  default: () => <div data-testid="resident-portal-view">Resident Self-Service Portal</div>,
}));
vi.mock("../../src/components/SOSSwipe", () => ({
  default: () => <div data-testid="staff-sos-swipe">Staff SOS Control</div>,
}));
vi.mock("../../src/components/ActionButton", () => ({
  default: () => <div data-testid="staff-action-button">Staff Action Button</div>,
}));

import { AppRoutes } from "../../src/App";
import TenantDashboardShell from "../../src/components/TenantDashboardShell";
import { setAuthTokenProvider } from "../../src/lib/api";

function makeConfig(
  moduleKeys: DashboardModuleKey[],
  options: { isAdmin?: boolean; customized?: boolean } = {}
): DashboardConfigResponse {
  const isAdmin = Boolean(options.isAdmin);
  return {
    organizationId: "org-1",
    organizationName: "Hope Haven Shelter",
    planTier: "free_full_access",
    facilityId: "loc1",
    roles: isAdmin ? ["admin"] : ["case_manager"],
    capabilities: isAdmin
      ? ["org:manage", "operations:read", "operations:write", "incidents:write"]
      : ["operations:read", "operations:write", "client:read", "incidents:read", "incidents:write"],
    authorizedModuleKeys: [...moduleKeys],
    authorizedModules: moduleKeys.map((k) => MODULE_CATALOG_BY_KEY[k]),
    layout: moduleKeys.map((k, idx) => ({
      moduleKey: k,
      visible: true,
      width: MODULE_CATALOG_BY_KEY[k].defaultWidth,
      order: idx,
    })),
    customized: Boolean(options.customized),
    activeTemplate: BUILT_IN_DASHBOARD_TEMPLATES[0],
    availableTemplates: isAdmin ? [...BUILT_IN_DASHBOARD_TEMPLATES] : [],
    entitlements: SERVER_MODULE_CATALOG.map((m) => ({
      moduleKey: m.key,
      entitlementKey: m.entitlementKey,
      title: m.title,
      enabled: true,
      locked: Boolean(m.lockedEntitlement),
    })),
    canManageTemplates: isAdmin,
    canManageGrants: isAdmin,
    canManageEntitlements: isAdmin,
  };
}

describe("WS-3A Frontend Unified Customizable Staff Dashboard Shell", () => {
  beforeEach(() => {
    setAuthTokenProvider(async () => "clerk_jwt_shell_token");
    authContextMockState.isProvisioned = true;
    authContextMockState.roles = ["case_manager"];
    authContextMockState.capabilities = [
      "operations:read",
      "operations:write",
      "client:read",
      "incidents:read",
      "incidents:write",
    ];
  });

  afterEach(() => {
    cleanup();
    setAuthTokenProvider(null);
    vi.restoreAllMocks();
  });

  it("renders only server-authorized modules and switches between Workspace Grid and Focused Module views", async () => {
    const config = makeConfig(["overview", "case-management", "incidents"]);
    const fetchMock = vi.fn(async () =>
      new Response(JSON.stringify(config), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      })
    );
    vi.stubGlobal("fetch", fetchMock);

    render(
      <MemoryRouter initialEntries={["/dashboard"]}>
        <Routes>
          <Route path="/dashboard" element={<TenantDashboardShell />} />
        </Routes>
      </MemoryRouter>
    );

    expect(await screen.findByTestId("workspace-grid")).toBeInTheDocument();
    expect(await screen.findByTestId("module-body-overview")).toBeInTheDocument();
    expect(await screen.findByTestId("module-body-case-management")).toBeInTheDocument();
    expect(await screen.findByTestId("module-body-incidents")).toBeInTheDocument();

    // Unauthorized modules are never rendered in nav or grid
    expect(screen.queryByTestId("module-body-admin")).not.toBeInTheDocument();
    expect(screen.queryByTestId("module-body-hr")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Compose & Grants/i })).not.toBeInTheDocument();

    // Staff controls appear inside the staff shell when user holds capabilities
    expect(screen.getByTestId("staff-sos-swipe")).toBeInTheDocument();
    expect(screen.getByTestId("staff-action-button")).toBeInTheDocument();

    // Focus into Case Management
    fireEvent.click(
      screen.getByRole("button", { name: /Focus Case Management & Intake Lookup/i })
    );

    expect(await screen.findByRole("button", { name: /Back to Workspace Grid/i })).toBeInTheDocument();
    expect(screen.queryByTestId("workspace-grid")).not.toBeInTheDocument();
    expect(await screen.findByTestId("module-body-case-management")).toBeInTheDocument();

    // Return to Workspace Grid
    fireEvent.click(screen.getByRole("button", { name: /Back to Workspace Grid/i }));
    expect(await screen.findByTestId("workspace-grid")).toBeInTheDocument();
  });

  it("supports Customize mode reorder, visibility toggle, width change, Save Layout, and Reset via apiFetch", async () => {
    const initialConfig = makeConfig(["overview", "case-management", "incidents"]);

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method || "GET").toUpperCase();

      if (url === "/api/dashboard/config" && method === "GET") {
        return new Response(JSON.stringify(initialConfig), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }

      if (url === "/api/dashboard/layout" && method === "PUT") {
        const parsed = JSON.parse(String(init?.body)) as { layout: DashboardConfigResponse["layout"] };
        return new Response(
          JSON.stringify({ layout: parsed.layout, customized: true }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }

      if (url === "/api/dashboard/layout" && method === "DELETE") {
        return new Response(
          JSON.stringify({ layout: initialConfig.layout, customized: false }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }

      return new Response("Not Found", { status: 404 });
    });
    vi.stubGlobal("fetch", fetchMock);

    render(
      <MemoryRouter initialEntries={["/dashboard"]}>
        <Routes>
          <Route path="/dashboard" element={<TenantDashboardShell />} />
        </Routes>
      </MemoryRouter>
    );

    await screen.findByTestId("workspace-grid");

    // Open Customize drawer
    fireEvent.click(screen.getByRole("button", { name: /Customize/i }));
    expect(
      await screen.findByRole("dialog", { name: /Customize Workspace Layout/i })
    ).toBeInTheDocument();

    // Reorder Case Management up above Overview
    fireEvent.click(
      screen.getByRole("button", { name: /Move Case Management & Intake Lookup up/i })
    );
    // Toggle Overview visibility off
    fireEvent.click(
      screen.getByRole("button", { name: /Hide Operational Overview & Alerts/i })
    );
    // Set Incidents width to full
    fireEvent.click(
      screen.getByRole("button", { name: /Set SOS Incident Responder Console width to full/i })
    );

    // Save Layout
    fireEvent.click(screen.getByRole("button", { name: /Save Layout/i }));

    await waitFor(() => {
      const putCall = fetchMock.mock.calls.find(
        ([u, i]) => String(u) === "/api/dashboard/layout" && i?.method === "PUT"
      );
      expect(putCall).toBeDefined();
      const body = JSON.parse(String(putCall?.[1]?.body)) as {
        layout: Array<{ moduleKey: string; visible: boolean; width: string; order: number }>;
      };
      expect(body.layout).toEqual([
        { moduleKey: "case-management", visible: true, width: "full", order: 0 },
        { moduleKey: "overview", visible: false, width: "full", order: 1 },
        { moduleKey: "incidents", visible: true, width: "full", order: 2 },
      ]);
    });

    // Overview is now hidden from the Workspace Grid
    expect(screen.queryByTestId("module-card-overview")).not.toBeInTheDocument();
    expect(screen.getByTestId("module-card-incidents")).toHaveAttribute(
      "data-module-width",
      "full"
    );

    // Reset to Default
    fireEvent.click(screen.getByRole("button", { name: /Reset to Default/i }));
    await waitFor(() => {
      const delCall = fetchMock.mock.calls.find(
        ([u, i]) => String(u) === "/api/dashboard/layout" && i?.method === "DELETE"
      );
      expect(delCall).toBeDefined();
    });
    expect(await screen.findByTestId("module-card-overview")).toBeInTheDocument();
  });

  it("renders Admin Compose & Grants controls for admins and persists entitlements and per-user grants", async () => {
    authContextMockState.roles = ["admin"];
    authContextMockState.capabilities = [
      "org:manage",
      "operations:read",
      "operations:write",
      "incidents:write",
    ];
    const adminConfig = makeConfig(
      ["overview", "inventory", "facilities", "case-management", "outreach", "incidents", "hr", "admin"],
      { isAdmin: true }
    );

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method || "GET").toUpperCase();

      if (url === "/api/dashboard/config" && method === "GET") {
        return new Response(JSON.stringify(adminConfig), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url === "/api/dashboard/entitlements" && method === "PUT") {
        return new Response(JSON.stringify({ entitlements: adminConfig.entitlements }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url === "/api/dashboard/grants" && method === "GET") {
        return new Response(
          JSON.stringify({
            members: [
              {
                userId: "user_cm_2",
                email: "cm@shelter.org",
                firstName: "Casey",
                lastName: "Manager",
                roles: ["case_manager"],
                roleNames: ["Case Manager"],
                isResidentOnly: false,
                overrides: [],
                effectiveModules: ["overview", "case-management", "incidents"],
              },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      if (url === "/api/dashboard/grants/user_cm_2" && method === "PUT") {
        return new Response(
          JSON.stringify({
            member: {
              userId: "user_cm_2",
              email: "cm@shelter.org",
              firstName: "Casey",
              lastName: "Manager",
              roles: ["case_manager"],
              roleNames: ["Case Manager"],
              isResidentOnly: false,
              overrides: [{ moduleKey: "inventory", effect: "grant" }],
              effectiveModules: ["overview", "inventory", "case-management", "incidents"],
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      return new Response("Not Found", { status: 404 });
    });
    vi.stubGlobal("fetch", fetchMock);

    render(
      <MemoryRouter initialEntries={["/dashboard"]}>
        <Routes>
          <Route path="/dashboard" element={<TenantDashboardShell />} />
        </Routes>
      </MemoryRouter>
    );

    const adminBtn = await screen.findByRole("button", { name: /Compose & Grants/i });
    fireEvent.click(adminBtn);

    expect(
      await screen.findByRole("dialog", { name: /Organization Dashboard Controls/i })
    ).toBeInTheDocument();

    // Switch to Org Entitlements tab and confirm Admin entitlement is locked
    fireEvent.click(screen.getByRole("button", { name: /Org Entitlements/i }));
    const adminCheckbox = screen.getByLabelText(
      /Enable Organization Admin, Invites & Audit entitlement/i
    ) as HTMLInputElement;
    expect(adminCheckbox.disabled).toBe(true);
    expect(adminCheckbox.checked).toBe(true);

    // Save Entitlements
    fireEvent.click(screen.getByRole("button", { name: /Save Entitlements/i }));
    await waitFor(() => {
      expect(
        fetchMock.mock.calls.some(
          ([u, i]) => String(u) === "/api/dashboard/entitlements" && i?.method === "PUT"
        )
      ).toBe(true);
    });

    // Switch to User Grants tab and save an override
    fireEvent.click(screen.getByRole("button", { name: /User Grants/i }));
    expect(await screen.findByText("cm@shelter.org")).toBeInTheDocument();

    const invGroup = screen.getByRole("group", {
      name: /Override for Inventory & AI Product Profile Maker/i,
    });
    const grantBtn = invGroup.querySelector("button:nth-child(2)") as HTMLButtonElement;
    fireEvent.click(grantBtn);

    fireEvent.click(screen.getByRole("button", { name: /Save User Overrides/i }));
    await waitFor(() => {
      expect(
        fetchMock.mock.calls.some(
          ([u, i]) => String(u) === "/api/dashboard/grants/user_cm_2" && i?.method === "PUT"
        )
      ).toBe(true);
    });
  });

  it("redirects legacy staff deep links (/case-manager) into /dashboard?module=case-management and rejects unauthorized deep links", async () => {
    const config = makeConfig(["overview", "case-management"]);
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response(JSON.stringify(config), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        })
      )
    );

    const { unmount } = render(
      <MemoryRouter initialEntries={["/case-manager"]}>
        <AppRoutes />
      </MemoryRouter>
    );

    expect(await screen.findByTestId("module-body-case-management")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Back to Workspace Grid/i })).toBeInTheDocument();
    unmount();

    // Direct navigation to /admin for a case_manager shows Module Not Authorized and never mounts AdminPanel
    render(
      <MemoryRouter initialEntries={["/admin"]}>
        <AppRoutes />
      </MemoryRouter>
    );

    expect(await screen.findByRole("heading", { name: /Module Not Authorized/i })).toBeInTheDocument();
    expect(screen.queryByTestId("module-body-admin")).not.toBeInTheDocument();
  });

  it("keeps /client resident portal completely isolated from staff shell and staff controls", async () => {
    authContextMockState.roles = ["resident"];
    authContextMockState.capabilities = ["resident_portal:read"];
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    render(
      <MemoryRouter initialEntries={["/client"]}>
        <AppRoutes />
      </MemoryRouter>
    );

    expect(await screen.findByTestId("resident-portal-view")).toBeInTheDocument();
    expect(screen.queryByTestId("staff-sos-swipe")).not.toBeInTheDocument();
    expect(screen.queryByTestId("staff-action-button")).not.toBeInTheDocument();
    expect(screen.queryByTestId("workspace-grid")).not.toBeInTheDocument();
    // Never calls /api/dashboard/config from /client
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
