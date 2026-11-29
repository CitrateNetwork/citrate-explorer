/**
 * The scan phase of `pnpm indexer:backfill-contracts` (scripts/indexer/backfill-contracts.ts):
 * walks the indexed creation transactions in (block_height, hash) order and
 * records the same contract creations the indexer records (./contracts.ts).
 *   - CREATE:  receipts.contract_address (successful txs only);
 *   - CREATE2: txs sent to the Arachnid factory. `transactions` does not store
 *     calldata, so each factory tx's input is read with eth_getTransactionByHash,
 *     the address derived, and confirmed with eth_getCode.
 *
 * Resumable and never lossy:
 *   - the cursor (the last fully processed (block_height, hash)) never passes a
 *     creation that could not be resolved: a failed eth_getTransactionByHash, or
 *     a CREATE2 whose eth_getCode failed. The scan checkpoints just before the
 *     first such row and stops, so a rerun retries it;
 *   - `transactions.created_contract` is repaired for every page from the
 *     `contracts` rows that name the tx (DB only, no RPC), so a contract whose
 *     link write was lost is relinked even though its row is complete, and a
 *     row counts as complete only with that link in place.
 *
 * Chain-bound: before anything is read or written, the RPC's block 0 must equal
 * the index's recorded genesis (indexer_state.genesis_hash), so an RPC on another
 * chain (a reroll) can never put its code hashes next to this index's creation
 * txs. A checkpoint carries that genesis and is refused for any other chain.
 * Transactions in superseded blocks are not scanned: they are not canonical.
 *
 * Data source (Rule 11): the indexed transactions / receipts / blocks / contracts
 * tables; live RPC for block 0, eth_getTransactionByHash and eth_getCode.
 */
import { and, eq, isNotNull, or, sql, inArray } from "drizzle-orm";
import type { Address, Hash, Hex } from "viem";
import { blocks, contracts, indexerState, receipts, transactions } from "@/lib/db/schema";
import {
  ARACHNID_FACTORY,
  arachnidDeployAddress,
  repairCreationLinks,
  resolveCandidatesDetailed,
  upsertContracts,
  type ContractCandidate,
} from "./contracts";
import { bookNameFor } from "./contractLabels";
import type { ChainDb } from "./types";

export interface BackfillCursor {
  height: number;
  hash: string;
  /** The chain (block 0 hash) the checkpoint was taken on. */
  genesis?: string;
}

/** The backfill refused to run: the RPC, the index or the checkpoint belong to different chains. */
export class BackfillRefused extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BackfillRefused";
  }
}

export interface BackfillRpc {
  /** Hash of block 0 on the RPC's chain. */
  genesis(): Promise<string>;
  getTransaction(hash: Hash): Promise<{ input?: string | null }>;
  getCode(address: Address): Promise<Hex | undefined>;
}

export interface BackfillOptions {
  /** Resume strictly after this (block_height, hash); null = from the start. */
  cursor: BackfillCursor | null;
  toHeight?: number | null;
  pageSize?: number;
  dryRun?: boolean;
  /** Called after every page with the new checkpoint (not called in a dry run). */
  saveCursor?: (c: BackfillCursor) => void;
  warn?: (msg: string) => void;
  log?: (msg: string) => void;
}

export interface UnresolvedCreation {
  hash: string;
  blockHeight: number;
  reason: string;
}

export interface BackfillResult {
  scanned: number;
  recorded: number;
  skipped: number;
  relinked: number;
  /** The checkpoint reached: every creation at or before it is resolved. */
  cursor: BackfillCursor | null;
  /** The creation the scan stopped at, if any (rerun to retry it). */
  unresolved: UnresolvedCreation | null;
}

/** Contracts / creation txs on this page whose row is complete: code hash, creation tx, and the tx's link. */
async function completeSets(db: ChainDb, addrs: string[], txs: string[]) {
  const done = new Set<string>();
  const doneTx = new Set<string>();
  if (!addrs.length && !txs.length) return { done, doneTx };
  const rows = await db
    .select({ address: contracts.address, creationTx: contracts.creationTx })
    .from(contracts)
    .where(
      and(
        isNotNull(contracts.bytecodeHash),
        isNotNull(contracts.creationTx),
        sql`exists (select 1 from ${transactions} t where lower(t.hash) = ${contracts.creationTx} and t.created_contract = ${contracts.address})`,
        or(
          addrs.length ? inArray(contracts.address, addrs) : sql`false`,
          txs.length ? inArray(contracts.creationTx, txs) : sql`false`,
        ),
      ),
    );
  for (const r of rows) {
    done.add(r.address);
    if (r.creationTx) doneTx.add(r.creationTx);
  }
  return { done, doneTx };
}

/**
 * The genesis this run is bound to: the index's recorded genesis, which the RPC's
 * block 0 must equal. Throws BackfillRefused otherwise, before any write.
 */
export async function boundGenesis(db: ChainDb, rpc: Pick<BackfillRpc, "genesis">): Promise<string> {
  const [state] = await db.select({ g: indexerState.genesisHash }).from(indexerState).where(sql`${indexerState.id} = 1`);
  const indexGenesis = state?.g?.toLowerCase() ?? null;
  if (!indexGenesis) {
    throw new BackfillRefused("the index has no recorded genesis; run the indexer once (its genesis guard records it) before backfilling");
  }
  const rpcGenesis = (await rpc.genesis()).toLowerCase();
  if (rpcGenesis !== indexGenesis) {
    throw new BackfillRefused(`the RPC serves chain ${rpcGenesis} but the index holds chain ${indexGenesis}; refusing to mix them`);
  }
  return indexGenesis;
}

export async function backfillCreations(db: ChainDb, rpc: BackfillRpc, opts: BackfillOptions): Promise<BackfillResult> {
  const pageSize = Math.min(5000, Math.max(1, opts.pageSize ?? 500));
  const warn = opts.warn ?? (() => {});
  const log = opts.log ?? (() => {});
  const genesis = await boundGenesis(db, rpc);
  if (opts.cursor?.genesis !== undefined && opts.cursor.genesis.toLowerCase() !== genesis) {
    throw new BackfillRefused(
      `the checkpoint was taken on chain ${opts.cursor.genesis}, not this index's chain ${genesis}; pass --reset-cursor (or --from-height)`,
    );
  }
  const bind = (c: BackfillCursor): BackfillCursor => ({ height: c.height, hash: c.hash, genesis });
  const res: BackfillResult = { scanned: 0, recorded: 0, skipped: 0, relinked: 0, cursor: opts.cursor, unresolved: null };

  for (;;) {
    const cursor = res.cursor;
    const after = cursor ? sql`(${transactions.blockHeight}, ${transactions.hash}) > (${cursor.height}, ${cursor.hash})` : undefined;
    const rows = await db
      .select({
        hash: transactions.hash,
        from: transactions.from,
        to: transactions.to,
        blockHeight: transactions.blockHeight,
        status: receipts.status,
        contractAddress: receipts.contractAddress,
      })
      .from(transactions)
      .leftJoin(receipts, eq(receipts.txHash, transactions.hash))
      .where(
        and(
          isNotNull(transactions.blockHeight),
          // Canonical only: a tx left in a superseded block is not a deployment on this chain.
          sql`not exists (select 1 from ${blocks} b where b.hash = ${transactions.blockHash} and b.superseded)`,
          after,
          opts.toHeight != null ? sql`${transactions.blockHeight} <= ${opts.toHeight}` : undefined,
          or(eq(transactions.to, ARACHNID_FACTORY), isNotNull(receipts.contractAddress)),
        ),
      )
      .orderBy(transactions.blockHeight, transactions.hash)
      .limit(pageSize);
    if (!rows.length) return res;
    res.scanned += rows.length;

    const live = rows.filter((r) => r.status !== 0); // reverted: nothing was created
    if (!opts.dryRun) res.relinked += await repairCreationLinks(db, live.map((r) => r.hash));

    // Skip anything already complete (no RPC on a rerun).
    const createAddrs = live.filter((r) => r.contractAddress).map((r) => (r.contractAddress as string).toLowerCase());
    const factoryTxs = live.filter((r) => !r.contractAddress && r.to === ARACHNID_FACTORY).map((r) => r.hash.toLowerCase());
    const { done, doneTx } = await completeSets(db, createAddrs, factoryTxs);

    const candidates: ContractCandidate[] = [];
    const rowOf = new Map<string, number>(); // creation tx -> row index
    let firstFail: { index: number; reason: string } | null = null;
    const fail = (index: number, reason: string) => {
      if (!firstFail || index < firstFail.index) firstFail = { index, reason };
    };
    for (let i = 0; i < rows.length; i++) {
      const r = rows[i];
      if (r.status === 0) continue;
      const creator = r.from.toLowerCase();
      const creationTx = r.hash.toLowerCase();
      rowOf.set(creationTx, i);
      if (r.contractAddress) {
        const address = r.contractAddress.toLowerCase();
        if (done.has(address)) res.skipped++;
        else candidates.push({ address, creator, creationTx, kind: "CREATE" });
        continue;
      }
      if (doneTx.has(creationTx)) {
        res.skipped++;
        continue;
      }
      try {
        const tx = await rpc.getTransaction(r.hash as Hash);
        const address = arachnidDeployAddress(tx.input);
        if (address) candidates.push({ address, creator, creationTx, kind: "CREATE2" });
      } catch (err) {
        warn(`getTransaction ${r.hash} failed: ${(err as Error).message}`);
        fail(i, `eth_getTransactionByHash failed: ${(err as Error).message}`);
      }
    }

    // One getCode per candidate; concurrency 1 keeps a caller's rate limiter exact.
    const { rows: resolved, failed } = await resolveCandidatesDetailed(candidates, {
      getCode: (a) => rpc.getCode(a),
      nameFor: bookNameFor,
      concurrency: 1,
      warn,
    });
    for (const c of failed) fail(rowOf.get(c.creationTx) ?? 0, `eth_getCode ${c.address} failed`);

    if (opts.dryRun) {
      res.recorded += resolved.length;
      for (const c of resolved) log(`would record ${c.address} ${c.name ?? ""} tx=${c.creationTx}`);
    } else {
      res.recorded += await upsertContracts(db, resolved);
    }

    const stop = firstFail as { index: number; reason: string } | null;
    if (stop) {
      // Checkpoint just before the first unresolved creation, then stop: a rerun retries it.
      const prev = stop.index > 0 ? rows[stop.index - 1] : null;
      res.cursor = prev ? bind({ height: prev.blockHeight as number, hash: prev.hash }) : cursor;
      const at = rows[stop.index];
      res.unresolved = { hash: at.hash, blockHeight: at.blockHeight as number, reason: stop.reason };
      if (!opts.dryRun && res.cursor) opts.saveCursor?.(res.cursor);
      return res;
    }
    const last = rows[rows.length - 1];
    res.cursor = bind({ height: last.blockHeight as number, hash: last.hash });
    if (!opts.dryRun) opts.saveCursor?.(res.cursor);
    log(`page done through height ${res.cursor.height}: scanned=${res.scanned} recorded=${res.recorded} skipped=${res.skipped}`);
    if (rows.length < pageSize) return res;
  }
}
