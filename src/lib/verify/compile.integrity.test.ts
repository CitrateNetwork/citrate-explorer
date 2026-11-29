/**
 * The soljson loader verifies the downloaded build against the keccak256 the
 * release list publishes, and only a matching build reaches the cache the
 * sandbox child evaluates. compile.test.ts covers list membership; this suite
 * pins the digest check in ensureVerifiedBinary and the list-entry digest
 * shape. The "compiler" payloads are tiny scripts that set a marker if
 * evaluated, so the tests also observe that nothing here runs them. No network
 * is touched; the cache is a fresh temp directory per test.
 */
import { describe, it, expect, vi, afterEach, beforeEach } from "vitest";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { keccak256, toBytes } from "viem";
import { ensureVerifiedBinary, resolveVerifiedBuild } from "./compile";

const BUILD = "v0.8.26+commit.8a97fa7a";
const FILE = `soljson-${BUILD}.js`;
const MARK = "__citrateSoljsonEvaluated";
const PAYLOAD = `globalThis.${MARK} = (globalThis.${MARK} || 0) + 1;`;
const TAMPERED = `${PAYLOAD} /* altered after publication */`;

function list(digest: string) {
  return {
    releases: { "0.8.26": FILE },
    builds: [{ path: FILE, version: "0.8.26", build: "commit.8a97fa7a", longVersion: "0.8.26+commit.8a97fa7a", keccak256: digest }],
  };
}

function serve(digest: string, body: string) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => {
      const u = String(url);
      if (u.endsWith("list.json")) return new Response(JSON.stringify(list(digest)), { status: 200 });
      if (u.endsWith(`/${FILE}`)) return new Response(body, { status: 200 });
      throw new Error(`unexpected fetch: ${u}`);
    }),
  );
}

const evaluated = () => (globalThis as Record<string, unknown>)[MARK] ?? 0;
let cacheDir: string;

beforeEach(() => {
  // Every fixture is 0.8.26; an ambient allowlist must not reject it before the
  // digest check under test is reached.
  vi.stubEnv("CITRATE_VERIFY_ALLOWED_COMPILERS", "0.8.26");
  delete (globalThis as Record<string, unknown>)[MARK];
  cacheDir = mkdtempSync(join(tmpdir(), "solc-cache-"));
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  delete (globalThis as Record<string, unknown>)[MARK];
  rmSync(cacheDir, { recursive: true, force: true });
});

describe("soljson integrity check", () => {
  it("refuses a build whose bytes do not match the published digest, and caches nothing", async () => {
    serve(keccak256(toBytes(PAYLOAD)), TAMPERED);
    await expect(ensureVerifiedBinary("0.8.26", cacheDir)).rejects.toThrow(/integrity check failed/);
    expect(readdirSync(cacheDir)).toEqual([]);
    expect(evaluated()).toBe(0);
  });

  it("refuses an empty download against a real digest", async () => {
    serve(keccak256(toBytes(PAYLOAD)), "");
    await expect(ensureVerifiedBinary("0.8.26", cacheDir)).rejects.toThrow(/integrity check failed/);
    expect(readdirSync(cacheDir)).toEqual([]);
    expect(evaluated()).toBe(0);
  });

  it("compares digests case-insensitively and caches a matching build without running it", async () => {
    serve(keccak256(toBytes(PAYLOAD)).toUpperCase().replace(/^0X/, "0x"), PAYLOAD);
    const bin = await ensureVerifiedBinary("0.8.26", cacheDir);
    expect(bin.path).toBe(join(cacheDir, FILE));
    expect(readFileSync(bin.path, "utf8")).toBe(PAYLOAD);
    expect(evaluated()).toBe(0);
  });

  it("a cached file that no longer matches the digest is re-downloaded and re-checked", async () => {
    serve(keccak256(toBytes(PAYLOAD)), PAYLOAD);
    await ensureVerifiedBinary("0.8.26", cacheDir);
    serve(keccak256(toBytes(PAYLOAD)), TAMPERED);
    // The cached copy still matches, so the tampered download is never fetched.
    await expect(ensureVerifiedBinary("0.8.26", cacheDir)).resolves.toBeDefined();
    serve(keccak256(toBytes(TAMPERED + "x")), TAMPERED);
    // Now the cache no longer matches the published digest and the fresh bytes do not either.
    await expect(ensureVerifiedBinary("0.8.26", cacheDir)).rejects.toThrow(/integrity check failed/);
  });

  it("a stale cache does not block a valid upstream build: it is fetched, checked and replaces the cache", async () => {
    const FRESH = `${PAYLOAD} /* republished build */`;
    serve(keccak256(toBytes(PAYLOAD)), PAYLOAD);
    await ensureVerifiedBinary("0.8.26", cacheDir);
    serve(keccak256(toBytes(FRESH)), FRESH);
    const bin = await ensureVerifiedBinary("0.8.26", cacheDir);
    const fetched = vi.mocked(fetch).mock.calls.map(([u]) => String(u));
    expect(fetched.some((u) => u.endsWith(`/${FILE}`))).toBe(true);
    expect(readFileSync(bin.path, "utf8")).toBe(FRESH);
    expect(evaluated()).toBe(0);
  });
});

describe("release-list digest shape", () => {
  for (const [name, digest] of [
    ["empty", ""],
    ["no 0x prefix", "ab".repeat(32)],
    ["short", `0x${"ab".repeat(31)}`],
    ["non-hex", `0x${"zz".repeat(32)}`],
  ] as const) {
    it(`refuses a listed build whose digest is ${name}`, async () => {
      serve(digest, PAYLOAD);
      await expect(resolveVerifiedBuild("0.8.26")).rejects.toThrow(/no valid keccak256/);
      expect(evaluated()).toBe(0);
    });
  }
});
