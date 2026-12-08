/**
 * Backfill the `contracts` table from the already-indexed chain, and label it
 * from the canonical 40204 address book.
 *
 * The indexer only started writing `contracts` with the contract-index change;
 * every block ingested before that left the table empty. The scan phase
 * (src/lib/indexer/contractBackfill.ts) walks the indexed `transactions` +
 * `receipts` and records the same creations the indexer now records.
 *
 * Phases (each idempotent; re-running converges):
 *   1. labels: seed/refresh contracts.name for every book address (a full
 *      verification's name outranks the book). Skip with --skip-labels.
 *   2. scan:   keyset-paged walk of indexed creation txs from the cursor. It
 *      stops, checkpointed just before it, at a creation it could not resolve
 *      (an RPC read failed); the script then exits 1 and a rerun retries it.
 *   3. code:   fill bytecode_hash for any contracts row still missing it
 *      (e.g. book rows whose block predates the index). Skip with --skip-code.
 *
 * Read-mostly: the DB is only read in --dry-run; RPC is read-only and
 * rate-limited (BACKFILL_RPC_RPS, default 5 req/s). Resumable: the checkpoint
 * is written to the cursor file after every page, and rows that are already
 * complete (including their transactions.created_contract link) are skipped
 * without any RPC.
 *
 *   DATABASE_URL=… DATABASE_CA_CERT="$(cat ca.pem)" \
 *     npx tsx scripts/indexer/backfill-contracts.ts [--dry-run] [--from-height N]
 *     [--to-height N] [--page-size 500] [--cursor-file .backfill-contracts.cursor]
 *     [--reset-cursor] [--skip-labels] [--skip-code]
 *
 * Optional env: NEXT_PUBLIC_CITRATE_RPC_URL (default https://rpc.citrate.ai),
 * CITRATE_RPC_FALLBACK, BACKFILL_RPC_RPS.
 */
import { existsSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { and, eq, isNull } from "drizzle-orm";
import { keccak256, type Address, type Hash, type Hex } from "viem";
import { getDb } from "@/lib/db/client";
import { contracts } from "@/lib/db/schema";
import { harnessClient } from "@/lib/harness/client";
import { backfillCreations, BackfillRefused, boundGenesis, type BackfillCursor } from "@/lib/indexer/contractBackfill";
import { GENESIS_REFUSED_EXIT, liveGenesisRpc } from "@/lib/indexer/genesis";
import { bookMatchesIndex, seedBookLabels } from "@/lib/indexer/contractLabels";
import type { ChainDb } from "@/lib/indexer/types";
import { fatal, installProcessGuard } from "@/lib/process/guard";

installProcessGuard("backfill-contracts");

interface Args {
  dryRun: boolean;
  fromHeight: number | null;
  toHeight: number | null;
  pageSize: number;
  cursorFile: string;
  resetCursor: boolean;
  skipLabels: boolean;
  skipCode: boolean;
}

function parseArgs(argv: string[]): Args {
  const a: Args = {
    dryRun: false,
    fromHeight: null,
    toHeight: null,
    pageSize: 500,
    cursorFile: ".backfill-contracts.cursor",
    resetCursor: false,
    skipLabels: false,
    skipCode: false,
  };
  const int = (flag: string, v: string | undefined) => {
    const n = Number(v);
    if (!Number.isInteger(n) || n < 0) throw new Error(`${flag} needs a non-negative integer`);
    return n;
  };
  for (let i = 0; i < argv.length; i++) {
    const f = argv[i];
    if (f === "--dry-run") a.dryRun = true;
    else if (f === "--from-height") a.fromHeight = int(f, argv[++i]);
    else if (f === "--to-height") a.toHeight = int(f, argv[++i]);
    else if (f === "--page-size") a.pageSize = Math.min(5000, Math.max(1, int(f, argv[++i])));
    else if (f === "--cursor-file") a.cursorFile = argv[++i] ?? a.cursorFile;
    else if (f === "--reset-cursor") a.resetCursor = true;
    else if (f === "--skip-labels") a.skipLabels = true;
    else if (f === "--skip-code") a.skipCode = true;
    else throw new Error(`unknown flag ${f}`);
  }
  return a;
}

/** Spaces RPC calls to at most `rps` per second (sequential callers). */
function rateLimiter(rps: number) {
  const gap = 1000 / Math.max(0.1, rps);
  let nextAt = 0;
  return async <T>(fn: () => Promise<T>): Promise<T> => {
    const now = Date.now();
    const wait = Math.max(0, nextAt - now);
    nextAt = Math.max(now, nextAt) + gap;
    if (wait) await new Promise((r) => setTimeout(r, wait));
    return fn();
  };
}

function readCursor(file: string): BackfillCursor | null {
  if (!existsSync(file)) return null;
  try {
    const c = JSON.parse(readFileSync(file, "utf8"));
    return Number.isInteger(c.height) && typeof c.hash === "string" && (c.genesis === undefined || typeof c.genesis === "string")
      ? c
      : null;
  } catch {
    return null;
  }
}

const log = (...a: unknown[]) => console.log("[backfill-contracts]", ...a);

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const db = getDb() as unknown as ChainDb | null;
  if (!db) throw new Error("set DATABASE_URL (and DATABASE_CA_CERT for a TLS cluster)");
  const client = harnessClient();
  const limited = rateLimiter(Number(process.env.BACKFILL_RPC_RPS ?? 5));
  const getCode = (address: Address) => limited(() => client.getCode({ address }));
  const warn = (m: string) => console.warn("[backfill-contracts]", m);
  const mode = args.dryRun ? "DRY RUN (no writes)" : "write";
  log(`mode=${mode} page=${args.pageSize} rps=${process.env.BACKFILL_RPC_RPS ?? 5}`);

  // 0. Chain binding: the RPC's block 0 must be the index's recorded genesis.
  const genesisRpc = liveGenesisRpc(client);
  const rpcGenesis = async () => {
    const g = await genesisRpc.blockHashAt(0);
    if (!g) throw new Error("RPC returned no block 0; cannot check the genesis");
    return g;
  };
  const genesis = await boundGenesis(db, { genesis: rpcGenesis });

  // 1. Labels from the address book (only for the chain the book describes).
  const bookChain = args.skipLabels ? null : await bookMatchesIndex(db);
  if (bookChain && !bookChain.ok) {
    warn(`labels skipped: the vendored book is for chain ${bookChain.bookGenesis}, the index for ${genesis}`);
  } else if (!args.skipLabels) {
    const r = await seedBookLabels(db, { dryRun: args.dryRun, warn });
    log(
      `labels: ${r.total} book address(es); ${r.renamed} to (re)label, ${r.unchanged} unchanged, ` +
        `${r.conflicts.length} verified-name conflict(s) kept`,
    );
  }

  // 2. Scan indexed creation txs.
  // A dry run never touches the checkpoint file: --reset-cursor only resets in memory.
  if (args.resetCursor && !args.dryRun && existsSync(args.cursorFile)) rmSync(args.cursorFile);
  const start: BackfillCursor | null =
    args.fromHeight !== null ? { height: args.fromHeight, hash: "" } : args.resetCursor ? null : readCursor(args.cursorFile);
  if (start) log(`resuming after height=${start.height} hash=${start.hash || "(start of height)"}`);
  const scan = await backfillCreations(
    db,
    {
      genesis: rpcGenesis,
      getTransaction: (hash: Hash) => limited(() => client.getTransaction({ hash })),
      getCode,
    },
    {
      cursor: start,
      toHeight: args.toHeight,
      pageSize: args.pageSize,
      dryRun: args.dryRun,
      saveCursor: (c) => writeFileSync(args.cursorFile, JSON.stringify(c) + "\n"),
      warn,
      log: (m) => log(m),
    },
  );
  const { scanned, recorded: written, skipped, relinked } = scan;
  log(`scan: scanned=${scanned} recorded=${written} skipped(complete)=${skipped} relinked=${relinked}`);

  // 3. Fill bytecode_hash where still missing (book rows, getCode failures).
  if (!args.skipCode) {
    const missing = await db
      .select({ address: contracts.address })
      .from(contracts)
      .where(isNull(contracts.bytecodeHash));
    let filled = 0;
    for (const { address } of missing) {
      let code: Hex | undefined;
      try {
        code = await getCode(address as Address);
      } catch (err) {
        warn(`getCode ${address} failed: ${(err as Error).message}`);
        continue;
      }
      if (!code || code === "0x") {
        warn(`${address} has no code on-chain; bytecode_hash left null`);
        continue;
      }
      filled++;
      if (!args.dryRun) {
        await db
          .update(contracts)
          .set({ bytecodeHash: keccak256(code) })
          .where(and(eq(contracts.address, address), isNull(contracts.bytecodeHash)));
      }
    }
    log(`code: ${missing.length} row(s) missing bytecode_hash; ${filled} filled${args.dryRun ? " (dry run)" : ""}`);
  }

  log(`done: scanned=${scanned} recorded=${written} skipped(complete)=${skipped} relinked=${relinked} mode=${mode}`);
  if (scan.unresolved) {
    const u = scan.unresolved;
    console.error(
      `[backfill-contracts] stopped at an unresolved creation: tx ${u.hash} (height ${u.blockHeight}): ${u.reason}. ` +
        `The checkpoint is just before it; rerun to retry.`,
    );
    process.exitCode = 1;
  }
}

main().then(
  () => process.exit(process.exitCode ?? 0),
  (e) => {
    if (e instanceof BackfillRefused) {
      console.error("[backfill-contracts] refused:", e.message);
      process.exit(GENESIS_REFUSED_EXIT);
    }
    fatal("backfill-contracts", "fatal", e);
  },
);
