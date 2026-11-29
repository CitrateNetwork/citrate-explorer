/**
 * The contract directory and the label seeder read verification from the
 * authoritative records (verified_contracts), written by the real verification
 * flow: the exact standard JSON forge submitted, the real solc 0.8.26 in the
 * sandbox, and the chain state recorded from the anvil deployment
 * (src/lib/verify/__fixtures__/tools). Only a full match is "verified"; a
 * partial match is reported as such and never outranks the book name.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { keccak256, type Hex } from "viem";
import { migratedPglite } from "@/lib/db/tests/pglite";
import { contracts, indexerState } from "@/lib/db/schema";
import { processJob } from "@/lib/verify/job";
import { fromEtherscanForm, type VerifyRequest } from "@/lib/verify/request";
import { claimNextJob, enqueueJob } from "@/lib/verify/store";
import { FORGE, fixtureChain, loadFixture, realCompiler, seedIndexedCreations } from "@/lib/verify/tests/fixtures";
import type { ChainDb } from "./types";
import { seedBookLabels } from "./contractLabels";
import { searchContracts } from "./contractSearch";

const forge = loadFixture("forge-etherscan");
function forgeRequest(run: number): VerifyRequest {
  const submit = forge.runs[run].requests.find((r) => r.method === "POST" && r.body.includes("verifysourcecode"))!;
  return fromEtherscanForm(new URLSearchParams(submit.body));
}

describe("directory verification from the verification records (real solc, recorded chain)", () => {
  let ctx: Awaited<ReturnType<typeof migratedPglite>>;
  let db: ChainDb;
  const compile = realCompiler();
  const chain = fixtureChain(forge);

  async function verify(req: VerifyRequest) {
    await enqueueJob(db, { kind: "verify", origin: "etherscan", chainId: 40204, genesisHash: await chain.genesisHash(), address: req.address, request: req });
    const job = await claimNextJob(db, "test", 60_000);
    return processJob(job!, { db, chain, compile, similarScanLimit: 50 });
  }

  /** The contracts row the indexer writes for an address: its code hash as indexed. */
  async function indexContract(address: string, name: string | null = null) {
    const code = (await chain.getCode(address)) as Hex;
    await db.insert(contracts).values({ address, name, bytecodeHash: keccak256(code) });
  }

  const one = async (address: string) => (await searchContracts({ q: address }, db)).results.find((r) => r.address === address);

  beforeAll(async () => {
    ctx = await migratedPglite();
    db = ctx.db as unknown as ChainDb;
  });
  afterAll(async () => ctx.close());
  beforeEach(async () => {
    await ctx.truncateAll();
    await seedIndexedCreations(db, forge);
    await db.insert(indexerState).values({ id: 1, lastHeight: 0, genesisHash: forge.chain.genesisHash.toLowerCase() });
  });

  it("a full match makes the directory report verified, and its name outranks the book", async () => {
    await indexContract(FORGE.counter, "BookName");
    expect(await one(FORGE.counter)).toMatchObject({ verified: false, verification: "unverified" });

    const r = await verify(forgeRequest(0));
    expect(r).toMatchObject({ status: "pass", matchType: "full" });
    expect(await one(FORGE.counter)).toMatchObject({ verified: true, verification: "verified" });

    const warnings: string[] = [];
    const seeded = await seedBookLabels(db, { labels: [{ address: FORGE.counter, name: "BookName", section: "contracts" }], warn: (m) => warnings.push(m) });
    expect(seeded.conflicts).toHaveLength(1);
    expect(warnings[0]).toContain("keeping the verified name");
    const [row] = await db.select().from(contracts).where(eq(contracts.address, FORGE.counter));
    expect(row.name).toBe(seeded.conflicts[0].verifiedName);
    expect(row.name).not.toBe("BookName");
  }, 120_000);

  it("a partial match is reported as partial-match, not verified, and does not outrank the book", async () => {
    await indexContract(FORGE.plainA, "BookPlain");
    const req = forgeRequest(2);
    const file = req.stdJsonInput.sources["src/Fixture.sol"];
    file.content = file.content.replace("Verification fixture with no constructor args", "Verification fixture, comment edited");
    const r = await verify(req);
    expect(r).toMatchObject({ status: "pass", matchType: "partial" });
    const hit = await one(req.address);
    expect(hit).toMatchObject({ verified: false, verification: "partial-match" });

    const seeded = await seedBookLabels(db, { labels: [{ address: req.address, name: "BookPlain", section: "contracts" }], warn: () => {} });
    expect(seeded.conflicts).toEqual([]);
  }, 120_000);

  it("a record for other code or another chain does not count", async () => {
    await indexContract(FORGE.counter);
    await verify(forgeRequest(0));
    // The index recorded different code at this address (it changed since verification).
    await db.update(contracts).set({ bytecodeHash: keccak256("0x00") }).where(eq(contracts.address, FORGE.counter));
    expect(await one(FORGE.counter)).toMatchObject({ verified: false, verification: "unverified" });
    // Right code, but the index is for another chain.
    await db.update(contracts).set({ bytecodeHash: keccak256((await chain.getCode(FORGE.counter)) as Hex) }).where(eq(contracts.address, FORGE.counter));
    await db.update(indexerState).set({ genesisHash: "0x" + "ab".repeat(32) }).where(eq(indexerState.id, 1));
    expect(await one(FORGE.counter)).toMatchObject({ verified: false, verification: "unverified" });
  }, 120_000);
});
