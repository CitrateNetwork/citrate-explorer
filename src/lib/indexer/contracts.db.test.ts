/**
 * The contract index against real SQL (PGlite with the repo's migrations): the
 * upsert, the creation-tx link, book labels, the directory search, and the
 * backfill's recovery from RPC and write failures.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { eq, inArray } from "drizzle-orm";
import { migratedPglite } from "@/lib/db/tests/pglite";
import { blocks, contracts, indexerState, receipts, transactions } from "@/lib/db/schema";
import { keccak256 } from "viem";
import type { ChainDb } from "./types";
import { ARACHNID_FACTORY, arachnidDeployAddress, upsertContracts } from "./contracts";
import { bookMatchesIndex, seedBookLabels, type BookLabel } from "./contractLabels";
import { searchContracts } from "./contractSearch";
import { backfillCreations, BackfillRefused, type BackfillCursor, type BackfillRpc } from "./contractBackfill";

const P = "0x00000000000000000000000000000000000ffc";
const A = `${P}a1`;
const B = `${P}b2`;
const C = `${P}c3`;
const DEPLOYER = "0x00000000000000000000000000000000000000e0";
const h = (n: number) => `0x${n.toString(16).padStart(64, "0")}`;
const label = (address: string, name: string): BookLabel => ({ address, name, section: "contracts" });
const CODE = "0x6080604052" as const;
const GENESIS = "0x" + "9e".repeat(32);

let ctx: Awaited<ReturnType<typeof migratedPglite>>;
let db: ChainDb;
beforeAll(async () => {
  ctx = await migratedPglite();
  db = ctx.db as unknown as ChainDb;
});
afterAll(async () => ctx.close());
beforeEach(async () => ctx.truncateAll());

async function tx(
  hash: string,
  height: number,
  to: string | null,
  receipt: { status: number; contractAddress?: string | null },
  block: { hash: string; superseded: boolean } | null = null,
) {
  if (block) await db.insert(blocks).values({ hash: block.hash, height, blueScore: height, timestamp: height, superseded: block.superseded }).onConflictDoNothing();
  await db.insert(transactions).values({ hash, blockHeight: height, from: DEPLOYER, to, blockHash: block?.hash ?? null });
  await db.insert(receipts).values({ txHash: hash, status: receipt.status, contractAddress: receipt.contractAddress ?? null });
}

describe("contracts index (real SQL)", () => {
  it("upsert is idempotent, only fills null columns, and links the creating tx", async () => {
    await db.insert(transactions).values({ hash: h(1), from: DEPLOYER, blockHeight: 1 });
    await upsertContracts(db, [{ address: A, name: null, creator: "0xc1", creationTx: h(1), bytecodeHash: null }]);
    await upsertContracts(db, [{ address: A, name: "Later", creator: "0xother", creationTx: "0xother", bytecodeHash: "0xh" }]);
    const [row] = await db.select().from(contracts).where(eq(contracts.address, A));
    expect(row).toMatchObject({ name: "Later", creator: "0xc1", creationTx: h(1), bytecodeHash: "0xh" });
    const [t] = await db.select().from(transactions).where(eq(transactions.hash, h(1)));
    expect(t.createdContract).toBe(A);
  });

  it("book labels overwrite null and earlier names, and a second seed changes nothing", async () => {
    await db.insert(contracts).values([{ address: B, name: null }, { address: C, name: "OldName" }]);
    const r = await seedBookLabels(db, { labels: [label(A, "BookA"), label(B, "BookB"), label(C, "BookC")], warn: () => {} });
    expect(r).toMatchObject({ total: 3, renamed: 3, conflicts: [] });
    const rows = await db.select().from(contracts).where(inArray(contracts.address, [A, B, C]));
    expect(Object.fromEntries(rows.map((x) => [x.address, x.name]))).toEqual({ [A]: "BookA", [B]: "BookB", [C]: "BookC" });
    const again = await seedBookLabels(db, { labels: [label(A, "BookA"), label(B, "BookB"), label(C, "BookC")], warn: () => {} });
    expect(again.unchanged).toBe(3);
  });

  it("searches by name substring (literal LIKE) and address prefix", async () => {
    await seedBookLabels(db, { labels: [label(A, "BookA"), label(B, "BookB"), label(C, "Other")], warn: () => {} });
    const byName = await searchContracts({ q: "booka" }, db);
    expect(byName.source).toBe("index");
    expect(byName.results.map((r) => r.address)).toEqual([A]);
    const byAddr = await searchContracts({ q: P }, db);
    expect(byAddr.results.map((r) => r.address).sort()).toEqual([A, B, C]);
    const literal = await searchContracts({ q: "Book%" }, db);
    expect(literal.source).toBe("index");
    expect(literal.results).toEqual([]); // "%" is matched literally, not as a wildcard
  });
});

describe("backfill recovery", () => {
  const SALT = "11".repeat(32);
  const INIT = "6080604052348015600f57600080fd5b50";
  const INPUT = `0x${SALT}${INIT}`;
  const DERIVED = arachnidDeployAddress(INPUT)!;

  beforeEach(async () => {
    await db.insert(indexerState).values({ id: 1, lastHeight: 0, genesisHash: GENESIS });
  });

  /** An RPC whose reads can be made to fail for chosen tx hashes / addresses. */
  function rpc(fail: { tx?: Set<string>; code?: Set<string> } = {}, genesis = GENESIS) {
    const calls: string[] = [];
    const r: BackfillRpc = {
      async genesis() {
        return genesis;
      },
      async getTransaction(hash) {
        calls.push(`tx:${hash}`);
        if (fail.tx?.has(hash)) throw new Error("rpc down");
        return { input: INPUT };
      },
      async getCode(address) {
        calls.push(`code:${address}`);
        if (fail.code?.has(address.toLowerCase())) throw new Error("rpc down");
        return CODE;
      },
    };
    return { r, calls };
  }

  async function seedThree() {
    await tx(h(10), 10, null, { status: 1, contractAddress: A }); // CREATE
    await tx(h(20), 20, ARACHNID_FACTORY, { status: 1 }); // CREATE2 via the factory
    await tx(h(30), 30, null, { status: 1, contractAddress: B }); // CREATE after it
  }

  it("a failed eth_getTransactionByHash stops the checkpoint before it, and a resumed run records it", async () => {
    await seedThree();
    const saved: BackfillCursor[] = [];
    const first = await backfillCreations(db, rpc({ tx: new Set([h(20)]) }).r, { cursor: null, saveCursor: (c) => saved.push(c) });
    expect(first.unresolved).toMatchObject({ hash: h(20), blockHeight: 20 });
    expect(first.cursor).toEqual({ height: 10, hash: h(10), genesis: GENESIS });
    expect(saved.at(-1)).toEqual({ height: 10, hash: h(10), genesis: GENESIS });
    expect((await db.select().from(contracts)).map((c) => c.address).sort()).not.toContain(DERIVED);

    const resumed = await backfillCreations(db, rpc().r, { cursor: first.cursor });
    expect(resumed.unresolved).toBeNull();
    expect(resumed.cursor).toEqual({ height: 30, hash: h(30), genesis: GENESIS });
    const rows = await db.select().from(contracts);
    expect(rows.map((c) => c.address).sort()).toEqual([A, B, DERIVED].sort());
    expect(rows.find((c) => c.address === DERIVED)).toMatchObject({ creationTx: h(20), creator: DEPLOYER, bytecodeHash: keccak256(CODE) });
  });

  it("a failed eth_getCode for a CREATE2 candidate also stops the checkpoint before it", async () => {
    await seedThree();
    const first = await backfillCreations(db, rpc({ code: new Set([DERIVED]) }).r, { cursor: null });
    expect(first.unresolved?.hash).toBe(h(20));
    expect(first.cursor).toEqual({ height: 10, hash: h(10), genesis: GENESIS });
    const resumed = await backfillCreations(db, rpc().r, { cursor: first.cursor });
    expect(resumed.unresolved).toBeNull();
    expect((await db.select().from(contracts)).map((c) => c.address)).toContain(DERIVED);
  });

  it("a complete contract row whose transaction link was lost is relinked, with no RPC", async () => {
    await tx(h(10), 10, null, { status: 1, contractAddress: A });
    // The contract row landed but the created_contract update did not.
    await db.insert(contracts).values({ address: A, creationTx: h(10), creator: DEPLOYER, bytecodeHash: keccak256(CODE) });
    const { r, calls } = rpc();
    const res = await backfillCreations(db, r, { cursor: null });
    expect(res.relinked).toBe(1);
    expect(res.skipped).toBe(1);
    expect(calls).toEqual([]);
    const [t] = await db.select().from(transactions).where(eq(transactions.hash, h(10)));
    expect(t.createdContract).toBe(A);
  });

  it("a rerun over complete, linked rows makes no RPC call", async () => {
    await seedThree();
    await backfillCreations(db, rpc().r, { cursor: null });
    const { r, calls } = rpc();
    const again = await backfillCreations(db, r, { cursor: null });
    expect(calls).toEqual([]);
    expect(again.skipped).toBe(3);
  });

  it("refuses, before any read or write, an RPC on another chain or an index with no recorded genesis", async () => {
    await seedThree();
    const other = rpc({}, "0x" + "77".repeat(32));
    await expect(backfillCreations(db, other.r, { cursor: null })).rejects.toBeInstanceOf(BackfillRefused);
    expect(other.calls).toEqual([]);
    expect(await db.select().from(contracts)).toEqual([]);
    await db.delete(indexerState);
    await expect(backfillCreations(db, rpc().r, { cursor: null })).rejects.toThrow(/no recorded genesis/);
    expect(await db.select().from(contracts)).toEqual([]);
  });

  it("refuses a checkpoint taken on another chain", async () => {
    await seedThree();
    const stale = { height: 25, hash: h(25), genesis: "0x" + "77".repeat(32) };
    await expect(backfillCreations(db, rpc().r, { cursor: stale })).rejects.toThrow(/checkpoint was taken on chain/);
    expect(await db.select().from(contracts)).toEqual([]);
  });

  it("does not scan a creation left in a superseded block", async () => {
    await tx(h(10), 10, null, { status: 1, contractAddress: A }, { hash: h(0xb1), superseded: true });
    await tx(h(11), 11, null, { status: 1, contractAddress: B }, { hash: h(0xb2), superseded: false });
    const { r } = rpc();
    const res = await backfillCreations(db, r, { cursor: null });
    expect(res.scanned).toBe(1);
    expect((await db.select().from(contracts)).map((c) => c.address)).toEqual([B]);
  });
});

describe("bookMatchesIndex", () => {
  it("is true only when the book's genesis is the index's recorded genesis", async () => {
    expect((await bookMatchesIndex(db, GENESIS)).ok).toBe(false); // nothing recorded
    await db.insert(indexerState).values({ id: 1, lastHeight: 0, genesisHash: GENESIS });
    expect((await bookMatchesIndex(db, GENESIS.toUpperCase().replace("0X", "0x"))).ok).toBe(true);
    expect((await bookMatchesIndex(db, "0x" + "77".repeat(32))).ok).toBe(false);
    expect((await bookMatchesIndex(db, null)).ok).toBe(false);
  });
});
