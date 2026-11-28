import { useCallback, useState, type ReactNode } from "react";
import { useAuth as useClerkAuth, useUser } from "@clerk/clerk-react";
import { Navigate, useNavigate } from "react-router-dom";
import { Home, Loader2, LogOut, RefreshCw, ShieldAlert } from "lucide-react";
import { useAuthSafe } from "../contexts/AuthContext";

const STAFF_ROLE_IDS = new Set([
  "admin",
  "org_admin",
  "super_admin",
  "director",
  "case_manager",
  "facilities",
  "hr",
  "outreach",
  "staff",
]);

export interface ProtectedRouteProps {
  children: ReactNode;
  /**
   * User must have ALL listed capabilities to render this route.
   */
  requiredCapabilities?: string[];
  /**
   * User must have AT LEAST ONE of the listed capabilities to render this route.
   */
  anyCapability?: string[];
  /**
   * Restricts route to provisioned staff roles (keeps resident `/client` accounts isolated).
   */
  staffOnly?: boolean;
  /**
   * Destination when the caller is not signed in with Clerk.
   */
  redirectUnauthenticatedTo?: string;
}

export default function ProtectedRoute({
  children,
  requiredCapabilities,
  anyCapability,
  staffOnly = false,
  redirectUnauthenticatedTo = "/sign-in",
}: ProtectedRouteProps) {
  const { isLoaded: isClerkLoaded, isSignedIn, user } = useUser();
  const { signOut } = useClerkAuth();
  const {
    isLoading,
    isProvisioned,
    roles,
    capabilities,
    error,
    errorCode,
    refreshUserData,
  } = useAuthSafe();
  const navigate = useNavigate();
  const [isSigningOut, setIsSigningOut] = useState(false);

  const handleSignOut = useCallback(async () => {
    try {
      setIsSigningOut(true);
      await signOut({ redirectUrl: "/" });
      navigate("/", { replace: true });
    } finally {
      setIsSigningOut(false);
    }
  }, [signOut, navigate]);

  if (!isClerkLoaded || (isSignedIn && isLoading)) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-zinc-50">
        <div className="flex flex-col items-center gap-3">
          <Loader2 className="w-8 h-8 text-blue-600 animate-spin" aria-hidden="true" />
          <p className="text-sm font-medium text-zinc-500">Verifying workspace access...</p>
        </div>
      </div>
    );
  }

  if (!isSignedIn) {
    return <Navigate to={redirectUnauthenticatedTo} replace />;
  }

  const signedInEmail = user?.primaryEmailAddress?.emailAddress;

  if (!isProvisioned) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-zinc-50 p-6">
        <div className="max-w-md w-full bg-white p-8 rounded-3xl border border-zinc-200 shadow-xl text-center">
          <div className="w-16 h-16 bg-red-50 text-red-500 rounded-2xl flex items-center justify-center mx-auto mb-5">
            <ShieldAlert className="w-8 h-8" aria-hidden="true" />
          </div>
          <span className="inline-block px-3 py-1 rounded-full bg-red-50 text-red-700 text-xs font-bold uppercase tracking-wider mb-3">
            {errorCode === "ACCOUNT_DISABLED" ? "Account Disabled (403)" : "Access Denied (403)"}
          </span>
          <h2 className="text-2xl font-bold text-zinc-900 mb-3">Workspace Access Required</h2>
          {signedInEmail && (
            <p className="text-xs text-zinc-500 mb-4">
              Signed in as <span className="font-semibold text-zinc-700">{signedInEmail}</span>
            </p>
          )}
          <p className="text-zinc-600 text-sm leading-relaxed mb-6">
            {error ||
              "Your account is not provisioned for this workspace yet. Please contact an administrator or sign out to switch accounts."}
          </p>
          <div className="flex flex-col gap-3">
            <button
              type="button"
              onClick={() => void refreshUserData()}
              disabled={isSigningOut}
              className="w-full py-3 bg-zinc-900 text-white rounded-xl font-bold hover:bg-zinc-800 transition-all inline-flex items-center justify-center gap-2 disabled:opacity-60"
            >
              <RefreshCw className="w-4 h-4" aria-hidden="true" />
              Retry Access Check
            </button>
            <button
              type="button"
              onClick={() => void handleSignOut()}
              disabled={isSigningOut}
              className="w-full py-3 bg-red-50 border border-red-200 text-red-700 rounded-xl font-bold hover:bg-red-100 transition-all inline-flex items-center justify-center gap-2 disabled:opacity-60"
            >
              <LogOut className="w-4 h-4" aria-hidden="true" />
              {isSigningOut ? "Signing Out..." : "Sign Out / Switch Account"}
            </button>
            <button
              type="button"
              onClick={() => navigate("/")}
              disabled={isSigningOut}
              className="w-full py-3 bg-white border border-zinc-200 text-zinc-600 rounded-xl font-bold hover:bg-zinc-50 transition-all inline-flex items-center justify-center gap-2 disabled:opacity-60"
            >
              <Home className="w-4 h-4" aria-hidden="true" />
              Back to Home
            </button>
          </div>
        </div>
      </div>
    );
  }

  const isStaffMember = roles.some((roleId) => STAFF_ROLE_IDS.has(roleId));
  const missingRequiredCap =
    requiredCapabilities &&
    requiredCapabilities.length > 0 &&
    !requiredCapabilities.every((cap) => capabilities.includes(cap));
  const missingAnyCap =
    anyCapability &&
    anyCapability.length > 0 &&
    !anyCapability.some((cap) => capabilities.includes(cap));

  if ((staffOnly && !isStaffMember) || missingRequiredCap || missingAnyCap) {
    const isResidentOnly =
      !isStaffMember && (roles.includes("resident") || roles.includes("client"));
    return (
      <div className="min-h-screen flex items-center justify-center bg-zinc-50 p-6">
        <div className="max-w-md w-full bg-white p-8 rounded-3xl border border-zinc-200 shadow-xl text-center">
          <div className="w-16 h-16 bg-amber-50 text-amber-600 rounded-2xl flex items-center justify-center mx-auto mb-5">
            <ShieldAlert className="w-8 h-8" aria-hidden="true" />
          </div>
          <span className="inline-block px-3 py-1 rounded-full bg-amber-50 text-amber-700 text-xs font-bold uppercase tracking-wider mb-3">
            Insufficient Permissions (403)
          </span>
          <h2 className="text-2xl font-bold text-zinc-900 mb-3">Access Restricted</h2>
          <p className="text-zinc-600 text-sm leading-relaxed mb-6">
            Your current role does not have permission to view this section.
          </p>
          <div className="flex flex-col gap-3">
            <button
              type="button"
              onClick={() => navigate(isResidentOnly ? "/client" : "/router", { replace: true })}
              disabled={isSigningOut}
              className="w-full py-3 bg-zinc-900 text-white rounded-xl font-bold hover:bg-zinc-800 transition-all"
            >
              {isResidentOnly ? "Go to Resident Portal" : "Return to My Workspace"}
            </button>
            <button
              type="button"
              onClick={() => void handleSignOut()}
              disabled={isSigningOut}
              className="w-full py-3 bg-red-50 border border-red-200 text-red-700 rounded-xl font-bold hover:bg-red-100 transition-all inline-flex items-center justify-center gap-2 disabled:opacity-60"
            >
              <LogOut className="w-4 h-4" aria-hidden="true" />
              {isSigningOut ? "Signing Out..." : "Sign Out / Switch Account"}
            </button>
          </div>
        </div>
      </div>
    );
  }

  return <>{children}</>;
}
