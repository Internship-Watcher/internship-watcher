type Viewer = { id: string; email?: string; user_metadata?: Record<string, unknown> };
type AuthFailure = { name: string; code?: string };
type Result<T> = Promise<{ data: T; error: AuthFailure | null }>;
type Auth = {
  getSession: () => Result<{ session: { access_token: string } | null }>;
  getUser: (token: string) => Result<{ user: Viewer | null }>;
};

export function sessionCookieName(url: string) {
  return `sb-${new URL(url).hostname.split(".")[0]}-auth-token`;
}

export function hasSessionCookie(cookies: { name: string }[], name: string) {
  return cookies.some(cookie => cookie.name === name ||
    (cookie.name.startsWith(name + ".") && /^\d+$/.test(cookie.name.slice(name.length + 1))));
}

const REFRESH_REFUSED = "refresh_not_allowed";

/** The session couldn't be checked, so its cookie may still be good. A rejected session is not this. */
export function sessionUnavailable(error: AuthFailure | null | undefined) {
  return error?.name === "AuthRetryableFetchError" || error?.code === REFRESH_REFUSED;
}

const refreshEndpoint = (url: string) => new URL(url.replace(/\/$/, "") + "/auth/v1/token?grant_type=refresh_token").href;

/** Only a successful Auth server refresh can supply this receipt. */
export function trackRefresh(url: string) {
  let receipt: { access_token: string; user: Viewer } | undefined;
  const endpoint = refreshEndpoint(url);
  return {
    fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
      const response = await fetch(input, init);
      if (String(input) === endpoint && init?.method === "POST" && response.ok) {
        const body = await response.clone().json().catch(() => null);
        if (typeof body?.access_token === "string" && typeof body?.user?.id === "string") receipt = body;
      }
      return response;
    },
    user: (token: string) => receipt?.access_token === token ? receipt?.user : undefined,
  };
}

/**
 * Pages cannot write cookies, so a refresh there would lose the rotated session. Middleware
 * refreshes before the page renders. If that failed, the page reports a session error instead.
 */
export function refuseRefresh(url: string): typeof fetch {
  const endpoint = refreshEndpoint(url);
  return async (input, init) => String(input) === endpoint
    ? Response.json({ error_code: REFRESH_REFUSED, message: "Pages cannot refresh a session" }, { status: 400 })
    : fetch(input, init);
}

/** The SDK retries a failed refresh for up to 30 seconds. Vercel stops a request after 25. */
export function limitRefresh(url: string, ms = 5000): typeof fetch {
  const refuse = refuseRefresh(url);
  let deadline: number | undefined;
  return (input, init) => {
    deadline ??= Date.now() + ms;
    return (Date.now() < deadline ? fetch : refuse)(input, init);
  };
}

export async function verifyViewer(auth: Auth, refreshedUser: (token: string) => Viewer | undefined = () => undefined) {
  const { data: { session }, error } = await auth.getSession();
  if (!session || error) return { user: null, error };
  // The access token read from a cookie is just input to verification. Never use session.user.
  const refreshed = refreshedUser(session.access_token);
  if (refreshed) return { user: refreshed, error: null };
  const result = await auth.getUser(session.access_token);
  return { user: result.data.user, error: result.error };
}

export function viewerDisplay(user: Viewer) {
  return { id: user.id, email: user.email ?? "",
    name: String(user.user_metadata?.full_name ?? user.user_metadata?.name ?? user.email ?? "Account") };
}
