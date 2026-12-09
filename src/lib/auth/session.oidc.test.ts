/**
 * OIDC relying-party verification seam — the deliverable gate for wiring
 * citrate-explorer as a registered RP of the Citrate identity authority.
 *
 * This is a HERMETIC, headless proof that `verifySession` (oidc mode) correctly
 * verifies authority-shaped ID tokens against a JWKS:
 *  - mint an RS256 RSA-3072 keypair and an ML-DSA-65 keypair with node:crypto
 *    (CONSUMER-VERIFIERS: identity tokens are dual-signed; the ML-DSA-65 key is
 *    pinned in the build, so the pin module is mocked with the test key),
 *  - serve the RSA public half as a JWKS over a real loopback HTTP endpoint
 *    (exactly what the verifier fetches in production),
 *  - point the verifier at that JWKS via the production env seam
 *    (OIDC_JWKS_URL / OIDC_ISSUER / OIDC_AUDIENCE) with NO change to the public API,
 *  - assert ACCEPT on a valid token and REJECT on wrong aud / wrong iss / bad
 *    signature / expired.
 *
 * `session.ts` reads NEXT_PUBLIC_AUTH_MODE at module load and caches the JWKS at
 * module scope, so each scenario sets env and dynamically re-imports a fresh module
 * copy via `vi.resetModules()` — the real verifier is exercised end-to-end, untouched.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  authority,
  pqSigner,
  rsaSigner,
  signDual,
  startAuthorityServer,
  tamperPqSig,
  type RsaSigner,
} from "./__fixtures__/dualToken";
import { ID_COOKIE, PQ_COOKIE_0, PQ_COOKIE_1, pqSigCookies } from "./cookies";

// CONSUMER-VERIFIERS: identity tokens are dual-signed (RS256 RSA-3072 + detached
// ML-DSA-65). The production pin is empty until the soak key sitting; this file
// pins the test authority's ML-DSA-65 key in its place.
vi.mock("./identity-pq-pin", async () => {
  const { authority: a } = await import("./__fixtures__/dualToken");
  return { IDENTITY_PQ_PIN: a().pq.pin };
});

const ISSUER = "http://localhost:3000";
const AUDIENCE = "citrate-explorer";
const WALLET = "0xF78C4B2091Ad55E0A7c0E3b8F4a1D9C62B0d2915"; // mixed case on purpose

let foreignKey: RsaSigner; // signs tokens the JWKS cannot validate (bad-signature case)
let srv: Awaited<ReturnType<typeof startAuthorityServer>>;
let jwksUrl: string;

interface Dual {
  idToken: string;
  pqSig: string;
}

/** Mint an authority-shaped, dual-signed ID token (RS256 + ML-DSA-65). */
async function mintToken(
  opts: {
    iss?: string;
    aud?: string;
    sub?: string;
    wallet?: string;
    expSec?: number; // relative to now; negative = already expired
    signer?: RsaSigner;
  } = {},
): Promise<Dual> {
  const {
    iss = ISSUER,
    aud = AUDIENCE,
    sub = WALLET,
    wallet = WALLET,
    expSec = 300,
    signer = authority().rsa,
  } = opts;
  const now = Math.floor(Date.now() / 1000);
  return signDual(
    { wallet_address: wallet, iss, aud, sub, iat: now - 60, exp: now + expSec },
    { rsa: signer },
  );
}

/** Service-to-service shape: Bearer id_token + X-Citrate-PQ-Sig. */
function bearerReq(t: Dual): Request {
  return new Request("http://explorer.local/api/whoami", {
    headers: { authorization: `Bearer ${t.idToken}`, "x-citrate-pq-sig": t.pqSig },
  });
}

/** Browser shape: the httpOnly id cookie + the two ML-DSA-65 halves. */
function cookieReq(t: Dual, drop?: string): Request {
  const jar = [`${ID_COOKIE}=${encodeURIComponent(t.idToken)}`, ...pqSigCookies(t.pqSig, 300).map((c) => c.split(";")[0])]
    .filter((c) => !drop || !c.startsWith(`${drop}=`))
    .join("; ");
  return new Request("http://explorer.local/api/whoami", { headers: { cookie: jar } });
}

/**
 * Load a fresh copy of session.ts bound to oidc mode and the local JWKS endpoint.
 * Resetting modules re-reads NEXT_PUBLIC_AUTH_MODE and re-creates the cached JWKS,
 * so we drive the real verifier without altering its public surface.
 */
async function loadVerifier() {
  vi.resetModules();
  process.env.NEXT_PUBLIC_AUTH_MODE = "oidc";
  process.env.OIDC_ISSUER = ISSUER;
  process.env.OIDC_AUDIENCE = AUDIENCE;
  process.env.OIDC_JWKS_URL = jwksUrl;
  return import("./session");
}

beforeAll(async () => {
  // Authority keypairs (the JWKS publishes the RSA public half; the ML-DSA-65 key
  // is pinned) + a foreign RSA key whose signatures the JWKS cannot verify.
  authority();
  foreignKey = rsaSigner("citrate-test-rsa-1");
  srv = await startAuthorityServer();
  jwksUrl = srv.jwksUrl;
});

afterAll(async () => {
  await srv.close();
});

describe("OIDC RP verification — citrate-explorer ⇄ Citrate authority", () => {
  it("ACCEPTS a valid authority-shaped ID token (sub + wallet extracted, lowercased)", async () => {
    const { verifySession, sessionAddress } = await loadVerifier();
    const token = await mintToken();
    const s = await verifySession(bearerReq(token));

    expect(s.required).toBe(true);
    expect(s.authenticated).toBe(true);
    expect(s.sub).toBe(WALLET); // sub preserved as-issued
    expect(s.walletAddress).toBe(WALLET.toLowerCase()); // wallet normalized
    expect(sessionAddress(s)).toBe(WALLET.toLowerCase());
  });

  it("REJECTS a token with the wrong audience", async () => {
    const { verifySession } = await loadVerifier();
    const token = await mintToken({ aud: "some-other-rp" });
    const s = await verifySession(bearerReq(token));
    expect(s.required).toBe(true);
    expect(s.authenticated).toBe(false);
    expect(s.walletAddress).toBeUndefined();
  });

  it("REJECTS a token with the wrong issuer", async () => {
    const { verifySession } = await loadVerifier();
    const token = await mintToken({ iss: "https://evil.example" });
    const s = await verifySession(bearerReq(token));
    expect(s.authenticated).toBe(false);
  });

  it("REJECTS a token with a bad signature (signed by a foreign key)", async () => {
    const { verifySession } = await loadVerifier();
    const token = await mintToken({ signer: foreignKey });
    const s = await verifySession(bearerReq(token));
    expect(s.authenticated).toBe(false);
  });

  it("REJECTS an expired token", async () => {
    const { verifySession } = await loadVerifier();
    const token = await mintToken({ expSec: -120 }); // expired 2 min ago
    const s = await verifySession(bearerReq(token));
    expect(s.authenticated).toBe(false);
  });

  it("REJECTS when no Bearer credential is presented", async () => {
    const { verifySession } = await loadVerifier();
    const s = await verifySession(new Request("http://explorer.local/api/whoami"));
    expect(s.required).toBe(true);
    expect(s.authenticated).toBe(false);
  });

  // --- CONSUMER-VERIFIERS: the ML-DSA-65 half is REQUIRED -------------------

  it("ACCEPTS the browser cookie transport (id cookie + both ML-DSA-65 halves)", async () => {
    const { verifySession } = await loadVerifier();
    const s = await verifySession(cookieReq(await mintToken()));
    expect(s.authenticated).toBe(true);
    expect(s.sub).toBe(WALLET);
  });

  it("REJECTS a Bearer token without X-Citrate-PQ-Sig (no RSA-only path)", async () => {
    const { verifySession } = await loadVerifier();
    const t = await mintToken();
    const s = await verifySession(
      new Request("http://explorer.local/api/whoami", { headers: { authorization: `Bearer ${t.idToken}` } }),
    );
    expect(s.required).toBe(true);
    expect(s.authenticated).toBe(false);
  });

  it("REJECTS the cookie transport when either ML-DSA-65 half is missing", async () => {
    const { verifySession } = await loadVerifier();
    const t = await mintToken();
    expect((await verifySession(cookieReq(t, PQ_COOKIE_0))).authenticated).toBe(false);
    expect((await verifySession(cookieReq(t, PQ_COOKIE_1))).authenticated).toBe(false);
  });

  it("REJECTS a tampered ML-DSA-65 half", async () => {
    const { verifySession } = await loadVerifier();
    const t = await mintToken();
    const s = await verifySession(bearerReq({ ...t, pqSig: tamperPqSig(t.pqSig) }));
    expect(s.authenticated).toBe(false);
  });

  it("REJECTS an RSA-valid token whose ML-DSA-65 half is from an unpinned or foreign key", async () => {
    const { verifySession } = await loadVerifier();
    const now = Math.floor(Date.now() / 1000);
    const c = { iss: ISSUER, aud: AUDIENCE, sub: WALLET, iat: now - 60, exp: now + 300 };
    const unpinned = signDual(c, { pq: pqSigner("citrate-pq-unpinned") });
    expect((await verifySession(bearerReq(unpinned))).authenticated).toBe(false);
    const imposter = signDual(c, { pq: pqSigner(authority().pq.kid) });
    expect((await verifySession(bearerReq(imposter))).authenticated).toBe(false);
  });

  it("REJECTS every token while the build pins no ML-DSA-65 key (empty pin)", async () => {
    vi.resetModules();
    vi.doMock("./identity-pq-pin", () => ({ IDENTITY_PQ_PIN: "" }));
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      process.env.NEXT_PUBLIC_AUTH_MODE = "oidc";
      process.env.OIDC_ISSUER = ISSUER;
      process.env.OIDC_AUDIENCE = AUDIENCE;
      process.env.OIDC_JWKS_URL = jwksUrl;
      const { verifySession } = await import("./session");
      const t = await mintToken();
      expect((await verifySession(bearerReq(t))).authenticated).toBe(false);
      expect((await verifySession(cookieReq(t))).authenticated).toBe(false);
      const logged = errors.mock.calls.map((a) => String(a[0])).join("\n");
      expect(logged).toMatch(/pins no identity ML-DSA-65 key/);
      expect(logged).not.toContain(t.idToken.split(".")[1]);
    } finally {
      errors.mockRestore();
      vi.doMock("./identity-pq-pin", () => ({ IDENTITY_PQ_PIN: authority().pq.pin }));
    }
  });

  // FUA-EXPLORER-01 (SECREM-02): audience/issuer enforcement must not be optional.
  // A fresh module loaded with OIDC_AUDIENCE / OIDC_ISSUER unset must FAIL CLOSED —
  // never silently skip the claim check and accept an otherwise-valid token.
  async function loadVerifierMissing(which: "aud" | "iss") {
    vi.resetModules();
    process.env.NEXT_PUBLIC_AUTH_MODE = "oidc";
    process.env.OIDC_JWKS_URL = jwksUrl;
    process.env.OIDC_ISSUER = ISSUER;
    process.env.OIDC_AUDIENCE = AUDIENCE;
    if (which === "aud") delete process.env.OIDC_AUDIENCE;
    if (which === "iss") delete process.env.OIDC_ISSUER;
    return import("./session");
  }

  it("FAILS CLOSED when OIDC_AUDIENCE is unset (no silent skip of aud check)", async () => {
    const { verifySession } = await loadVerifierMissing("aud");
    const token = await mintToken(); // perfectly valid iss/aud/sig token
    const s = await verifySession(bearerReq(token));
    expect(s.authenticated).toBe(false);
  });

  it("FAILS CLOSED when OIDC_ISSUER is unset (no silent skip of iss check)", async () => {
    const { verifySession } = await loadVerifierMissing("iss");
    const token = await mintToken();
    const s = await verifySession(bearerReq(token));
    expect(s.authenticated).toBe(false);
  });
});
