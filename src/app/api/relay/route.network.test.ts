/**
 * The relay route never signs or submits a transaction on this network.
 *
 * The relay is not on this network. The route keeps its request checks (shape,
 * session, policy, quota) and then answers with a typed refusal. These tests
 * pin that: with every former provisioning value present and a request the
 * policy accepts, no chain client is built, nothing is sent, and the answer is
 * the refusal.
 */
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it, expect, vi, afterEach, beforeEach } from "vitest";
import { CONTRACT_ADDRESSES } from "@/lib/citrate/addresses";

const built: string[] = [];

vi.mock("@/lib/auth/session", () => ({ requireOwner: vi.fn(async () => "network-test-subject") }));

vi.mock("viem", async (importOriginal) => {
  const real = await importOriginal<typeof import("viem")>();
  return {
    ...real,
    createPublicClient: vi.fn(() => {
      built.push("public");
      return { readContract: vi.fn(async () => true) };
    }),
    createWalletClient: vi.fn(() => {
      built.push("wallet");
      return { writeContract: vi.fn(async () => "0x" + "ab".repeat(32)) };
    }),
  };
});

const KNOWN = Object.values(CONTRACT_ADDRESSES)[0] as string;
const SIG = "0x" + "1".repeat(130);
let n = 0;

function relayReq(): Request {
  n += 1;
  const from = "0x" + (0xd000 + n).toString(16).padStart(40, "0");
  return new Request("http://x/api/relay", {
    method: "POST",
    headers: { "content-type": "application/json", "x-forwarded-for": `192.0.2.${(n % 250) + 1}` },
    body: JSON.stringify({
      request: { from, to: KNOWN, value: "0", gas: "100000", nonce: "0", deadline: 9999999999, data: "0x" },
      signature: SIG,
    }),
  });
}

beforeEach(() => {
  built.length = 0;
  vi.resetModules();
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("/api/relay on a network without relayer transactions", () => {
  it("keeps sponsored signing unavailable when a build inherits the old forwarder address", async () => {
    vi.stubEnv("NEXT_PUBLIC_FORWARDER_ADDRESS", "0x" + "f0".repeat(20));
    const { PROJECT_ADDRESSES } = await import("@/lib/citrate/addresses");
    expect(PROJECT_ADDRESSES.forwarder).toBeUndefined();
  });

  it("answers a policy-accepted request with the typed refusal (501)", async () => {
    const { POST } = await import("./route");
    const { RELAY_UNAVAILABLE_CODE } = await import("@/lib/relay/unavailable");
    const res = await POST(relayReq());
    expect(res.status).toBe(501);
    const body = (await res.json()) as { error: string; code: string; sponsored: boolean };
    expect(body.code).toBe(RELAY_UNAVAILABLE_CODE);
    expect(body.code).toBe("relay_unavailable_on_network");
    expect(body.sponsored).toBe(false);
    expect(body.error).toMatch(/not on this network/);
  });

  it("builds no chain client and sends nothing, even with a forwarder and a relayer key in the environment", async () => {
    vi.stubEnv("NEXT_PUBLIC_FORWARDER_ADDRESS", "0x" + "f0".repeat(20));
    // Deterministic, non-secret test value (never funded, never used off this test).
    vi.stubEnv("RELAYER_PRIVATE_KEY", "0x" + "11".repeat(32));
    const { POST } = await import("./route");
    const res = await POST(relayReq());
    expect(res.status).toBe(501);
    expect(built).toEqual([]);
  });

  it("the route source holds no signer and reads no relayer key", () => {
    const here = dirname(fileURLToPath(import.meta.url));
    const src = readFileSync(join(here, "route.ts"), "utf8");
    for (const needle of ["privateKeyToAccount", "createWalletClient", "RELAYER_PRIVATE_KEY", "writeContract"]) {
      expect(src.includes(needle), `route.ts must not contain ${needle}`).toBe(false);
    }
  });
});
