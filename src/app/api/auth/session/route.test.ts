/**
 * FUA-EXPLORER-04 (SECREM-02 WP 7.1) — /api/auth/session route behavior.
 * The handlers are plain web-standard Request→Response functions, exercised
 * directly: POST must set httpOnly SameSite=Strict cookies (and never echo the
 * token), DELETE must clear them server-side, GET must hydrate UI state from
 * the caller's own cookie, and cross-site mutating calls must be rejected.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { GET, POST, DELETE } from "./route";
import {
  ID_COOKIE,
  ACCESS_COOKIE,
  REFRESH_COOKIE,
  PQ_COOKIE_0,
  PQ_COOKIE_1,
  pqSigFromCookies,
} from "@/lib/auth/cookies";
import {
  authority,
  pqSigner,
  signDual,
  startAuthorityServer,
  tamperPqSig,
} from "@/lib/auth/__fixtures__/dualToken";

// CONSUMER-VERIFIERS: POST verifies both halves of the dual-signed id_token before
// it sets any cookie. The production pin is empty until the soak key sitting; this
// file pins the test authority's ML-DSA-65 key in its place.
vi.mock("@/lib/auth/identity-pq-pin", async () => {
  const { authority: a } = await import("@/lib/auth/__fixtures__/dualToken");
  return { IDENTITY_PQ_PIN: a().pq.pin };
});

const ISSUER = "https://auth.citrate.test";
const AUDIENCE = "citrate-explorer";
let srv: Awaited<ReturnType<typeof startAuthorityServer>>;
beforeAll(async () => {
  srv = await startAuthorityServer();
  process.env.OIDC_ISSUER = ISSUER;
  process.env.OIDC_AUDIENCE = AUDIENCE;
  process.env.OIDC_JWKS_URL = srv.jwksUrl;
});
afterAll(async () => {
  await srv.close();
});

function b64url(obj: unknown): string {
  return Buffer.from(JSON.stringify(obj)).toString("base64url");
}
/** Decode-only fixture for GET (display hydration never verifies). */
function mintToken(payload: Record<string, unknown>): string {
  return `${b64url({ alg: "RS256" })}.${b64url(payload)}.signature`;
}
/** A dual-signed identity token as the authority's /token response carries it. */
function tokens(payload: Record<string, unknown>): { id_token: string; citrate_pq_sig: string } {
  const { idToken, pqSig } = signDual({ iss: ISSUER, aud: AUDIENCE, iat: NOW - 5, ...payload });
  return { id_token: idToken, citrate_pq_sig: pqSig };
}
const NOW = Math.floor(Date.now() / 1000);

function post(body: unknown, headers: Record<string, string> = {}): Request {
  return new Request("http://localhost/api/auth/session", {
    method: "POST",
    // A browser's same-origin fetch POST always carries Origin (PBA-L3c-017).
    headers: { "content-type": "application/json", origin: "http://localhost", ...headers },
    body: JSON.stringify(body),
  });
}

describe("POST /api/auth/session", () => {
  it("sets httpOnly SameSite=Strict cookies for id + access tokens", async () => {
    const t = tokens({ sub: "user-1", exp: NOW + 3600 });
    const access = mintToken({ scope: "openid", exp: NOW + 3600 });
    const res = await POST(post({ ...t, access_token: access }));
    expect(res.status).toBe(200);
    const cookies = res.headers.getSetCookie();
    // id + access + the two halves of the ML-DSA-65 detached signature.
    expect(cookies).toHaveLength(4);
    const idCookie = cookies.find((c) => c.startsWith(`${ID_COOKIE}=`));
    const accessCookie = cookies.find((c) => c.startsWith(`${ACCESS_COOKIE}=`));
    expect(idCookie).toBeDefined();
    expect(accessCookie).toBeDefined();
    for (const c of cookies) {
      expect(c).toContain("HttpOnly");
      expect(c).toContain("SameSite=Strict");
    }
    // Body never echoes the token back.
    expect(await res.text()).not.toContain(t.id_token);
  });

  it("accepts an OPAQUE access token (the authority issues opaque, not JWT)", async () => {
    // Real-world panva opaque access token: base64url-ish, no dots, ~43 chars.
    const t = tokens({ sub: "user-1", exp: NOW + 3600 });
    const opaqueAccess = "qDcR8Uz1Kisfn5q5PIDS4k0zCugIfIWHUpZdnDuLUDA";
    const res = await POST(post({ ...t, access_token: opaqueAccess }));
    expect(res.status).toBe(200);
    const cookies = res.headers.getSetCookie();
    expect(cookies.some((c) => c.startsWith(`${ID_COOKIE}=`))).toBe(true);
    expect(cookies.some((c) => c.startsWith(`${ACCESS_COOKIE}=`))).toBe(true);
  });

  it("stores the refresh token in a third cookie with the 14-day TTL (TD-9)", async () => {
    const t = tokens({ sub: "user-1", exp: NOW + 3600 });
    const res = await POST(
      post({ ...t, access_token: "opaqueAccess", refresh_token: "opaqueRefresh" }),
    );
    expect(res.status).toBe(200);
    const cookies = res.headers.getSetCookie();
    const refresh = cookies.find((c) => c.startsWith(`${REFRESH_COOKIE}=`));
    expect(refresh).toBeDefined();
    expect(refresh).toContain("HttpOnly");
    expect(refresh).toContain(`Max-Age=${14 * 24 * 3600}`);
    // No refresh token → no refresh cookie.
    const none = await POST(post({ ...t }));
    expect(none.headers.getSetCookie().some((c) => c.startsWith(`${REFRESH_COOKIE}=`))).toBe(false);
  });

  it("rejects a malformed refresh token", async () => {
    const t = tokens({ sub: "u", exp: NOW + 3600 });
    expect((await POST(post({ ...t, refresh_token: "has space" }))).status).toBe(400);
  });

  it("caps the cookie lifetime at the token exp (and at 24h)", async () => {
    const res = await POST(post(tokens({ sub: "u", exp: NOW + 120 })));
    const [cookie] = res.headers.getSetCookie();
    const maxAge = Number(/Max-Age=(\d+)/.exec(cookie)?.[1]);
    expect(maxAge).toBeGreaterThan(0);
    expect(maxAge).toBeLessThanOrEqual(121);

    const far = await POST(post(tokens({ sub: "u", exp: NOW + 10 * 86400 })));
    const farAge = Number(/Max-Age=(\d+)/.exec(far.headers.getSetCookie()[0])?.[1]);
    expect(farAge).toBeLessThanOrEqual(24 * 3600);
  });

  it("rejects a non-JWT or missing id_token", async () => {
    expect((await POST(post({ id_token: "not a jwt" }))).status).toBe(400);
    expect((await POST(post({}))).status).toBe(400);
  });

  it("rejects a malformed access token (whitespace / oversize), not an opaque one", async () => {
    const t = tokens({ sub: "u", exp: NOW + 3600 });
    // Whitespace is outside the opaque-token charset.
    expect((await POST(post({ ...t, access_token: "has space" }))).status).toBe(400);
    // Oversize (>8192) is rejected.
    expect(
      (await POST(post({ ...t, access_token: "a".repeat(8193) }))).status,
    ).toBe(400);
  });

  it("rejects cross-site callers (Sec-Fetch-Site)", async () => {
    const res = await POST(
      post(tokens({ sub: "u", exp: NOW + 3600 }), { "sec-fetch-site": "cross-site" }),
    );
    expect(res.status).toBe(403);
  });

  // --- CONSUMER-VERIFIERS: session establishment verifies BOTH halves --------

  it("stores the ML-DSA-65 detached signature in two cookies that join back exactly", async () => {
    const t = tokens({ sub: "u", exp: NOW + 3600 });
    const res = await POST(post(t));
    expect(res.status).toBe(200);
    const cookies = res.headers.getSetCookie();
    const idAge = /Max-Age=(\d+)/.exec(cookies.find((c) => c.startsWith(`${ID_COOKIE}=`))!)?.[1];
    for (const name of [PQ_COOKIE_0, PQ_COOKIE_1]) {
      const c = cookies.find((x) => x.startsWith(`${name}=`));
      expect(c).toBeDefined();
      expect(c).toContain("HttpOnly");
      expect(c).toContain("SameSite=Strict");
      expect(/Max-Age=(\d+)/.exec(c!)?.[1]).toBe(idAge); // same lifetime as the id cookie
      expect(c!.length).toBeLessThan(4096);
    }
    const jar = cookies.map((c) => c.split(";")[0]).join("; ");
    expect(pqSigFromCookies(new Request("http://localhost/", { headers: { cookie: jar } }))).toBe(t.citrate_pq_sig);
  });

  it("refuses (401, no cookies) an id_token without citrate_pq_sig", async () => {
    const t = tokens({ sub: "u", exp: NOW + 3600 });
    const res = await POST(post({ id_token: t.id_token }));
    expect(res.status).toBe(401);
    expect(res.headers.getSetCookie()).toHaveLength(0);
  });

  it("refuses (401, no cookies) a forged signature, a tampered ML-DSA half or an unpinned key", async () => {
    const forged = { id_token: mintToken({ iss: ISSUER, aud: AUDIENCE, sub: "u", exp: NOW + 3600 }), citrate_pq_sig: tokens({ sub: "u", exp: NOW + 3600 }).citrate_pq_sig };
    const t = tokens({ sub: "u", exp: NOW + 3600 });
    const tampered = { ...t, citrate_pq_sig: tamperPqSig(t.citrate_pq_sig) };
    const u = signDual({ iss: ISSUER, aud: AUDIENCE, sub: "u", exp: NOW + 3600 }, { pq: pqSigner("citrate-pq-unpinned") });
    const unpinned = { id_token: u.idToken, citrate_pq_sig: u.pqSig };
    for (const body of [forged, tampered, unpinned]) {
      const res = await POST(post(body));
      expect(res.status).toBe(401);
      expect(res.headers.getSetCookie()).toHaveLength(0);
    }
  });

  it("refuses a token minted for another audience or already expired", async () => {
    expect((await POST(post(tokens({ sub: "u", aud: "other-rp", exp: NOW + 3600 })))).status).toBe(401);
    expect((await POST(post(tokens({ sub: "u", exp: NOW - 60 })))).status).toBe(401);
  });

  it("refuses every token while the build pins no ML-DSA-65 key", async () => {
    vi.resetModules();
    vi.doMock("@/lib/auth/identity-pq-pin", () => ({ IDENTITY_PQ_PIN: "" }));
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const fresh = await import("./route");
      const res = await fresh.POST(post(tokens({ sub: "u", exp: NOW + 3600 })));
      expect(res.status).toBe(401);
      expect(res.headers.getSetCookie()).toHaveLength(0);
      expect(errors.mock.calls.map((a) => String(a[0])).join("\n")).toMatch(/pins no identity ML-DSA-65 key/);
    } finally {
      errors.mockRestore();
      vi.doMock("@/lib/auth/identity-pq-pin", () => ({ IDENTITY_PQ_PIN: authority().pq.pin }));
    }
  });
});

describe("GET /api/auth/session", () => {
  it("returns authenticated:false with no cookie", async () => {
    const res = await GET(new Request("http://localhost/api/auth/session"));
    expect(await res.json()).toEqual({ authenticated: false });
  });

  it("hydrates sub + lower-cased wallet from the cookie's claims", async () => {
    const token = mintToken({
      sub: "did:cit:User-1",
      wallet_address: "0xABCDEF0000000000000000000000000000000001",
      exp: NOW + 3600,
    });
    const res = await GET(
      new Request("http://localhost/api/auth/session", {
        headers: { cookie: `${ID_COOKIE}=${encodeURIComponent(token)}` },
      }),
    );
    const j = await res.json();
    expect(j.authenticated).toBe(true);
    expect(j.sub).toBe("did:cit:User-1"); // verbatim — sub is case-sensitive (SR-0)
    expect(j.walletAddress).toBe("0xabcdef0000000000000000000000000000000001");
  });

  it("returns the id-token exp so the client can schedule a silent refresh (TD-9)", async () => {
    const token = mintToken({ sub: "u", exp: NOW + 1234 });
    const res = await GET(
      new Request("http://localhost/api/auth/session", {
        headers: { cookie: `${ID_COOKIE}=${encodeURIComponent(token)}` },
      }),
    );
    expect((await res.json()).exp).toBe(NOW + 1234);
  });
});

describe("DELETE /api/auth/session", () => {
  it("clears both cookies server-side (Max-Age=0, still HttpOnly)", async () => {
    const res = await DELETE(new Request("http://localhost/api/auth/session", { method: "DELETE" }));
    expect(res.status).toBe(200);
    const cookies = res.headers.getSetCookie();
    expect(cookies.some((c) => c.startsWith(`${ID_COOKIE}=;`))).toBe(true);
    expect(cookies.some((c) => c.startsWith(`${ACCESS_COOKIE}=;`))).toBe(true);
    expect(cookies.some((c) => c.startsWith(`${REFRESH_COOKIE}=;`))).toBe(true);
    // CONSUMER-VERIFIERS: the ML-DSA-65 signature halves go with the id cookie.
    expect(cookies.some((c) => c.startsWith(`${PQ_COOKIE_0}=;`))).toBe(true);
    expect(cookies.some((c) => c.startsWith(`${PQ_COOKIE_1}=;`))).toBe(true);
    for (const c of cookies) {
      expect(c).toContain("Max-Age=0");
      expect(c).toContain("HttpOnly");
    }
  });

  it("rejects cross-site callers", async () => {
    const res = await DELETE(
      new Request("http://localhost/api/auth/session", {
        method: "DELETE",
        headers: { "sec-fetch-site": "cross-site" },
      }),
    );
    expect(res.status).toBe(403);
  });
});
