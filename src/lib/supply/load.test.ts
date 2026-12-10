import { describe, expect, it } from "vitest";
import { BUCKET_IDS, SELECTORS, canonical, loadEconomics, type Transport } from "@/generated/supply-dashboard/index.ts";
import { harnessTransport, loadSupplyPage } from "./load";

// Test-only book and chain. The addresses are visibly fake (prefix f1c7); no genesis address.
const econ = loadEconomics(canonical);
const addr = (i: number) => "0xf1c7" + i.toString(16).padStart(36, "0");
const holders = Object.fromEntries(BUCKET_IDS.map((id, i) => [id, addr(i + 1)]));
const testBook = (status: string) => ({
  format: "tok1b-supply-book/1",
  status,
  note: "test book",
  chainId: Number(econ.chainId),
  genesisHash: status === "fixture" ? null : "0x" + "ab".repeat(32),
  holders,
  burner: addr(BUCKET_IDS.length + 1),
});

const hex = (v: bigint) => "0x" + v.toString(16);
const word = (v: bigint) => "0x" + v.toString(16).padStart(64, "0");
const paid = econ.beta.perMonthGrains;

/** Block 0 is the generated distribution; by block 1 one beta month left the emission pool. */
const testChain: Transport = async (method, params) => {
  switch (method) {
    case "eth_chainId":
      return hex(econ.chainId);
    case "eth_blockNumber":
      return "0x1";
    case "eth_getBalance": {
      const a = params[0] as string;
      const id = BUCKET_IDS.find((b) => holders[b] === a);
      if (id === undefined) return "0x0";
      return hex(econ.allocationGrains[id] - (id === "EMISSION_POOL" ? paid : 0n));
    }
    case "eth_call": {
      const { data } = params[0] as { data: string };
      if (data === SELECTORS.totalGranted) return word(econ.grantGrains);
      if (data === SELECTORS.totalSelfStake) return word(0n);
      throw new Error("unknown call");
    }
    case "eth_getBlockByNumber": {
      const n = params[0] === "latest" ? 1n : BigInt(params[0] as string);
      return { number: hex(n), hash: word(n + 1n), timestamp: hex(econ.secondsPerYear + n) };
    }
    default:
      throw new Error(`method ${method} not served`);
  }
};
const baseFeeBurned = { grains: 0n, throughBlock: 1n, ref: "test: all-blocks base fee total" };

describe("loadSupplyPage", () => {
  it("is unavailable while no supply book is published", async () => {
    const p = await loadSupplyPage({ book: null, transport: testChain, baseFeeBurned, t0: null });
    expect(p.kind).toBe("unavailable");
  });

  it("never shows a fixture book", async () => {
    const p = await loadSupplyPage({ book: testBook("fixture"), transport: testChain, baseFeeBurned, t0: null });
    expect(p).toMatchObject({ kind: "unavailable", reason: expect.stringMatching(/fixture/) });
  });

  it("is unavailable without a base-fee source covering every DAG block", async () => {
    const p = await loadSupplyPage({ book: testBook("ceremony"), transport: testChain, baseFeeBurned: null, t0: null });
    expect(p).toMatchObject({ kind: "unavailable", reason: expect.stringMatching(/DAG/) });
  });

  it("refuses an invalid book and a node on another chain", async () => {
    const bad = { ...testBook("ceremony"), chainId: 1 };
    expect((await loadSupplyPage({ book: bad, transport: testChain, baseFeeBurned, t0: null })).kind).toBe("unavailable");
    const other: Transport = async (m, p) => (m === "eth_chainId" ? "0x1" : testChain(m, p));
    const p = await loadSupplyPage({ book: testBook("ceremony"), transport: other, baseFeeBurned, t0: null });
    expect(p).toMatchObject({ kind: "unavailable", reason: expect.stringMatching(/chain id/) });
  });

  it("renders the page from a ceremony book: circulating excludes granted stake", async () => {
    const p = await loadSupplyPage({ book: testBook("ceremony"), transport: testChain, baseFeeBurned, t0: null });
    expect(p.kind).toBe("ready");
    if (p.kind !== "ready") return;
    expect(p.view.circulating.grains).toBe(paid.toString());
    for (const id of BUCKET_IDS) expect(p.html).toContain(`>${id}<`);
    expect(p.html).not.toMatch(/Fixture data/);
  });
});

describe("harnessTransport", () => {
  it("passes the read set through and refuses everything else", async () => {
    const seen: string[] = [];
    const client = { request: async ({ method }: { method: string }) => (seen.push(method), "0x1") } as unknown as Parameters<typeof harnessTransport>[0];
    const t = harnessTransport(client);
    for (const m of ["eth_chainId", "eth_blockNumber", "eth_getBalance", "eth_call", "eth_getBlockByNumber"]) await t(m, []);
    expect(seen).toEqual(["eth_chainId", "eth_blockNumber", "eth_getBalance", "eth_call", "eth_getBlockByNumber"]);
    await expect(t("eth_sendRawTransaction", [])).rejects.toThrow(/read-only/);
  });
});
