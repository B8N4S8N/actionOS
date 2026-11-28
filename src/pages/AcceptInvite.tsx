import { useCallback, useEffect, useRef, useState } from "react";
import { useAuth, useUser, SignIn, SignUp } from "@clerk/clerk-react";
import { Link, useNavigate, useParams } from "react-router-dom";
import {
  AlertTriangle,
  Building2,
  CheckCircle2,
  Clock,
  Home,
  Loader2,
  LogOut,
  Mail,
  RefreshCw,
  ShieldCheck,
  UserPlus,
} from "lucide-react";
import { useAuthSafe, type SyncedUserPayload } from "../contexts/AuthContext";
import { apiFetch } from "../lib/api";

export const PENDING_INVITE_STORAGE_KEY = "actionos.pending_invite_token";

export function getPendingInviteToken(): string | null {
  try {
    const val = window.sessionStorage.getItem(PENDING_INVITE_STORAGE_KEY);
    return val && val.trim().length > 0 ? val.trim() : null;
  } catch {
    return null;
  }
}

export function setPendingInviteToken(token: string): void {
  try {
    if (token.trim()) {
      window.sessionStorage.setItem(PENDING_INVITE_STORAGE_KEY, token.trim());
    }
  } catch {
    // Ignore storage unavailability
  }
}

export function clearPendingInviteToken(): void {
  try {
    window.sessionStorage.removeItem(PENDING_INVITE_STORAGE_KEY);
  } catch {
    // Ignore storage unavailability
  }
}

interface InvitePreview {
  organizationName: string;
  role: string;
  roleName: string;
  maskedEmail: string;
  expiresAt: string;
  status: "pending" | "accepted" | "revoked" | "expired";
}

interface AcceptErrorState {
  code: string;
  message: string;
  expectedMaskedEmail?: string;
  currentEmail?: string;
}

function getDestinationForRoles(roles: string[]): string {
  if (roles.includes("admin") || roles.includes("director")) return "/admin";
  if (roles.includes("case_manager")) return "/case-manager";
  if (roles.includes("hr")) return "/hr";
  if (roles.includes("outreach")) return "/outreach";
  if (roles.includes("facilities")) return "/dashboard";
  return "/client";
}

export default function AcceptInvite() {
  const { token = "" } = useParams<{ token: string }>();
  const navigate = useNavigate();
  const { isLoaded, isSignedIn, user } = useUser();
  const { getToken, signOut } = useAuth();
  const { applySyncedUser, refreshUserData } = useAuthSafe();

  const [preview, setPreview] = useState<InvitePreview | null>(null);
  const [previewLoading, setPreviewLoading] = useState(true);
  const [previewError, setPreviewError] = useState<string | null>(null);

  const [authMode, setAuthMode] = useState<"sign-up" | "sign-in">("sign-up");
  const [isAccepting, setIsAccepting] = useState(false);
  const [acceptError, setAcceptError] = useState<AcceptErrorState | null>(null);
  const [acceptedSuccess, setAcceptedSuccess] = useState(false);
  const [isSwitchingAccount, setIsSwitchingAccount] = useState(false);
  const acceptAttemptedForUserRef = useRef<string | null>(null);

  // Persist pending invite token while viewing a valid invite route
  useEffect(() => {
    if (token) {
      setPendingInviteToken(token);
    }
  }, [token]);

  // Load minimal public invitation preview
  useEffect(() => {
    if (!token) {
      setPreviewLoading(false);
      setPreviewError("No invitation token was provided in this link.");
      clearPendingInviteToken();
      return;
    }

    let cancelled = false;
    setPreviewLoading(true);
    setPreviewError(null);

    apiFetch(`/api/invitations/preview/${encodeURIComponent(token)}`, { token: null })
      .then(async (res) => {
        if (cancelled) return;
        const data = await res.json().catch(() => ({}));
        if (!res.ok) {
          clearPendingInviteToken();
          setPreview(null);
          setPreviewError(
            typeof data.error === "string"
              ? data.error
              : "This invitation link is invalid or could not be found."
          );
          return;
        }
        const typed = data as InvitePreview;
        setPreview(typed);
        if (typed.status !== "pending") {
          clearPendingInviteToken();
        }
      })
      .catch(() => {
        if (cancelled) return;
        setPreviewError("Unable to reach the server to verify your invitation. Please try again.");
      })
      .finally(() => {
        if (!cancelled) {
          setPreviewLoading(false);
        }
      });

    return () => {
      cancelled = true;
    };
  }, [token]);

  const handleAcceptInvitation = useCallback(async () => {
    if (!token) return;
    setIsAccepting(true);
    setAcceptError(null);

    try {
      const authToken = await getToken();
      if (!authToken) {
        setAcceptError({
          code: "SESSION_MISSING",
          message: "Could not obtain a valid authentication session. Please sign in again.",
        });
        return;
      }

      const res = await apiFetch("/api/invitations/accept", {
        method: "POST",
        token: authToken,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ token }),
      });

      const data = await res.json().catch(() => ({}));

      if (!res.ok) {
        if (
          data.code === "INVITE_REVOKED" ||
          data.code === "INVITE_EXPIRED" ||
          data.code === "INVITE_ALREADY_ACCEPTED" ||
          data.code === "INVITE_NOT_FOUND"
        ) {
          clearPendingInviteToken();
        }
        setAcceptError({
          code: typeof data.code === "string" ? data.code : `HTTP_${res.status}`,
          message:
            typeof data.error === "string"
              ? data.error
              : "Unable to accept this invitation. Please try again.",
          expectedMaskedEmail:
            typeof data.expectedMaskedEmail === "string" ? data.expectedMaskedEmail : undefined,
          currentEmail: typeof data.currentEmail === "string" ? data.currentEmail : undefined,
        });
        return;
      }

      clearPendingInviteToken();
      setAcceptedSuccess(true);
      const profile = data as SyncedUserPayload;
      applySyncedUser(profile);
      void refreshUserData();

      const roles =
        Array.isArray(profile.roles) && profile.roles.length > 0
          ? profile.roles
          : profile.access?.map((a) => a.role_id) || [];

      navigate(getDestinationForRoles(roles), { replace: true });
    } catch (err) {
      setAcceptError({
        code: "NETWORK_ERROR",
        message:
          err instanceof Error && err.message
            ? err.message
            : "Connection error while accepting invitation. Please retry.",
      });
    } finally {
      setIsAccepting(false);
    }
  }, [token, getToken, applySyncedUser, refreshUserData, navigate]);

  // Automatically accept once preview confirms pending & user is signed in
  useEffect(() => {
    if (!isLoaded || !isSignedIn || !user) return;
    if (previewLoading || !preview || preview.status !== "pending") return;
    if (acceptedSuccess || isAccepting) return;

    const attemptKey = `${user.id}:${token}`;
    if (acceptAttemptedForUserRef.current === attemptKey) return;
    acceptAttemptedForUserRef.current = attemptKey;

    void handleAcceptInvitation();
  }, [
    isLoaded,
    isSignedIn,
    user,
    previewLoading,
    preview,
    token,
    acceptedSuccess,
    isAccepting,
    handleAcceptInvitation,
  ]);

  const handleSwitchAccount = async () => {
    try {
      setIsSwitchingAccount(true);
      // Keep the invite token stored so after switching accounts the user lands right back here
      if (token) setPendingInviteToken(token);
      acceptAttemptedForUserRef.current = null;
      await signOut({ redirectUrl: `/invite/${encodeURIComponent(token)}` });
      setAcceptError(null);
    } finally {
      setIsSwitchingAccount(false);
    }
  };

  const inviteReturnUrl = `/invite/${encodeURIComponent(token)}`;
  const signedInEmail = user?.primaryEmailAddress?.emailAddress;

  if (previewLoading || !isLoaded) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-zinc-50 p-6">
        <div className="flex flex-col items-center gap-4 text-center">
          <Loader2 className="w-8 h-8 text-blue-600 animate-spin" />
          <p className="text-zinc-700 font-semibold">Verifying your workspace invitation...</p>
          <p className="text-xs text-zinc-400">Checking organization details and security token</p>
        </div>
      </div>
    );
  }

  if (previewError || !preview) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-zinc-50 p-6">
        <div className="max-w-md w-full bg-white p-8 rounded-3xl border border-zinc-200 shadow-xl text-center">
          <div className="w-16 h-16 bg-red-50 text-red-500 rounded-2xl flex items-center justify-center mx-auto mb-5">
            <AlertTriangle className="w-8 h-8" aria-hidden="true" />
          </div>
          <span className="inline-block px-3 py-1 rounded-full bg-red-50 text-red-700 text-xs font-bold uppercase tracking-wider mb-3">
            Invalid Invitation
          </span>
          <h1 className="text-2xl font-bold text-zinc-900 mb-3">Invitation Unavailable</h1>
          <p className="text-sm text-zinc-600 leading-relaxed mb-7">
            {previewError || "This invitation link is invalid or has expired."}
          </p>
          <div className="flex flex-col gap-3">
            <Link
              to="/sign-in"
              className="w-full py-3 bg-blue-600 text-white rounded-xl font-bold hover:bg-blue-700 transition-colors"
            >
              Sign In to Action-OS
            </Link>
            <Link
              to="/"
              className="w-full py-3 bg-white border border-zinc-200 text-zinc-700 rounded-xl font-bold hover:bg-zinc-50 transition-colors inline-flex items-center justify-center gap-2"
            >
              <Home className="w-4 h-4" />
              Back to Home
            </Link>
          </div>
        </div>
      </div>
    );
  }

  if (preview.status !== "pending") {
    const statusCopy = {
      expired: {
        badge: "Invitation Expired",
        title: "This Invitation Has Expired",
        description: `Your invitation to join ${preview.organizationName} expired on ${new Date(preview.expiresAt).toLocaleDateString()}. Please ask your organization administrator to send you a fresh invite link.`,
      },
      revoked: {
        badge: "Invitation Revoked",
        title: "This Invitation Was Revoked",
        description: `An administrator at ${preview.organizationName} revoked this invitation. Reach out to your team administrator if you still need access.`,
      },
      accepted: {
        badge: "Already Accepted",
        title: "Invitation Already Used",
        description: `This invitation to join ${preview.organizationName} has already been accepted. Sign in below to enter your workspace.`,
      },
    }[preview.status];

    return (
      <div className="min-h-screen flex items-center justify-center bg-zinc-50 p-6">
        <div className="max-w-md w-full bg-white p-8 rounded-3xl border border-zinc-200 shadow-xl text-center">
          <div className="w-16 h-16 bg-amber-50 text-amber-600 rounded-2xl flex items-center justify-center mx-auto mb-5">
            <Clock className="w-8 h-8" aria-hidden="true" />
          </div>
          <span className="inline-block px-3 py-1 rounded-full bg-amber-50 text-amber-700 text-xs font-bold uppercase tracking-wider mb-3">
            {statusCopy.badge}
          </span>
          <h1 className="text-2xl font-bold text-zinc-900 mb-3">{statusCopy.title}</h1>
          <p className="text-sm text-zinc-600 leading-relaxed mb-7">{statusCopy.description}</p>
          <div className="flex flex-col gap-3">
            <Link
              to={isSignedIn ? "/router" : "/sign-in"}
              className="w-full py-3 bg-blue-600 text-white rounded-xl font-bold hover:bg-blue-700 transition-colors"
            >
              {isSignedIn ? "Go to Workspace" : "Sign In"}
            </Link>
            <Link
              to="/"
              className="w-full py-3 bg-white border border-zinc-200 text-zinc-700 rounded-xl font-bold hover:bg-zinc-50 transition-colors"
            >
              Back to Home
            </Link>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="min-h-screen bg-zinc-50 py-10 px-4 sm:px-6">
      <div className="max-w-4xl mx-auto">
        {/* Hero Invitation Banner */}
        <div className="rounded-3xl bg-linear-to-r from-blue-600 via-purple-600 to-blue-600 p-6 sm:p-8 text-white shadow-xl mb-8">
          <div className="flex flex-wrap items-center gap-2 mb-3">
            <span className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full bg-white/15 text-xs font-bold uppercase tracking-wider backdrop-blur-sm">
              <UserPlus className="w-3.5 h-3.5" aria-hidden="true" />
              Workspace Invitation
            </span>
            <span className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full bg-emerald-400/20 text-emerald-100 text-xs font-bold">
              <ShieldCheck className="w-3.5 h-3.5" aria-hidden="true" />
              Verified Email Required
            </span>
          </div>
          <h1 className="text-2xl sm:text-3xl font-bold tracking-tight">
            You&apos;re invited to join {preview.organizationName}
          </h1>
          <p className="mt-2 text-blue-100 text-sm sm:text-base max-w-2xl">
            Accept this invitation to join as{" "}
            <span className="font-bold text-white">{preview.roleName}</span>. Your workspace access
            and permissions are pre-configured by your organization administrator.
          </p>

          <div className="mt-5 grid grid-cols-1 sm:grid-cols-3 gap-3">
            <div className="rounded-2xl bg-white/10 px-4 py-3 backdrop-blur-sm">
              <p className="text-[11px] uppercase tracking-wider text-blue-100 font-semibold">
                Organization
              </p>
              <p className="mt-0.5 font-bold flex items-center gap-1.5 truncate">
                <Building2 className="w-4 h-4 shrink-0" aria-hidden="true" />
                {preview.organizationName}
              </p>
            </div>
            <div className="rounded-2xl bg-white/10 px-4 py-3 backdrop-blur-sm">
              <p className="text-[11px] uppercase tracking-wider text-blue-100 font-semibold">
                Assigned Role
              </p>
              <p className="mt-0.5 font-bold">{preview.roleName}</p>
            </div>
            <div className="rounded-2xl bg-white/10 px-4 py-3 backdrop-blur-sm">
              <p className="text-[11px] uppercase tracking-wider text-blue-100 font-semibold">
                Invited Email
              </p>
              <p className="mt-0.5 font-bold flex items-center gap-1.5">
                <Mail className="w-4 h-4 shrink-0" aria-hidden="true" />
                {preview.maskedEmail}
              </p>
            </div>
          </div>
        </div>

        {/* Main Action Card */}
        {!isSignedIn ? (
          <div className="grid grid-cols-1 lg:grid-cols-5 gap-6 items-start">
            <div className="lg:col-span-2 bg-white rounded-3xl border border-zinc-200 p-6 shadow-sm space-y-4">
              <h2 className="text-lg font-bold text-zinc-900">How to Join in 2 Quick Steps</h2>
              <ol className="space-y-3 text-sm text-zinc-600">
                <li className="flex gap-3">
                  <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-blue-100 text-blue-700 text-xs font-bold">
                    1
                  </span>
                  <span>
                    Create your password (or sign in) using the invited email address{" "}
                    <strong className="text-zinc-900">{preview.maskedEmail}</strong>.
                  </span>
                </li>
                <li className="flex gap-3">
                  <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-blue-100 text-blue-700 text-xs font-bold">
                    2
                  </span>
                  <span>
                    You&apos;ll be redirected right back here and added straight into{" "}
                    <strong className="text-zinc-900">{preview.organizationName}</strong>.
                  </span>
                </li>
              </ol>

              <div className="pt-2 border-t border-zinc-100 text-xs text-zinc-500">
                Invitation expires on{" "}
                <span className="font-semibold text-zinc-700">
                  {new Date(preview.expiresAt).toLocaleDateString()}
                </span>
                .
              </div>
            </div>

            <div className="lg:col-span-3 bg-white rounded-3xl border border-zinc-200 p-6 shadow-sm">
              <div
                className="flex gap-2 bg-zinc-100 p-1 rounded-2xl mb-6"
                role="tablist"
                aria-label="Account authentication mode"
              >
                <button
                  type="button"
                  role="tab"
                  aria-selected={authMode === "sign-up"}
                  onClick={() => setAuthMode("sign-up")}
                  className={`flex-1 py-2.5 px-4 rounded-xl text-sm font-bold transition-all ${
                    authMode === "sign-up"
                      ? "bg-white text-blue-600 shadow-sm"
                      : "text-zinc-500 hover:text-zinc-700"
                  }`}
                >
                  Create Account (First Time)
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={authMode === "sign-in"}
                  onClick={() => setAuthMode("sign-in")}
                  className={`flex-1 py-2.5 px-4 rounded-xl text-sm font-bold transition-all ${
                    authMode === "sign-in"
                      ? "bg-white text-blue-600 shadow-sm"
                      : "text-zinc-500 hover:text-zinc-700"
                  }`}
                >
                  Sign In (Existing Account)
                </button>
              </div>

              <div className="flex justify-center">
                {authMode === "sign-up" ? (
                  <SignUp
                    routing="hash"
                    forceRedirectUrl={inviteReturnUrl}
                    fallbackRedirectUrl={inviteReturnUrl}
                  />
                ) : (
                  <SignIn
                    routing="hash"
                    forceRedirectUrl={inviteReturnUrl}
                    fallbackRedirectUrl={inviteReturnUrl}
                  />
                )}
              </div>
            </div>
          </div>
        ) : (
          <div className="max-w-lg mx-auto bg-white rounded-3xl border border-zinc-200 p-8 shadow-xl text-center">
            {acceptedSuccess ? (
              <>
                <div className="w-16 h-16 bg-emerald-50 text-emerald-600 rounded-2xl flex items-center justify-center mx-auto mb-4">
                  <CheckCircle2 className="w-8 h-8" aria-hidden="true" />
                </div>
                <h2 className="text-2xl font-bold text-zinc-900 mb-2">
                  Welcome to {preview.organizationName}!
                </h2>
                <p className="text-sm text-zinc-600">
                  Your membership is active. Opening your workspace...
                </p>
              </>
            ) : isAccepting ? (
              <div className="py-6 flex flex-col items-center gap-4">
                <Loader2 className="w-8 h-8 text-blue-600 animate-spin" />
                <h2 className="text-xl font-bold text-zinc-900">Activating Your Membership...</h2>
                <p className="text-sm text-zinc-500">
                  Linking <span className="font-semibold text-zinc-700">{signedInEmail}</span> to{" "}
                  {preview.organizationName}
                </p>
              </div>
            ) : acceptError ? (
              <>
                <div className="w-16 h-16 bg-red-50 text-red-500 rounded-2xl flex items-center justify-center mx-auto mb-5">
                  <AlertTriangle className="w-8 h-8" aria-hidden="true" />
                </div>
                <span className="inline-block px-3 py-1 rounded-full bg-red-50 text-red-700 text-xs font-bold uppercase tracking-wider mb-3">
                  {acceptError.code === "INVITE_EMAIL_MISMATCH"
                    ? "Email Mismatch"
                    : "Unable to Accept"}
                </span>
                <h2 className="text-2xl font-bold text-zinc-900 mb-3">
                  {acceptError.code === "INVITE_EMAIL_MISMATCH"
                    ? "Signed In With a Different Email"
                    : "Could Not Complete Invitation"}
                </h2>
                <p className="text-sm text-zinc-600 leading-relaxed mb-4">{acceptError.message}</p>

                {acceptError.code === "INVITE_EMAIL_MISMATCH" && (
                  <div className="rounded-2xl bg-zinc-50 border border-zinc-200 p-4 text-left text-xs text-zinc-600 mb-6 space-y-1.5">
                    <div>
                      <span className="font-semibold text-zinc-500">Currently signed in as: </span>
                      <span className="font-bold text-zinc-900">
                        {acceptError.currentEmail || signedInEmail}
                      </span>
                    </div>
                    <div>
                      <span className="font-semibold text-zinc-500">Invitation sent to: </span>
                      <span className="font-bold text-blue-700">
                        {acceptError.expectedMaskedEmail || preview.maskedEmail}
                      </span>
                    </div>
                  </div>
                )}

                <div className="flex flex-col gap-3">
                  <button
                    type="button"
                    onClick={handleSwitchAccount}
                    disabled={isSwitchingAccount}
                    className="w-full py-3 bg-blue-600 text-white rounded-xl font-bold hover:bg-blue-700 transition-colors inline-flex items-center justify-center gap-2 disabled:opacity-60"
                  >
                    <LogOut className="w-4 h-4" aria-hidden="true" />
                    {isSwitchingAccount ? "Signing Out..." : "Sign Out & Switch Account"}
                  </button>
                  {acceptError.code !== "INVITE_EMAIL_MISMATCH" && (
                    <button
                      type="button"
                      onClick={() => {
                        acceptAttemptedForUserRef.current = null;
                        void handleAcceptInvitation();
                      }}
                      className="w-full py-3 bg-zinc-900 text-white rounded-xl font-bold hover:bg-zinc-800 transition-colors inline-flex items-center justify-center gap-2"
                    >
                      <RefreshCw className="w-4 h-4" aria-hidden="true" />
                      Try Again
                    </button>
                  )}
                </div>
              </>
            ) : (
              <div className="space-y-4">
                <p className="text-sm text-zinc-600">
                  Signed in as <span className="font-semibold text-zinc-900">{signedInEmail}</span>
                </p>
                <button
                  type="button"
                  onClick={() => void handleAcceptInvitation()}
                  className="w-full py-3 bg-blue-600 text-white rounded-xl font-bold hover:bg-blue-700 transition-colors"
                >
                  Accept Invitation to {preview.organizationName}
                </button>
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
