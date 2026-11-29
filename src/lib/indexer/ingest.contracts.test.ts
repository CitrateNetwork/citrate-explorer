/**
 * ingestBlock → `contracts` against real SQL (PGlite with the repo's
 * migrations) and an in-test chain source: a block with a top-level CREATE, an
 * Arachnid CREATE2 (the real chain-40204 MembershipStakeVault deployment input
 * from r1005), a reverted factory call, and a plain transfer.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { keccak256, type Hex } from "viem";
import { migratedPglite } from "@/lib/db/tests/pglite";
import { blocks, contracts, receipts, transactions } from "@/lib/db/schema";
import { parseDagBlock, type RawCitrateTx } from "@/lib/citrate/rpc";
import book from "@/generated/addresses.json";
import fixture from "./fixtures/arachnid-create2-membership-stake-vault.json";
import { ingestBlock, type ChainSource, type IngestReceipt } from "./ingest";
import type { ChainDb } from "./types";

const h32 = (b: string) => "0x" + b.repeat(32);
const DEPLOYER = "0x00000000000000000000000000000000000000e0";
// A CREATE whose address the book names, so the book label is applied on insert.
const CREATED = book.contracts.ModelRegistry.toLowerCase();
const DERIVED = fixture.expectedAddress.toLowerCase();
const T1 = h32("01");
const T2 = fixture.tx.hash.toLowerCase();
const T3 = h32("03");
const T4 = h32("04");
const CODE = "0x6080" as Hex;

function tx(hash: string, to: string | null, input: string, index: number): RawCitrateTx {
  return { hash, from: DEPLOYER, to: to ?? undefined, input, value: "0x0", nonce: "0x1", gas: "0x5208", transactionIndex: `0x${index.toString(16)}` } as RawCitrateTx;
}
const BLOCK_TXS = [
  tx(T1, null, "0x6080", 0),
  tx(T2, fixture.tx.to, fixture.tx.input, 1),
  tx(T3, fixture.tx.to, `0x${"22".repeat(32)}6080`, 2),
  tx(T4, "0x1111111111111111111111111111111111111111", "0x", 3),
];
const blockAt = (hash: string, txs: RawCitrateTx[]) =>
  parseDagBlock({ hash, number: "0x18e", timestamp: "0x6553f100", parentHash: h32("00"), blueScore: "0x18e", transactions: txs });
const BLOCK = parseDagBlock({
  hash: h32("b0"),
  number: "0x18e",
  timestamp: "0x6553f100",
  parentHash: h32("00"),
  blueScore: "0x18e",
  transactions: [
    tx(T1, null, "0x6080", 0),
    tx(T2, fixture.tx.to, fixture.tx.input, 1),
    tx(T3, fixture.tx.to, `0x${"22".repeat(32)}6080`, 2),
    tx(T4, "0x1111111111111111111111111111111111111111", "0x", 3),
  ],
});
const RECEIPTS: Record<string, Pick<IngestReceipt, "status" | "contractAddress">> = {
  [T1]: { status: "success", contractAddress: CREATED },
  [T2]: { status: "success", contractAddress: null },
  [T3]: { status: "reverted", contractAddress: null },
  [T4]: { status: "success", contractAddress: null },
};

function source(
  code: (address: string, height: number) => Promise<Hex | undefined>,
  calls: Array<[string, number]>,
  served = BLOCK,
): ChainSource {
  return {
    block: async () => served,
    finalityStats: async () => {
      throw new Error("stats unavailable in this test");
    },
    receipt: async (hash) => ({ ...RECEIPTS[hash.toLowerCase()], gasUsed: 21_000n, cumulativeGasUsed: 21_000n, logs: [] }),
    tokenMeta: async () => ({}),
    code: async (address, height) => {
      calls.push([address.toLowerCase(), height]);
      return code(address.toLowerCase(), height);
    },
  };
}

let ctx: Awaited<ReturnType<typeof migratedPglite>>;
let db: ChainDb;
beforeAll(async () => {
  ctx = await migratedPglite();
  db = ctx.db as unknown as ChainDb;
}, 60_000);
afterAll(async () => ctx.close());
beforeEach(async () => ctx.truncateAll());

const rows = async () => Object.fromEntries((await db.select().from(contracts)).map((c) => [c.address, c]));
const link = async (hash: string) => (await db.select().from(transactions).where(eq(transactions.hash, hash)))[0]?.createdContract ?? null;

describe("ingestBlock records contract creations", () => {
  it("records CREATE + confirmed Arachnid CREATE2 rows with book names, and links each creating tx", async () => {
    const calls: Array<[string, number]> = [];
    const res = await ingestBlock(398, { db, source: source(async () => CODE, calls) });
    expect(res.persisted).toBe(true);
    // One code read per candidate, at the block's height; the reverted factory call and the transfer cost nothing.
    expect(calls.map(([a]) => a).sort()).toEqual([CREATED, DERIVED].sort());
    expect(calls.every(([, height]) => height === 398)).toBe(true);
    const by = await rows();
    expect(Object.keys(by).sort()).toEqual([CREATED, DERIVED].sort());
    expect(by[CREATED]).toMatchObject({ name: "ModelRegistry", creator: DEPLOYER, creationTx: T1, bytecodeHash: keccak256(CODE) });
    expect(by[DERIVED]).toMatchObject({ creator: DEPLOYER, creationTx: T2, bytecodeHash: keccak256(CODE) });
    expect(await link(T1)).toBe(CREATED);
    expect(await link(T2)).toBe(DERIVED);
    expect(await link(T3)).toBeNull();
  });

  it("does not record a derived CREATE2 address that has no code", async () => {
    await ingestBlock(398, { db, source: source(async (a) => (a === CREATED ? CODE : "0x"), []) });
    expect(Object.keys(await rows())).toEqual([CREATED]);
  });

  it("a code read failure never fails the block: the CREATE is kept from its receipt, the CREATE2 waits for the backfill", async () => {
    const res = await ingestBlock(398, {
      db,
      source: source(async () => {
        throw new Error("rpc down");
      }, []),
    });
    expect(res.persisted).toBe(true);
    expect(await db.select().from(blocks)).toHaveLength(1);
    const by = await rows();
    expect(Object.keys(by)).toEqual([CREATED]);
    expect(by[CREATED].bytecodeHash).toBeNull();
    expect(await link(T1)).toBe(CREATED);
  });

  it("re-ingesting the block is idempotent", async () => {
    const src = source(async () => CODE, []);
    await ingestBlock(398, { db, source: src });
    await ingestBlock(398, { db, source: src });
    expect(Object.keys(await rows()).sort()).toEqual([CREATED, DERIVED].sort());
  });

  it("a reorg that replaces the deployment's block with one that omits it removes the contract and the link", async () => {
    await ingestBlock(398, { db, source: source(async () => CODE, []) });
    expect(Object.keys(await rows()).sort()).toEqual([CREATED, DERIVED].sort());
    // The winning block at the same height carries only the plain transfer.
    const winner = blockAt(h32("b1"), [BLOCK_TXS[3]]);
    const res = await ingestBlock(398, { db, source: source(async () => CODE, [], winner) });
    expect(res.superseded).toBe(1);
    expect(await rows()).toEqual({});
    expect(await link(T1)).toBeNull();
    expect(await link(T2)).toBeNull();
  });

  it("a reorg whose winning block carries the same deployment keeps it", async () => {
    await ingestBlock(398, { db, source: source(async () => CODE, []) });
    const winner = blockAt(h32("b1"), BLOCK_TXS);
    await ingestBlock(398, { db, source: source(async () => CODE, [], winner) });
    expect(Object.keys(await rows()).sort()).toEqual([CREATED, DERIVED].sort());
    expect(await link(T1)).toBe(CREATED);
  });

  it("a contract write failure is rolled back to its savepoint: the block still lands, nothing half-written", async () => {
    await ctx.client.exec(`
      create function refuse_contracts() returns trigger language plpgsql as $$ begin raise exception 'contracts not writable'; end $$;
      create trigger refuse_contracts before insert on contracts for each row execute function refuse_contracts();
    `);
    try {
      const res = await ingestBlock(398, { db, source: source(async () => CODE, []) });
      expect(res.persisted).toBe(true);
      expect(await db.select().from(blocks)).toHaveLength(1);
      expect(await db.select().from(receipts)).toHaveLength(4);
      expect(await rows()).toEqual({});
      expect(await link(T1)).toBeNull();
    } finally {
      await ctx.client.exec("drop trigger refuse_contracts on contracts; drop function refuse_contracts();");
    }
  });
});
