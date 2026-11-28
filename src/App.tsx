import { BrowserRouter, Routes, Route, useLocation } from "react-router-dom";
import { SignedIn, SignIn, SignUp } from "@clerk/clerk-react";
import LandingPage from "./pages/LandingPage";
import Dashboard from "./pages/Dashboard";
import ClientPortal from "./pages/ClientPortal";
import AdminPanel from "./pages/AdminPanel";
import CaseManagerDashboard from "./pages/CaseManagerDashboard";
import HRDashboard from "./pages/HRDashboard";
import OutreachPanel from "./pages/OutreachPanel";
import OnboardingWizard from "./pages/OnboardingWizard";
import AcceptInvite from "./pages/AcceptInvite";
import RoleRouter from "./components/RoleRouter";
import ProtectedRoute from "./components/ProtectedRoute";
import ActionButton from "./components/ActionButton";
import SOSSwipe from "./components/SOSSwipe";
import UserNav from "./components/UserNav";
import { useAuthSafe } from "./contexts/AuthContext";

const STAFF_ROUTE_PREFIXES = [
  "/dashboard",
  "/admin",
  "/case-manager",
  "/hr",
  "/outreach",
  "/inventory",
  "/clients",
  "/facilities",
  "/hmis",
];

const STAFF_ROLE_IDS = ["admin", "director", "case_manager", "facilities", "hr", "outreach"];

function StaffControls() {
  const location = useLocation();
  const { isProvisioned, hasAnyRole } = useAuthSafe();
  const isStaffRoute = STAFF_ROUTE_PREFIXES.some(
    (prefix) => location.pathname === prefix || location.pathname.startsWith(`${prefix}/`)
  );

  if (!isStaffRoute || !isProvisioned || !hasAnyRole(STAFF_ROLE_IDS)) {
    return null;
  }

  return (
    <SignedIn>
      <SOSSwipe />
      <UserNav />
      <ActionButton />
    </SignedIn>
  );
}

export default function App() {
  return (
    <BrowserRouter>
      <div className="min-h-screen bg-zinc-50 text-zinc-900 font-sans selection:bg-emerald-200">
        <Routes>
          {/* Public Routes */}
          <Route path="/" element={<LandingPage />} />
          <Route
            path="/sign-in/*"
            element={
              <div className="min-h-screen flex items-center justify-center">
                <SignIn routing="path" path="/sign-in" forceRedirectUrl="/router" />
              </div>
            }
          />
          <Route
            path="/sign-up/*"
            element={
              <div className="min-h-screen flex items-center justify-center">
                <SignUp routing="path" path="/sign-up" forceRedirectUrl="/router" />
              </div>
            }
          />

          {/* Self-Serve Onboarding & Email Invitation Acceptance (DEC-15) */}
          <Route path="/onboarding" element={<OnboardingWizard />} />
          <Route path="/invite/:token" element={<AcceptInvite />} />

          {/* Role Synchronization Router */}
          <Route path="/router" element={<RoleRouter />} />

          {/* Resident / Client Portal (strictly isolated from StaffControls) */}
          <Route
            path="/client"
            element={
              <ProtectedRoute>
                <ClientPortal />
              </ProtectedRoute>
            }
          />

          {/* Staff Operational Routes */}
          <Route
            path="/dashboard"
            element={
              <ProtectedRoute staffOnly anyCapability={["operations:read", "facility:read"]}>
                <Dashboard />
              </ProtectedRoute>
            }
          />
          <Route
            path="/admin"
            element={
              <ProtectedRoute
                staffOnly
                anyCapability={["users:read", "facility:write", "audit:read"]}
              >
                <AdminPanel />
              </ProtectedRoute>
            }
          />
          <Route
            path="/case-manager"
            element={
              <ProtectedRoute staffOnly requiredCapabilities={["client:read"]}>
                <CaseManagerDashboard />
              </ProtectedRoute>
            }
          />
          <Route
            path="/hr"
            element={
              <ProtectedRoute staffOnly requiredCapabilities={["users:read"]}>
                <HRDashboard />
              </ProtectedRoute>
            }
          />
          <Route
            path="/outreach"
            element={
              <ProtectedRoute staffOnly requiredCapabilities={["outreach:read"]}>
                <OutreachPanel />
              </ProtectedRoute>
            }
          />
        </Routes>

        <StaffControls />
      </div>
    </BrowserRouter>
  );
}
