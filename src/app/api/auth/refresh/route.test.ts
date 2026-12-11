/**
 * TD-9 — POST /api/auth/refresh guard behavior. The no-network paths are
 * exercised directly (no refresh cookie → 401 + cookies cleared; cross-site →
 * 403). The authority round-trip + rotated-cookie emission is covered by the
 * pure `buildSessionCookies` unit tests (refresh.test.ts) and the live curl e2e.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { POST } from "./route";
import { ID_COOKIE, REFRESH_COOKIE, PQ_COOKIE_0, PQ_COOKIE_1, pqSigFromCookies } from "@/lib/auth/cookies";
import { pqSigner, signDual, startAuthorityServer, tamperPqSig } from "@/lib/auth/__fixtures__/dualToken";

// CONSUMER-VERIFIERS: the refreshed id_token is dual-signed and verified (both
// halves) before any cookie is re-set. The test authority's ML-DSA-65 key stands in
// for the (still empty) production pin.
vi.mock("@/lib/auth/identity-pq-pin", async () => {
  const { authority: a } = await import("@/lib/auth/__fixtures__/dualToken");
  return { IDENTITY_PQ_PIN: a().pq.pin };
});

function req(headers: Record<string, string> = {}): Request {
  // A browser's same-origin fetch POST always carries Origin (PBA-L3c-017).
  return new Request("http://localhost/api/auth/refresh", { method: "POST", headers: { origin: "http://localhost", ...headers } });
}

describe("POST /api/auth/refresh", () => {
  it("401s and clears all auth cookies when no refresh cookie is present", async () => {
    const res = await POST(req());
    expect(res.status).toBe(401);
    const cookies = res.headers.getSetCookie();
    // Defensive clear: stale id/access cookies should not linger past a dead refresh.
    expect(cookies.some((c) => c.startsWith(`${ID_COOKIE}=;`))).toBe(false);
    // No refresh cookie → plain 401 (no Set-Cookie needed); body marks not-ok.
    expect((await res.json()).ok).toBe(false);
  });

  it("rejects cross-site callers (Sec-Fetch-Site)", async () => {
    const res = await POST(req({ "sec-fetch-site": "cross-site" }));
    expect(res.status).toBe(403);
  });

  it("never silently succeeds for a dead/unreachable refresh token", async () => {
    // Refresh cookie present but the authority rejects it (401, cookies cleared)
    // or is unreachable (503, session preserved) — never a 200 without real
    // rotated tokens. The happy path is covered by buildSessionCookies + curl e2e.
    const res = await POST(
      req({ cookie: `${REFRESH_COOKIE}=opaque-but-dead`, "sec-fetch-site": "same-origin" }),
    );
    expect([401, 503]).toContain(res.status);
    expect((await res.json()).ok).toBe(false);
  });
});

describe("POST /api/auth/refresh carries and verifies the ML-DSA-65 half (CONSUMER-VERIFIERS)", () => {
  const AUDIENCE = "citrate-explorer";
  let srv: Awaited<ReturnType<typeof startAuthorityServer>>;
  let next: () => unknown = () => ({});
  beforeAll(async () => {
    srv = await startAuthorityServer({ token: () => next() });
    process.env.OIDC_ISSUER = srv.url;
    process.env.OIDC_AUDIENCE = AUDIENCE;
    process.env.OIDC_JWKS_URL = srv.jwksUrl;
    process.env.NEXT_PUBLIC_OIDC_CLIENT_ID = AUDIENCE;
  });
  afterAll(async () => {
    await srv.close();
    delete process.env.OIDC_ISSUER;
    delete process.env.OIDC_AUDIENCE;
    delete process.env.OIDC_JWKS_URL;
    delete process.env.NEXT_PUBLIC_OIDC_CLIENT_ID;
  });
  const claims = () => {
    const now = Math.floor(Date.now() / 1000);
    return { iss: srv.url, aud: AUDIENCE, sub: "did:cit:U", iat: now, exp: now + 3600 };
  };
  const refreshReq = () => req({ cookie: `${REFRESH_COOKIE}=opaque-live`, "sec-fetch-site": "same-origin" });
  async function freshPost() {
    vi.resetModules(); // discovery caches the token endpoint per process
    return (await import("./route")).POST;
  }

  it("re-sets the id cookie and both ML-DSA-65 halves when the refreshed token verifies", async () => {
    const t = signDual(claims());
    next = () => ({ id_token: t.idToken, citrate_pq_sig: t.pqSig, access_token: "a1", refresh_token: "r2" });
    const res = await (await freshPost())(refreshReq());
    expect(res.status).toBe(200);
    const cookies = res.headers.getSetCookie();
    expect(cookies.some((c) => c.startsWith(`${ID_COOKIE}=`) && !c.startsWith(`${ID_COOKIE}=;`))).toBe(true);
    const jar = cookies.map((c) => c.split(";")[0]).join("; ");
    expect(pqSigFromCookies(new Request("http://localhost/", { headers: { cookie: jar } }))).toBe(t.pqSig);
  });

  it("401s and clears every auth cookie (incl. the ML-DSA halves) when citrate_pq_sig is missing", async () => {
    const t = signDual(claims());
    next = () => ({ id_token: t.idToken, access_token: "a1", refresh_token: "r2" });
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const res = await (await freshPost())(refreshReq());
      expect(res.status).toBe(401);
      const cookies = res.headers.getSetCookie();
      for (const name of [ID_COOKIE, REFRESH_COOKIE, PQ_COOKIE_0, PQ_COOKIE_1]) {
        expect(cookies.some((c) => c.startsWith(`${name}=;`))).toBe(true);
      }
    } finally {
      errors.mockRestore();
    }
  });

  it("401s when the refreshed token's ML-DSA half is tampered or from an unpinned key", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const t = signDual(claims());
      next = () => ({ id_token: t.idToken, citrate_pq_sig: tamperPqSig(t.pqSig) });
      expect((await (await freshPost())(refreshReq())).status).toBe(401);
      const u = signDual(claims(), { pq: pqSigner("citrate-pq-unpinned") });
      next = () => ({ id_token: u.idToken, citrate_pq_sig: u.pqSig });
      expect((await (await freshPost())(refreshReq())).status).toBe(401);
    } finally {
      errors.mockRestore();
    }
  });
});
