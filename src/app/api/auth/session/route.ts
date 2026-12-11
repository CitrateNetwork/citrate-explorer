/**
 * Session cookie endpoint (SECREM-02 WP 7.1, closes FUA-EXPLORER-04).
 *
 * The OIDC tokens used to live in localStorage — readable by ANY injected
 * script. They now live in httpOnly cookies that scripts can never read:
 *
 *  - POST   {"id_token", "citrate_pq_sig", "access_token"?, "refresh_token"?}
 *    → sets the cookies. Called once by /auth/callback right after the PKCE
 *    code exchange. CONSUMER-VERIFIERS: the handler VERIFIES the identity token
 *    before setting anything (RS256 under the authority JWKS AND ML-DSA-65
 *    under the pinned key, then iss/aud/exp); a missing or failing half is a
 *    401 with no cookies. The detached ML-DSA-65 signature is stored in two
 *    httpOnly halves next to the id cookie, and `verifySession` re-verifies
 *    both halves on EVERY request.
 *  - DELETE → clears the auth cookies (incl. the ML-DSA-65 halves) (server-side logout) and best-effort ends
 *    the session AT THE AUTHORITY with the access token (which the client can
 *    no longer do itself — it can't read the httpOnly cookie).
 *  - GET    → UI hydration: {authenticated, sub, walletAddress} DECODED (not
 *    verified) from the caller's own cookie. Display-only; every API route
 *    still verifies cryptographically via `verifySession`.
 *
 * CSRF: cookies are SameSite=Strict, and the mutating verbs go through
 * checkSameOrigin (Origin + Sec-Fetch-Site; login also needs a JSON body).
 */
import {
  ID_COOKIE,
  ACCESS_COOKIE,
  REFRESH_COOKIE,
  REFRESH_MAX_AGE,
  cookieValue,
  decodeJwtPayload,
  looksLikeJwt,
  looksLikeOpaqueToken,
  serializeAuthCookie,
  clearAuthCookie,
  pqSigCookies,
  clearPqSigCookies,
} from "@/lib/auth/cookies";
import { identityConfig, logIdentityRefusal, verifyIdentityToken } from "@/lib/auth/identity-token";
import { serverOidcEndpoints, serverClientId } from "@/lib/auth/discovery.server";
import { checkSameOrigin } from "@/lib/security/sameOrigin";

export const runtime = "nodejs";


export async function POST(req: Request): Promise<Response> {
  // PBA-L3c-017/-018: Origin + Sec-Fetch-Site (and, for login, a JSON body
  // and a mandatory browser signal) — closes login CSRF and same-site forgery.
  const csrf = checkSameOrigin(req, { requireJson: true, requireBrowserSignal: true });
  if (csrf) return csrf;
  let body: {
    id_token?: unknown;
    citrate_pq_sig?: unknown;
    access_token?: unknown;
    refresh_token?: unknown;
  };
  try {
    body = await req.json();
  } catch {
    return Response.json({ error: "invalid JSON body" }, { status: 400 });
  }
  const idToken = typeof body.id_token === "string" ? body.id_token : null;
  const accessToken = typeof body.access_token === "string" ? body.access_token : null;
  const refreshToken = typeof body.refresh_token === "string" ? body.refresh_token : null;
  if (!idToken || !looksLikeJwt(idToken)) {
    return Response.json({ error: "id_token must be a JWT" }, { status: 400 });
  }
  // The access + refresh tokens are OPAQUE by OAuth design (the authority issues
  // opaque tokens, not JWTs) — accept any well-formed token, just not garbage.
  if (accessToken && !looksLikeOpaqueToken(accessToken)) {
    return Response.json({ error: "access_token is malformed" }, { status: 400 });
  }
  if (refreshToken && !looksLikeOpaqueToken(refreshToken)) {
    return Response.json({ error: "refresh_token is malformed" }, { status: 400 });
  }

  // CONSUMER-VERIFIERS: verify BOTH halves (and iss/aud/exp) before any cookie.
  const pqSig = typeof body.citrate_pq_sig === "string" ? body.citrate_pq_sig : null;
  const cfg = identityConfig();
  let claims: Record<string, unknown>;
  try {
    if (!cfg) throw new Error("identity verification is not configured");
    claims = await verifyIdentityToken(idToken, pqSig, cfg);
  } catch (e) {
    logIdentityRefusal("session-establish", e);
    return Response.json({ error: "identity token refused" }, { status: 401 });
  }

  // Cookie lifetime tracks the token's own exp (capped at 24h, floor 60s);
  // the per-request verification is still what actually enforces expiry.
  const now = Math.floor(Date.now() / 1000);
  const exp = typeof claims.exp === "number" ? claims.exp : now + 3600;
  const maxAge = Math.min(Math.max(exp - now, 60), 24 * 3600);

  const headers = new Headers({ "content-type": "application/json" });
  headers.append("set-cookie", serializeAuthCookie(ID_COOKIE, idToken, maxAge));
  for (const c of pqSigCookies(pqSig as string, maxAge)) headers.append("set-cookie", c);
  if (accessToken) {
    headers.append("set-cookie", serializeAuthCookie(ACCESS_COOKIE, accessToken, maxAge));
  }
  if (refreshToken) {
    // The refresh cookie outlives the id/access cookies (TD-9 silent renewal):
    // its lifetime tracks the authority RefreshToken TTL, not the 1h id token.
    headers.append("set-cookie", serializeAuthCookie(REFRESH_COOKIE, refreshToken, REFRESH_MAX_AGE));
  }
  return new Response(JSON.stringify({ ok: true }), { status: 200, headers });
}

export async function GET(req: Request): Promise<Response> {
  const idToken = cookieValue(req, ID_COOKIE);
  if (!idToken) {
    return Response.json({ authenticated: false }, { status: 200 });
  }
  const claims = decodeJwtPayload(idToken) ?? {};
  const subClaim = process.env.NEXT_PUBLIC_AUTH_CLAIM_SUB || "sub";
  const walletClaim = process.env.NEXT_PUBLIC_AUTH_CLAIM_WALLET || "wallet_address";
  const sub = typeof claims[subClaim] === "string" ? (claims[subClaim] as string) : undefined;
  const walletAddress =
    typeof claims[walletClaim] === "string"
      ? (claims[walletClaim] as string).toLowerCase()
      : undefined;
  // `exp` lets the client schedule a silent /api/auth/refresh just before the id
  // token expires (TD-9). Display-only hint; expiry is still enforced by JWKS
  // verification on every API request.
  const exp = typeof claims.exp === "number" ? (claims.exp as number) : undefined;
  return Response.json(
    { authenticated: Boolean(sub), sub, walletAddress, exp },
    { status: 200 },
  );
}

export async function DELETE(req: Request): Promise<Response> {
  // PBA-L3c-017/-018: Origin + Sec-Fetch-Site (and, for login, a JSON body
  // and a mandatory browser signal) — closes login CSRF and same-site forgery.
  const csrf = checkSameOrigin(req);
  if (csrf) return csrf;
  // Best-effort authority logout (TD-5b cascade): the access token lives only
  // in the httpOnly cookie now, so the server makes the /logout call the
  // client used to make. Never blocks the local logout.
  const access = cookieValue(req, ACCESS_COOKIE);
  const refresh = cookieValue(req, REFRESH_COOKIE);
  const issuer = (
    process.env.OIDC_ISSUER ||
    process.env.NEXT_PUBLIC_OIDC_ISSUER ||
    ""
  ).replace(/\/$/, "");
  if (access && issuer) {
    try {
      await fetch(`${issuer}/logout`, {
        method: "POST",
        headers: { authorization: `Bearer ${access}` },
        signal: AbortSignal.timeout(3000),
      });
    } catch {
      /* authority unreachable — local logout still proceeds */
    }
  }
  // Revoke the (14d) refresh token so it can't outlive logout. Best-effort; the
  // local cookie clear below is what the user actually sees.
  if (refresh) {
    try {
      const { revocation } = await serverOidcEndpoints();
      if (revocation) {
        await fetch(revocation, {
          method: "POST",
          headers: { "content-type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({
            token: refresh,
            token_type_hint: "refresh_token",
            client_id: serverClientId(),
          }),
          signal: AbortSignal.timeout(3000),
        });
      }
    } catch {
      /* authority unreachable — local logout still proceeds */
    }
  }
  const headers = new Headers({ "content-type": "application/json" });
  headers.append("set-cookie", clearAuthCookie(ID_COOKIE));
  headers.append("set-cookie", clearAuthCookie(ACCESS_COOKIE));
  headers.append("set-cookie", clearAuthCookie(REFRESH_COOKIE));
  for (const c of clearPqSigCookies()) headers.append("set-cookie", c);
  return new Response(JSON.stringify({ ok: true }), { status: 200, headers });
}
