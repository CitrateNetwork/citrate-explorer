/**
 * Server-side session verification — the server half of the auth seam.
 *
 * `verifySession(req)` is the ONLY identity check API routes call. It returns a
 * normalized {@link AuthSession} regardless of the concrete issuer:
 *  - `oidc`  — verify a Citrate-issued identity token: BOTH its RS256 half
 *    (authority JWKS) and its detached ML-DSA-65 half (key pinned in this build;
 *    CONSUMER-VERIFIERS), checking issuer + audience + expiry, then read the
 *    (provisional) sub + wallet claims.
 *  - `mock`  — dev only: decode an unsigned mock token / dev header. `required:false`
 *    so the app runs locally without an authority.
 *  - `privy` — optional: the existing Privy flow, dynamically imported so no
 *    Privy code is referenced unless explicitly selected (the engineer's rule:
 *    zero Privy-specific calls outside this module).
 *
 * Data source (Rule 11): the Bearer JWT (+ X-Citrate-PQ-Sig) or the httpOnly
 * cookies, verified against the configured JWKS (RSA) and the pinned ML-DSA-65 key.
 */
import { ID_COOKIE, cookieValue, looksLikePqSig, pqSigFromCookies } from "./cookies";
import { identityConfig, logIdentityRefusal, verifyIdentityToken } from "./identity-token";
import type { AuthSession } from "./types";
import { parseKycStatus, parseEntitlement } from "./entitlement";

/**
 * WEB-1 (SECREM-01, pre-audit 2026-06-09): the server-side mode resolution is
 * fail-closed. The previous default (`|| "mock"`) meant an undeployed/unset
 * NEXT_PUBLIC_AUTH_MODE silently accepted FORGED, UNSIGNED bearer tokens in
 * production — any caller could become any user. Now:
 *  - unset or unrecognized mode  → `oidc` (rejects everything until a JWKS is
 *    configured — fail closed, never fail open);
 *  - `mock` in production        → disabled (every request unauthenticated)
 *    unless the operator explicitly sets ALLOW_MOCK_AUTH=1.
 * Exported for direct unit testing of the resolution matrix.
 */
export type ServerAuthMode = "oidc" | "privy" | "mock" | "mock-disabled";
export function resolveServerAuthMode(
  env: Record<string, string | undefined> = process.env,
): ServerAuthMode {
  const requested = env.NEXT_PUBLIC_AUTH_MODE;
  if (requested === "oidc" || requested === "privy") return requested;
  if (requested === "mock") {
    if (env.NODE_ENV === "production" && env.ALLOW_MOCK_AUTH !== "1") {
      return "mock-disabled";
    }
    return "mock";
  }
  // Unset or unknown value: fail closed onto the verifying path.
  return "oidc";
}

const MODE = resolveServerAuthMode();

let warnedMockDisabled = false;

const claimSub = () =>
  process.env.AUTH_CLAIM_SUB || process.env.NEXT_PUBLIC_AUTH_CLAIM_SUB || "sub";
const claimWallet = () =>
  process.env.AUTH_CLAIM_WALLET ||
  process.env.NEXT_PUBLIC_AUTH_CLAIM_WALLET ||
  "wallet_address";

/**
 * The caller's credential: the Authorization Bearer header when present,
 * otherwise the httpOnly session cookie (FUA-EXPLORER-04 — tokens moved out of
 * localStorage, so the browser now carries them as SameSite=Strict cookies and
 * sends no header). Both paths feed the SAME verification below; the cookie is
 * transport, not trust.
 */
export function tokenFromRequest(req: Request): string | null {
  const header = req.headers.get("authorization")?.replace(/^Bearer\s+/i, "");
  if (header) return header;
  return cookieValue(req, ID_COOKIE);
}

function bearer(req: Request): string | null {
  return tokenFromRequest(req);
}

/**
 * The detached ML-DSA-65 signature that goes with `tokenFromRequest`'s token,
 * from the SAME transport: the `X-Citrate-PQ-Sig` header for a Bearer caller
 * (service-to-service), the two httpOnly halves for the cookie transport. A
 * Bearer token never borrows the cookie signature. Null when absent.
 */
export function pqSigFromRequest(req: Request): string | null {
  const header = req.headers.get("authorization")?.replace(/^Bearer\s+/i, "");
  if (header) {
    const sig = req.headers.get("x-citrate-pq-sig");
    return looksLikePqSig(sig) ? sig : null;
  }
  return pqSigFromCookies(req);
}

// --- OIDC (real authority) --------------------------------------------------

let warnedOidcConfig = false;

/**
 * FUA-EXPLORER-01 (SECREM-02): the issuer + audience MUST be enforced. The old
 * code passed `process.env.OIDC_ISSUER || undefined` / `... AUDIENCE || undefined`
 * to `jwtVerify`, so when either env was unset that claim was NOT checked — any
 * token signed by a key in the configured JWKS was accepted regardless of which
 * relying party it was minted for, breaking per-RP token isolation
 * (auth.citrate.ai is a shared authority across explorer/dashboard/gui). We now
 * require both (and the JWKS URL) and fail closed (reject every token, loudly)
 * when any is missing — never skip a check.
 */
async function verifyOidc(req: Request): Promise<AuthSession> {
  const token = bearer(req);
  if (!token) return { required: true, authenticated: false };
  const cfg = identityConfig();
  if (!cfg) {
    if (!warnedOidcConfig) {
      warnedOidcConfig = true;
      console.error(
        "[auth] OIDC_ISSUER, OIDC_AUDIENCE and OIDC_JWKS_URL must all be set in oidc mode; " +
          "refusing all tokens until configured (fail closed, pre-audit " +
          "FUA-EXPLORER-01). A token minted for a different relying party must " +
          "never be accepted here.",
      );
    }
    return { required: true, authenticated: false };
  }
  let payload: Record<string, unknown>;
  try {
    // CONSUMER-VERIFIERS: RS256 AND the pinned ML-DSA-65 half, then iss/aud/exp.
    payload = await verifyIdentityToken(token, pqSigFromRequest(req), cfg);
  } catch (e) {
    logIdentityRefusal("session", e);
    return { required: true, authenticated: false };
  }
  const sub = payload[claimSub()] as string | undefined;
  const walletAddress = (payload[claimWallet()] as string | undefined)?.toLowerCase();
  return {
    required: true,
    authenticated: Boolean(sub),
    sub,
    walletAddress,
    kycStatus: parseKycStatus(payload),
    entitlement: parseEntitlement(payload),
  };
}

// --- Mock issuer (dev) ------------------------------------------------------

function verifyMock(req: Request): AuthSession {
  // Accept either the client mock token (unsigned base64url JSON) or a dev header.
  const token = bearer(req);
  if (token) {
    try {
      const json = JSON.parse(Buffer.from(token, "base64url").toString("utf8"));
      const sub = json[claimSub()] ?? json.sub;
      const walletAddress = (json[claimWallet()] ?? json.wallet_address)?.toLowerCase();
      if (sub || walletAddress) {
        return {
          required: false,
          authenticated: true,
          sub,
          walletAddress,
          kycStatus: parseKycStatus(json),
          entitlement: parseEntitlement(json),
        };
      }
    } catch {
      /* fall through to header */
    }
  }
  const devAddr = req.headers.get("x-citrate-dev-address")?.toLowerCase();
  if (devAddr) {
    return { required: false, authenticated: true, sub: `dev:${devAddr}`, walletAddress: devAddr };
  }
  // Dev gate is open: unauthenticated calls are allowed (no enforcement).
  return { required: false, authenticated: false };
}

export async function verifySession(req: Request): Promise<AuthSession> {
  if (MODE === "oidc") return verifyOidc(req);
  if (MODE === "privy") {
    const { verifyPrivy } = await import("./adapters/privy.server");
    return verifyPrivy(req);
  }
  if (MODE === "mock-disabled") {
    // WEB-1: mock requested in production without the explicit
    // ALLOW_MOCK_AUTH=1 opt-in. Hard-fail every request rather than
    // trust unsigned tokens.
    if (!warnedMockDisabled) {
      warnedMockDisabled = true;
      console.error(
        "[auth] NEXT_PUBLIC_AUTH_MODE=mock is DISABLED in production " +
          "(forged-token risk, pre-audit WEB-1). All requests are " +
          "unauthenticated. Set NEXT_PUBLIC_AUTH_MODE=oidc, or set " +
          "ALLOW_MOCK_AUTH=1 only for a non-public staging deploy.",
      );
    }
    return { required: true, authenticated: false };
  }
  return verifyMock(req);
}

/** Convenience for routes: the caller's wallet address, or null when unauthenticated. */
export function sessionAddress(s: AuthSession): string | null {
  return s.walletAddress ?? null;
}

/**
 * The canonical owner key for all per-user data (SR-0): the stable OIDC `subject`,
 * NOT the wallet address. Returned VERBATIM — `sub` is a case-sensitive opaque
 * identifier; never lower-case it. Null only when unauthenticated, so email/social/
 * passkey identities with no wallet are first-class owners.
 */
export function sessionOwner(s: AuthSession): string | null {
  return s.sub ?? null;
}

/**
 * Resolve the owner for a request in one call — the pattern every authed route
 * uses. Returns the subject string, or null when the caller is unauthenticated
 * (in an auth-enforcing deployment). In open dev (`required:false`) an
 * unauthenticated caller also yields null, so routes uniformly 401 on null.
 */
export async function requireOwner(req: Request): Promise<string | null> {
  const auth = await verifySession(req);
  if (auth.required && !auth.authenticated) return null;
  return sessionOwner(auth);
}
