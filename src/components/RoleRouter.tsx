import { useCallback, useEffect, useRef, useState } from "react";
import { useUser, useAuth } from "@clerk/clerk-react";
import { useNavigate } from "react-router-dom";
import { AlertTriangle, Home, Loader2, LogOut, RefreshCw } from "lucide-react";
import { useAuthSafe } from "../contexts/AuthContext";

interface RoutingErrorState {
  badge: string;
  message: string;
  hint?: string;
}

function parseSyncError(status: number, bodyText: string): RoutingErrorState {
  const trimmed = bodyText.trim();
  let parsedError: string | undefined;
  let parsedCode: string | undefined;

  if (trimmed) {
    try {
      const json = JSON.parse(trimmed) as { error?: unknown; code?: unknown };
      if (typeof json.error === "string" && json.error.trim()) {
        parsedError = json.error.trim();
      }
      if (typeof json.code === "string" && json.code.trim()) {
        parsedCode = json.code.trim();
      }
    } catch {
      // Non-JSON response (e.g. proxy or platform error page)
    }
  }

  const isHtmlResponse = /^<!doctype html|^<html/i.test(trimmed);
  const safePlainText = !isHtmlResponse && trimmed.length > 0 && trimmed.length <= 240 ? trimmed : undefined;

  if (status === 403) {
    return {
      badge: "Access Denied (403)",
      message:
        parsedError ||
        "Your account is not authorized for this workspace yet. Contact an administrator to request access.",
      hint:
        parsedCode === "ACCOUNT_DISABLED"
          ? "Sign out below if you need to switch to another account."
          : "You can sign out below to try a different account or sign-in method.",
    };
  }

  if (status >= 500) {
    return {
      badge: `Server Error (${status})`,
      message:
        parsedError ||
        safePlainText ||
        "The authentication server encountered an unexpected error while syncing your account.",
      hint: "You can retry authentication now, or sign out to try a different account.",
    };
  }

  return {
    badge: `Authentication Error (${status})`,
    message: parsedError || safePlainText || "Failed to synchronize your account.",
    hint: "Retry authentication or sign out to try a different account.",
  };
}

export default function RoleRouter() {
  const { isLoaded, isSignedIn, user } = useUser();
  const { getToken, sessionId, signOut } = useAuth();
  const { refreshUserData } = useAuthSafe();
  const navigate = useNavigate();
  const [error, setError] = useState<RoutingErrorState | null>(null);
  const [isSigningOut, setIsSigningOut] = useState(false);
  const [retryCount, setRetryCount] = useState(0);
  const lastAttemptKey = useRef<string | null>(null);

  useEffect(() => {
    if (!isLoaded) return;

    if (!isSignedIn || !sessionId) {
      lastAttemptKey.current = null;
      setError(null);
      if (!isSignedIn) {
        navigate("/", { replace: true });
      }
      return;
    }

    if (!user) return;

    const attemptKey = `${user.id}:${retryCount}`;
    if (lastAttemptKey.current === attemptKey) return;

    let isCancelled = false;
    const controller = new AbortController();

    const syncUser = async () => {
      let fetchTimeoutId: ReturnType<typeof setTimeout> | undefined;
      let tokenTimeoutId: ReturnType<typeof setTimeout> | undefined;

      try {
        lastAttemptKey.current = attemptKey;
        setError(null);

        fetchTimeoutId = setTimeout(() => controller.abort(), 10000);

        const tokenPromise = getToken();
        const tokenTimeoutPromise = new Promise<string | null>((_, reject) => {
          tokenTimeoutId = setTimeout(() => reject(new Error("Token request timed out")), 8000);
        });

        const token = await Promise.race([tokenPromise, tokenTimeoutPromise]);
        if (tokenTimeoutId) clearTimeout(tokenTimeoutId);

        if (isCancelled) return;

        const primaryEmail = user?.primaryEmailAddress?.emailAddress;
        if (!user?.id || !primaryEmail) {
          console.error("Missing user data from Clerk");
          setError({
            badge: "Account Information Missing",
            message: "Missing user email address. Please ensure your account has a verified email.",
            hint: "Sign out below to try a different account.",
          });
          return;
        }

        const headers: Record<string, string> = {
          "Content-Type": "application/json",
        };
        if (token) {
          headers["Authorization"] = `Bearer ${token}`;
        }

        const res = await fetch("/api/auth/sync", {
          method: "POST",
          headers,
          body: JSON.stringify({
            id: user.id,
            email: primaryEmail,
            firstName: user.firstName,
            lastName: user.lastName,
          }),
          signal: controller.signal,
        });

        if (fetchTimeoutId) clearTimeout(fetchTimeoutId);
        if (isCancelled) return;

        if (res.ok) {
          const dbUser = await res.json();
          console.log("Sync successful, user data:", dbUser);
          void refreshUserData();
          const roles = dbUser.access?.map((a: any) => a.role_id) || [];
          console.log("User roles:", roles);

          if (roles.includes("admin") || roles.includes("director")) {
            console.log("Navigating to /admin");
            navigate("/admin", { replace: true });
          } else if (roles.includes("case_manager")) {
            console.log("Navigating to /case-manager");
            navigate("/case-manager", { replace: true });
          } else if (roles.includes("hr")) {
            console.log("Navigating to /hr");
            navigate("/hr", { replace: true });
          } else if (roles.includes("outreach")) {
            console.log("Navigating to /outreach");
            navigate("/outreach", { replace: true });
          } else if (roles.includes("facilities")) {
            console.log("Navigating to /dashboard");
            navigate("/dashboard", { replace: true });
          } else {
            console.log("Navigating to /client");
            navigate("/client", { replace: true });
          }
        } else {
          const errText = await res.text();
          console.error("Sync failed:", res.status, errText);
          setError(parseSyncError(res.status, errText));
        }
      } catch (err: unknown) {
        if (isCancelled) return;
        console.error("Error syncing user:", err);
        const message =
          err instanceof Error && err.name === "AbortError"
            ? "The authentication request timed out. Please try again."
            : err instanceof Error && err.message
              ? err.message
              : "Unable to reach the authentication server. Please try again.";
        setError({
          badge: "Connection Error",
          message,
          hint: "You can retry authentication or sign out to switch accounts.",
        });
      } finally {
        if (fetchTimeoutId) clearTimeout(fetchTimeoutId);
        if (tokenTimeoutId) clearTimeout(tokenTimeoutId);
      }
    };

    void syncUser();

    return () => {
      isCancelled = true;
      controller.abort();
    };
  }, [isLoaded, isSignedIn, user, navigate, getToken, sessionId, retryCount, refreshUserData]);

  const handleRetry = useCallback(() => {
    lastAttemptKey.current = null;
    setError(null);
    setRetryCount((count) => count + 1);
  }, []);

  const handleSignOut = useCallback(async () => {
    try {
      setIsSigningOut(true);
      lastAttemptKey.current = null;
      await signOut({ redirectUrl: "/" });
      setError(null);
      navigate("/", { replace: true });
    } catch (err: unknown) {
      console.error("Error signing out:", err);
      setError({
        badge: "Sign Out Error",
        message:
          err instanceof Error && err.message
            ? `Unable to sign out: ${err.message}`
            : "Unable to sign out cleanly. Please refresh and try again.",
      });
    } finally {
      setIsSigningOut(false);
    }
  }, [signOut, navigate]);

  const signedInEmail = user?.primaryEmailAddress?.emailAddress;

  if (error) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-zinc-50 p-6">
        <div className="max-w-md w-full bg-white p-8 rounded-3xl border border-zinc-200 shadow-xl text-center">
          <div className="w-16 h-16 bg-red-50 text-red-500 rounded-2xl flex items-center justify-center mx-auto mb-5">
            <AlertTriangle className="w-8 h-8" aria-hidden="true" />
          </div>
          <span className="inline-block px-3 py-1 rounded-full bg-red-50 text-red-700 text-xs font-bold uppercase tracking-wider mb-3">
            {error.badge}
          </span>
          <h2 className="text-2xl font-bold text-zinc-900 mb-3">Routing Error</h2>
          {signedInEmail && (
            <p className="text-xs text-zinc-500 mb-4">
              Signed in as <span className="font-semibold text-zinc-700">{signedInEmail}</span>
            </p>
          )}
          <p className="text-zinc-600 text-sm leading-relaxed mb-3">{error.message}</p>
          {error.hint && (
            <p className="text-zinc-500 text-xs leading-relaxed mb-7">{error.hint}</p>
          )}
          <div className="flex flex-col gap-3">
            <button
              type="button"
              onClick={handleRetry}
              disabled={isSigningOut}
              className="w-full py-3 bg-zinc-900 text-white rounded-xl font-bold hover:bg-zinc-800 transition-all inline-flex items-center justify-center gap-2 disabled:opacity-60"
            >
              <RefreshCw className="w-4 h-4" aria-hidden="true" />
              Retry Authentication
            </button>
            <button
              type="button"
              onClick={handleSignOut}
              disabled={isSigningOut}
              className="w-full py-3 bg-red-50 border border-red-200 text-red-700 rounded-xl font-bold hover:bg-red-100 transition-all inline-flex items-center justify-center gap-2 disabled:opacity-60"
            >
              <LogOut className="w-4 h-4" aria-hidden="true" />
              {isSigningOut ? "Signing Out..." : "Sign Out / Try Different Account"}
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

  return (
    <div className="min-h-screen flex items-center justify-center bg-zinc-50">
      <div className="flex flex-col items-center gap-4">
        <Loader2 className="w-8 h-8 text-blue-600 animate-spin" />
        <p className="text-zinc-500 font-medium tracking-tight">Authenticating &amp; Routing...</p>
        <p className="text-xs text-zinc-400">This usually takes a few seconds</p>
      </div>
    </div>
  );
}
