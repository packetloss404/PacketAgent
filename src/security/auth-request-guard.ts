import type { Context } from "hono";

/**
 * Guards the unauthenticated credential endpoints (sign-in and registration).
 *
 * These routes sit outside the `/api/app/*` mutation guard because the caller
 * has no session yet, so the CSRF token check used there cannot apply. Without
 * a check, a cross-site page could submit a `text/plain` form to them and sign
 * the victim's browser into an account the attacker controls (login CSRF).
 *
 * The guard therefore:
 *   - rejects a browser request whose `Sec-Fetch-Site` says it came from
 *     another site or origin (`same-origin` and `none` are allowed);
 *   - rejects a request whose `Origin` does not match the host it was sent to,
 *     using the same host comparison as the private mutation guard; and
 *   - requires an `application/json` body, which a cross-site HTML form cannot
 *     send and which forces a CORS preflight for scripted cross-origin calls.
 *
 * Requests with neither header (API clients, CLIs, server-to-server) are
 * accepted as before, provided they send JSON.
 */
export function rejectCrossSiteAuthRequestOrThrow(c: Context): void {
  const fetchSite = c.req.header("sec-fetch-site")?.trim().toLowerCase();
  if (fetchSite && fetchSite !== "same-origin" && fetchSite !== "none") {
    throw authGuardError(403, "cross-origin requests are not allowed");
  }

  const origin = c.req.header("origin");
  if (origin !== undefined) {
    let originHost: string | null = null;
    try {
      originHost = new URL(origin).host;
    } catch {
      originHost = null;
    }
    if (!originHost || originHost !== originComparisonHost(c)) {
      throw authGuardError(403, "cross-origin requests are not allowed");
    }
  }

  if (!isJsonContentType(c.req.header("content-type"))) {
    throw authGuardError(415, "content-type must be application/json");
  }
}

function isJsonContentType(value: string | undefined): boolean {
  const mediaType = value?.split(";")[0]?.trim().toLowerCase();
  return mediaType === "application/json";
}

function originComparisonHost(c: Context): string {
  if (trustedProxyEnabled())
    return c.req.header("x-forwarded-host") ?? c.req.header("host") ?? new URL(c.req.url).host;
  return c.req.header("host") ?? new URL(c.req.url).host;
}

function trustedProxyEnabled(): boolean {
  return ["1", "true", "yes"].includes(
    (process.env.PACKETAGENT_TRUST_PROXY ?? "").trim().toLowerCase(),
  );
}

function authGuardError(status: number, message: string) {
  return Object.assign(new Error(message), { status });
}
