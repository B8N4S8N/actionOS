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
    id: "user_test_123",
    firstName: "Ryan",
    lastName: "Fortin",
    primaryEmailAddress: { emailAddress: "rykwonfeezy@gmail.com" },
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
    getToken: clerkMockState.getToken,
    sessionId: clerkMockState.sessionId,
    signOut: clerkMockState.signOut,
  }),
  SignedIn: ({ children }: { children: React.ReactNode }) =>
    clerkMockState.isSignedIn ? <>{children}</> : null,
  SignedOut: ({ children }: { children: React.ReactNode }) =>
    !clerkMockState.isSignedIn ? <>{children}</> : null,
  SignInButton: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  SignOutButton: ({ children }: { children: React.ReactNode }) => (
    <span data-testid="clerk-sign-out-wrapper" onClick={() => void clerkMockState.signOut()}>
      {children}
    </span>
  ),
  UserButton: () => <div data-testid="clerk-user-button">Account Menu</div>,
}));

import RoleRouter from "../../src/components/RoleRouter";
import LandingPage from "../../src/pages/LandingPage";

class MockIntersectionObserver implements IntersectionObserver {
  readonly root: Element | Document | null = null;
  readonly rootMargin = "0px";
  readonly thresholds: ReadonlyArray<number> = [0];
  disconnect(): void {}
  observe(): void {}
  takeRecords(): IntersectionObserverEntry[] {
    return [];
  }
  unobserve(): void {}
}

describe("Auth error recovery (RoleRouter & LandingPage)", () => {
  beforeEach(() => {
    clerkMockState.isLoaded = true;
    clerkMockState.isSignedIn = true;
    clerkMockState.sessionId = "sess_test_123";
    clerkMockState.user = {
      id: "user_test_123",
      firstName: "Ryan",
      lastName: "Fortin",
      primaryEmailAddress: { emailAddress: "rykwonfeezy@gmail.com" },
    };
    clerkMockState.getToken.mockReset().mockResolvedValue("tok_test_123");
    clerkMockState.signOut.mockReset().mockResolvedValue(undefined);
    vi.stubGlobal("IntersectionObserver", MockIntersectionObserver);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("shows actionable Routing Error with Sign Out and Retry recovery on 500", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(
          "A server error has occurred\nFUNCTION_INVOCATION_FAILED pdx1::test",
          { status: 500 }
        )
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            id: "user_test_123",
            email: "rykwonfeezy@gmail.com",
            access: [{ role_id: "admin", role_name: "Super Admin" }],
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
          <Route path="/" element={<div>Landing Home</div>} />
        </Routes>
      </MemoryRouter>
    );

    expect(await screen.findByRole("heading", { name: "Routing Error" })).toBeInTheDocument();
    expect(screen.getByText("Server Error (500)")).toBeInTheDocument();
    expect(screen.getByText("rykwonfeezy@gmail.com")).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: /Sign Out \/ Try Different Account/i })
    ).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Back to Home/i })).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: /Retry Authentication/i }));

    expect(await screen.findByText("Unified Staff Dashboard Loaded")).toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("signs out cleanly from Routing Error when access is denied (403)", async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          error:
            "Your account is not authorized for this workspace yet. Please contact an administrator to request access.",
          code: "ACCESS_NOT_PROVISIONED",
        }),
        { status: 403, headers: { "Content-Type": "application/json" } }
      )
    );
    vi.stubGlobal("fetch", fetchMock);

    render(
      <MemoryRouter initialEntries={["/router"]}>
        <Routes>
          <Route path="/router" element={<RoleRouter />} />
          <Route path="/" element={<div>Landing Home</div>} />
        </Routes>
      </MemoryRouter>
    );

    expect(await screen.findByRole("heading", { name: "Routing Error" })).toBeInTheDocument();
    expect(screen.getByText("Access Denied (403)")).toBeInTheDocument();
    expect(screen.getByText(/not authorized for this workspace yet/i)).toBeInTheDocument();

    fireEvent.click(
      screen.getByRole("button", { name: /Sign Out \/ Try Different Account/i })
    );

    await waitFor(() => {
      expect(clerkMockState.signOut).toHaveBeenCalledWith({ redirectUrl: "/" });
    });
    expect(await screen.findByText("Landing Home")).toBeInTheDocument();
  });

  it("exposes Sign Out, Switch Account, and UserButton on LandingPage when signed in", () => {
    clerkMockState.isSignedIn = true;

    render(
      <MemoryRouter initialEntries={["/"]}>
        <LandingPage />
      </MemoryRouter>
    );

    expect(screen.getByRole("button", { name: /Sign Out/i })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Switch Account/i })).toBeInTheDocument();
    expect(screen.getByTestId("clerk-user-button")).toBeInTheDocument();
    expect(screen.getAllByText(/Enter Dashboard/i).length).toBeGreaterThan(0);

    fireEvent.click(screen.getByRole("button", { name: /Sign Out/i }));
    expect(clerkMockState.signOut).toHaveBeenCalledTimes(1);
  });

  it("shows Sign In / Get Started and hides Sign Out on LandingPage when signed out", () => {
    clerkMockState.isSignedIn = false;
    clerkMockState.user = null;
    clerkMockState.sessionId = null;

    render(
      <MemoryRouter initialEntries={["/"]}>
        <LandingPage />
      </MemoryRouter>
    );

    expect(screen.getByRole("button", { name: "Sign In" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Get Started" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Sign Out/i })).not.toBeInTheDocument();
    expect(screen.queryByTestId("clerk-user-button")).not.toBeInTheDocument();
  });
});
