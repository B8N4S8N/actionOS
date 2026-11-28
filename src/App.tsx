import { BrowserRouter, Navigate, Route, Routes } from "react-router-dom";
import { SignIn, SignUp } from "@clerk/clerk-react";
import LandingPage from "./pages/LandingPage";
import ClientPortal from "./pages/ClientPortal";
import OnboardingWizard from "./pages/OnboardingWizard";
import AcceptInvite from "./pages/AcceptInvite";
import RoleRouter from "./components/RoleRouter";
import ProtectedRoute from "./components/ProtectedRoute";
import TenantDashboardShell from "./components/TenantDashboardShell";

export function AppRoutes() {
  return (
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

        {/* Resident / Client Portal (strictly isolated from staff shell & controls) */}
        <Route
          path="/client"
          element={
            <ProtectedRoute>
              <ClientPortal />
            </ProtectedRoute>
          }
        />

        {/* Unified Customizable Staff Dashboard Shell (WS-3A / ACT-12) */}
        <Route
          path="/dashboard"
          element={
            <ProtectedRoute staffOnly>
              <TenantDashboardShell />
            </ProtectedRoute>
          }
        />
        <Route
          path="/dashboard/:moduleKey"
          element={
            <ProtectedRoute staffOnly>
              <TenantDashboardShell />
            </ProtectedRoute>
          }
        />

        {/* Backward-Compatible Legacy Staff Deep Links */}
        <Route
          path="/admin"
          element={
            <ProtectedRoute staffOnly>
              <Navigate to="/dashboard?module=admin" replace />
            </ProtectedRoute>
          }
        />
        <Route
          path="/case-manager"
          element={
            <ProtectedRoute staffOnly>
              <Navigate to="/dashboard?module=case-management" replace />
            </ProtectedRoute>
          }
        />
        <Route
          path="/outreach"
          element={
            <ProtectedRoute staffOnly>
              <Navigate to="/dashboard?module=outreach" replace />
            </ProtectedRoute>
          }
        />
        <Route
          path="/hr"
          element={
            <ProtectedRoute staffOnly>
              <Navigate to="/dashboard?module=hr" replace />
            </ProtectedRoute>
          }
        />
        <Route
          path="/inventory"
          element={
            <ProtectedRoute staffOnly>
              <Navigate to="/dashboard?module=inventory" replace />
            </ProtectedRoute>
          }
        />
        <Route
          path="/facilities"
          element={
            <ProtectedRoute staffOnly>
              <Navigate to="/dashboard?module=facilities" replace />
            </ProtectedRoute>
          }
        />
        <Route
          path="/incidents"
          element={
            <ProtectedRoute staffOnly>
              <Navigate to="/dashboard?module=incidents" replace />
            </ProtectedRoute>
          }
        />
      </Routes>
    </div>
  );
}

export default function App() {
  return (
    <BrowserRouter>
      <AppRoutes />
    </BrowserRouter>
  );
}
