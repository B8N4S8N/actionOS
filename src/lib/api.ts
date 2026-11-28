export type AuthTokenProvider = () => Promise<string | null>;

let registeredTokenProvider: AuthTokenProvider | null = null;
let activeOrganizationId: string | null = null;

/**
 * Registers the active Clerk session token provider (typically `useAuth().getToken`).
 */
export function setAuthTokenProvider(provider: AuthTokenProvider | null): void {
  registeredTokenProvider = provider;
}

export function clearAuthTokenProvider(): void {
  registeredTokenProvider = null;
}

export function setActiveOrganizationId(organizationId: string | null): void {
  activeOrganizationId = organizationId;
}

export function getActiveOrganizationId(): string | null {
  return activeOrganizationId;
}

export interface ApiFetchOptions extends RequestInit {
  /**
   * Explicit bearer token override; when omitted, resolves via the registered
   * Clerk `getToken` provider.
   */
  token?: string | null;
  /**
   * Optional explicit tenant header override (`X-Organization-Id`).
   */
  organizationId?: string | null;
}

/**
 * Centralized authenticated `fetch` wrapper that attaches Clerk's Bearer token
 * (`Authorization: Bearer <clerkSessionToken>`) to API requests.
 */
export async function apiFetch(
  input: RequestInfo | URL,
  init: ApiFetchOptions = {}
): Promise<Response> {
  const { token: explicitToken, organizationId, headers: initHeaders, ...rest } = init;
  const headers = new Headers(initHeaders);

  if (!headers.has("Authorization")) {
    let bearerToken = explicitToken;
    if (bearerToken === undefined && registeredTokenProvider) {
      try {
        bearerToken = await registeredTokenProvider();
      } catch (err) {
        console.error("[apiFetch] Failed to obtain Clerk session token:", err);
        bearerToken = null;
      }
    }
    if (bearerToken) {
      headers.set("Authorization", `Bearer ${bearerToken}`);
    }
  }

  const orgId = organizationId !== undefined ? organizationId : activeOrganizationId;
  if (orgId && !headers.has("X-Organization-Id")) {
    headers.set("X-Organization-Id", orgId);
  }

  return fetch(input, {
    ...rest,
    headers,
  });
}

export function createAuthenticatedFetch(getToken: AuthTokenProvider) {
  return async (input: RequestInfo | URL, init: ApiFetchOptions = {}): Promise<Response> => {
    const token = init.token !== undefined ? init.token : await getToken();
    return apiFetch(input, { ...init, token });
  };
}
