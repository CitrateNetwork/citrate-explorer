/**
 * The relay never attaches native value to a transaction, because it sends no
 * transaction at all.
 *
 * The sponsorship policy (src/lib/relay/policy.ts) refuses nonzero request
 * values. This suite pins the route independently of it: with the policy
 * loosened and the chain clients replaced by recorders, a request that
 * carries value, one that carries a small value and one that carries none all
 * end in the network refusal with nothing submitted. No network is touched.
 */
import { describe, it, expect, vi, afterEach, beforeEach } from "vitest";

const sent: Array<{ functionName: string; value?: bigint; args: unknown[] }> = [];

vi.mock("@/lib/auth/session", () => ({ requireOwner: vi.fn(async () => "outer-value-subject") }));

// Model a loosened policy: everything passes. The route must still send 0.
vi.mock("@/lib/relay/policy", () => ({ checkSponsorPolicy: vi.fn(() => ({ ok: true })) }));

vi.mock("viem", async (importOriginal) => {
  const real = await importOriginal<typeof import("viem")>();
  return {
    ...real,
    createPublicClient: vi.fn(() => ({ readContract: vi.fn(async () => true) })),
    createWalletClient: vi.fn(() => ({
      writeContract: vi.fn(async (p: { functionName: string; value?: bigint; args: unknown[] }) => {
        sent.push({ functionName: p.functionName, value: p.value, args: p.args });
        return "0x" + "ab".repeat(32);
      }),
    })),
  };
});

const FORWARDER = "0x" + "f0".repeat(20);
// Deterministic, non-secret test key (never funded, never used off this test).
const TEST_RELAYER_KEY = "0x" + "11".repeat(32);
const SIG = "0x" + "1".repeat(130);
let n = 0;

function relayReq(value: string): Request {
  n += 1;
  const from = "0x" + (0xc000 + n).toString(16).padStart(40, "0");
  return new Request("http://x/api/relay", {
    method: "POST",
    headers: { "content-type": "application/json", "x-forwarded-for": `192.0.2.${(n % 250) + 1}` },
    body: JSON.stringify({
      request: { from, to: "0x" + "22".repeat(20), value, gas: "100000", nonce: "0", deadline: 9999999999, data: "0x" },
      signature: SIG,
    }),
  });
}

beforeEach(() => {
  sent.length = 0;
  vi.resetModules();
  vi.stubEnv("NEXT_PUBLIC_FORWARDER_ADDRESS", FORWARDER);
  vi.stubEnv("RELAYER_PRIVATE_KEY", TEST_RELAYER_KEY);
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("/api/relay outer transaction value", () => {
  it("submits nothing when the request carries value, even with the policy loosened", async () => {
    const { POST } = await import("./route");
    const res = await POST(relayReq("5000000000000000000"));
    expect(res.status).toBe(501);
    expect(sent).toHaveLength(0);
  });

  it("submits nothing for a small-value request (no value can leave through this route)", async () => {
    const { POST } = await import("./route");
    const res = await POST(relayReq("7"));
    expect(res.status).toBe(501);
    expect(((await res.json()) as { sponsored: boolean }).sponsored).toBe(false);
    expect(sent).toHaveLength(0);
  });

  it("submits nothing for an ordinary zero-value request", async () => {
    const { POST } = await import("./route");
    const res = await POST(relayReq("0"));
    expect(res.status).toBe(501);
    expect(sent).toHaveLength(0);
  });
});
