import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { useAuth as useClerkAuth, useUser } from "@clerk/clerk-react";
import {
  apiFetch,
  setActiveOrganizationId,
  setAuthTokenProvider,
  type ApiFetchOptions,
} from "../lib/api";

export interface SyncedUserPayload {
  id?: string;
  user_id?: string;
  organization_id?: string | null;
  site_id?: string | null;
  facility_ids?: string[];
  facilities?: Array<{ id: string; name?: string }>;
  role_id?: string | null;
  role?: string | null;
  roles?: string[];
  capabilities?: string[];
  access?: Array<{
    role_id: string;
    role_name?: string;
    location_id?: string;
    location_name?: string;
    organization_id?: string;
  }>;
}

export interface AuthContextType {
  userId: string;
  siteId: string | null;
  organizationId: string | null;
  facilityIds: string[];
  role: string | null;
  roleId: string | null;
  roles: string[];
  capabilities: string[];
  isProvisioned: boolean;
  needsOnboarding: boolean;
  isLoading: boolean;
  error: string | null;
  errorCode: string | null;
  hasCapability: (capability: string) => boolean;
  hasAnyRole: (targetRoles: string[]) => boolean;
  refreshUserData: () => Promise<void>;
  applySyncedUser: (payload: SyncedUserPayload) => void;
  authFetch: (input: RequestInfo | URL, init?: ApiFetchOptions) => Promise<Response>;
}

const AuthContext = createContext<AuthContextType | undefined>(undefined);

export function AuthProvider({ children }: { children: ReactNode }) {
  const { user, isLoaded: isClerkLoaded } = useUser();
  const { getToken, isSignedIn } = useClerkAuth();

  const [siteId, setSiteId] = useState<string | null>(null);
  const [organizationId, setOrganizationId] = useState<string | null>(null);
  const [facilityIds, setFacilityIds] = useState<string[]>([]);
  const [role, setRole] = useState<string | null>(null);
  const [roleId, setRoleId] = useState<string | null>(null);
  const [roles, setRoles] = useState<string[]>([]);
  const [capabilities, setCapabilities] = useState<string[]>([]);
  const [isProvisioned, setIsProvisioned] = useState(false);
  const [needsOnboarding, setNeedsOnboarding] = useState(false);
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [errorCode, setErrorCode] = useState<string | null>(null);
  const syncVersionRef = useRef(0);
  const getTokenRef = useRef(getToken);
  getTokenRef.current = getToken;

  useEffect(() => {
    setAuthTokenProvider(() => getTokenRef.current());
    return () => {
      setAuthTokenProvider(null);
    };
  }, []);

  const applySyncedUser = useCallback((payload: SyncedUserPayload) => {
    syncVersionRef.current += 1;

    const derivedRoles =
      Array.isArray(payload.roles) && payload.roles.length > 0
        ? payload.roles
        : Array.isArray(payload.access)
          ? Array.from(new Set(payload.access.map((a) => a.role_id).filter(Boolean)))
          : [];
    const derivedFacilityIds =
      Array.isArray(payload.facility_ids) && payload.facility_ids.length > 0
        ? payload.facility_ids
        : Array.isArray(payload.facilities) && payload.facilities.length > 0
          ? payload.facilities.map((f) => f.id).filter(Boolean)
          : Array.isArray(payload.access)
            ? Array.from(
                new Set(
                  payload.access
                    .map((a) => a.location_id)
                    .filter((id): id is string => Boolean(id))
                )
              )
            : [];

    const resolvedOrgId =
      payload.organization_id ?? payload.access?.[0]?.organization_id ?? null;
    const resolvedSiteId = payload.site_id ?? derivedFacilityIds[0] ?? null;
    const provisioned = Boolean(resolvedOrgId) && derivedRoles.length > 0;

    setOrganizationId(resolvedOrgId);
    setActiveOrganizationId(resolvedOrgId);
    setSiteId(resolvedSiteId);
    setFacilityIds(derivedFacilityIds);
    setRoles(derivedRoles);
    setRoleId(payload.role_id ?? derivedRoles[0] ?? null);
    setRole(payload.role ?? payload.access?.[0]?.role_name ?? null);
    setCapabilities(Array.isArray(payload.capabilities) ? payload.capabilities : []);
    setIsProvisioned(provisioned);
    setNeedsOnboarding(!provisioned);
    setError(null);
    setErrorCode(null);
    setIsLoading(false);
  }, []);

  const fetchUserData = useCallback(async () => {
    const requestVersion = ++syncVersionRef.current;

    if (!user || !isSignedIn) {
      setOrganizationId(null);
      setActiveOrganizationId(null);
      setSiteId(null);
      setFacilityIds([]);
      setRole(null);
      setRoleId(null);
      setRoles([]);
      setCapabilities([]);
      setIsProvisioned(false);
      setNeedsOnboarding(false);
      setError(null);
      setErrorCode(null);
      setIsLoading(false);
      return;
    }

    try {
      setIsLoading(true);
      setError(null);
      setErrorCode(null);

      const token = await getToken();
      const response = await apiFetch("/api/auth/user-data", { token });

      if (requestVersion !== syncVersionRef.current) {
        return;
      }

      if (!response.ok) {
        let parsed: { error?: string; code?: string; needsOnboarding?: boolean } = {};
        try {
          parsed = (await response.json()) as {
            error?: string;
            code?: string;
            needsOnboarding?: boolean;
          };
        } catch {
          // Non-JSON error body
        }

        if (requestVersion !== syncVersionRef.current) {
          return;
        }

        setIsProvisioned(false);
        setOrganizationId(null);
        setActiveOrganizationId(null);
        setSiteId(null);
        setFacilityIds([]);
        setRoles([]);
        setRoleId(null);
        setRole(null);
        setCapabilities([]);
        setNeedsOnboarding(
          Boolean(parsed.needsOnboarding) || parsed.code === "ACCESS_NOT_PROVISIONED"
        );
        setErrorCode(parsed.code ?? `HTTP_${response.status}`);
        setError(parsed.error ?? `Failed to fetch user data (${response.status})`);
        return;
      }

      const data = (await response.json()) as SyncedUserPayload;
      if (requestVersion !== syncVersionRef.current) {
        return;
      }
      applySyncedUser(data);
    } catch (err) {
      if (requestVersion !== syncVersionRef.current) {
        return;
      }
      console.error("Failed to fetch user context:", err);
      setIsProvisioned(false);
      setError(err instanceof Error ? err.message : "Failed to fetch user data");
      setErrorCode("NETWORK_ERROR");
    } finally {
      if (requestVersion === syncVersionRef.current) {
        setIsLoading(false);
      }
    }
  }, [user, isSignedIn, getToken, applySyncedUser]);

  useEffect(() => {
    if (isClerkLoaded) {
      void fetchUserData();
    }
  }, [isClerkLoaded, fetchUserData]);

  const authFetch = useCallback(
    async (input: RequestInfo | URL, init: ApiFetchOptions = {}) => {
      const token = init.token !== undefined ? init.token : await getToken();
      return apiFetch(input, { ...init, token });
    },
    [getToken]
  );

  const hasCapability = useCallback(
    (capability: string) => capabilities.includes(capability),
    [capabilities]
  );

  const hasAnyRole = useCallback(
    (targetRoles: string[]) => targetRoles.some((r) => roles.includes(r)),
    [roles]
  );

  const value = useMemo<AuthContextType>(
    () => ({
      userId: user?.id || "system",
      siteId,
      organizationId,
      facilityIds,
      role,
      roleId,
      roles,
      capabilities,
      isProvisioned,
      needsOnboarding,
      isLoading: isLoading || !isClerkLoaded,
      error,
      errorCode,
      hasCapability,
      hasAnyRole,
      refreshUserData: fetchUserData,
      applySyncedUser,
      authFetch,
    }),
    [
      user?.id,
      siteId,
      organizationId,
      facilityIds,
      role,
      roleId,
      roles,
      capabilities,
      isProvisioned,
      needsOnboarding,
      isLoading,
      isClerkLoaded,
      error,
      errorCode,
      hasCapability,
      hasAnyRole,
      fetchUserData,
      applySyncedUser,
      authFetch,
    ]
  );

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth() {
  const context = useContext(AuthContext);
  if (context === undefined) {
    throw new Error("useAuth must be used within an AuthProvider");
  }
  return context;
}

// Hook for components that need auth but can handle undefined gracefully
export function useAuthSafe(): AuthContextType {
  const context = useContext(AuthContext);
  if (context === undefined) {
    return {
      userId: "system",
      siteId: null,
      organizationId: null,
      facilityIds: [],
      role: null,
      roleId: null,
      roles: [],
      capabilities: [],
      isProvisioned: false,
      needsOnboarding: false,
      isLoading: false,
      error: null,
      errorCode: null,
      hasCapability: () => false,
      hasAnyRole: () => false,
      refreshUserData: async () => {},
      applySyncedUser: () => {},
      authFetch: (input, init) => apiFetch(input, init),
    };
  }
  return context;
}
