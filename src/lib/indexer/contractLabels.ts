/**
 * Contract name labels from the canonical 40204 address book.
 *
 * Source: the vendored copy of citrate-chain `contracts/addresses/40204.json` in
 * src/generated/addresses.json (refresh with `CITRATE_CHAIN_DIR=… pnpm
 * sync-addresses`). The explorer never reads a sibling checkout at runtime. The
 * book names addresses only; a contract's creation tx and creator come from the
 * index (the indexer and `pnpm indexer:backfill-contracts`).
 *
 * Labelled sections: `contracts`, `aaStack`, `genesis`, `governance`
 * (GOVERNANCE / GUARDIAN) and the top-level single-contract keys
 * (`CitrateMemberSBT`, `MembershipStakeVault`). `precompiles` are NOT labelled
 * here: they are native precompile slots, not deployed contracts. `deployer`,
 * `accounts` and `emissionPoolHolder` are not labelled as contracts: on r1005 to
 * r1007 they are EOAs; on a `bookKind: "tok1b"` book `accounts` are block-0 role
 * accounts and the emission pool holder has no code. A `tok1b` book has no
 * `aaStack` section and no top-level single-contract keys; an absent section
 * labels nothing.
 *
 * Name precedence when seeding `contracts.name`:
 *  - a contract with a FULL verification of its indexed code
 *    (./contractVerification.ts, the authoritative verified_contracts records)
 *    is named by its verified contract name; when the book disagrees, the
 *    disagreement is reported (logged), and the verified name is kept;
 *  - otherwise the book name wins over null and over any earlier name (a
 *    re-roll re-labels). A partial or similar match does not outrank the book.
 */
import { inArray, sql } from "drizzle-orm";
import book from "@/generated/addresses.json";
import { contracts, indexerState } from "@/lib/db/schema";
import type { ChainDb } from "./types";
import { fullMatchName } from "./contractVerification";

const ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/;
/** Top-level keys of the book that are metadata or EOAs, not contracts. */
const NON_CONTRACT_KEYS = new Set(["deployer", "accounts", "emissionPoolHolder"]);
const SECTION_KEYS = ["contracts", "aaStack", "genesis", "governance"] as const;

export interface BookLabel {
  /** Lowercase address. */
  address: string;
  name: string;
  /** Book section the name came from ("contracts", "aaStack", …, or "top-level"). */
  section: string;
}

type Json = Record<string, unknown>;

/**
 * Pure: derives the label list from a book. Exposed with an explicit argument
 * so tests can feed fixtures; {@link bookLabels} binds the vendored copy.
 *
 * One label per address. The r1007 book names some contracts in two sections
 * (`governance.GOVERNANCE` is `contracts.GovernanceTimelock`; the top-level
 * `CitrateMemberSBT` repeats `contracts.CitrateMemberSBT`), so a name in a later
 * section is an alias and the earliest section's name is the label (sections
 * in SECTION_KEYS order, then top-level keys). Throws only if ONE section names
 * an address twice under different names, which would make the label ambiguous.
 */
export function deriveBookLabels(bookJson: Json): BookLabel[] {
  const out = new Map<string, BookLabel>();
  const add = (name: string, value: unknown, section: string) => {
    if (typeof value !== "string" || !ADDRESS_RE.test(value)) return;
    const address = value.toLowerCase();
    const prior = out.get(address);
    if (prior) {
      if (prior.section === section && prior.name !== name) {
        throw new Error(`address book section ${section} names ${address} twice: ${prior.name} and ${name}`);
      }
      return;
    }
    out.set(address, { address, name, section });
  };

  for (const section of SECTION_KEYS) {
    const map = bookJson[section];
    if (!map || typeof map !== "object") continue;
    for (const [name, value] of Object.entries(map as Json)) add(name, value, section);
  }
  for (const [name, value] of Object.entries(bookJson)) {
    if (NON_CONTRACT_KEYS.has(name)) continue;
    if (typeof value === "string") add(name, value, "top-level");
  }
  return [...out.values()];
}

/**
 * Whether the vendored book describes the chain this index holds: the book's
 * `genesisHash` equals indexer_state.genesis_hash. Label seeding is skipped
 * otherwise, so a book for one chain generation never labels another's index.
 */
export async function bookMatchesIndex(
  db: ChainDb,
  bookGenesis: string | null = typeof (book as Json).genesisHash === "string" ? ((book as Json).genesisHash as string) : null,
): Promise<{ ok: boolean; bookGenesis: string | null; indexGenesis: string | null }> {
  const [state] = await db.select({ g: indexerState.genesisHash }).from(indexerState).where(sql`${indexerState.id} = 1`);
  const indexGenesis = state?.g?.toLowerCase() ?? null;
  const b = bookGenesis?.toLowerCase() ?? null;
  return { ok: b !== null && b === indexGenesis, bookGenesis: b, indexGenesis };
}

let cached: BookLabel[] | null = null;
let byAddress: Map<string, BookLabel> | null = null;

/** Labels from the vendored canonical book (memoized). */
export function bookLabels(): BookLabel[] {
  if (!cached) cached = deriveBookLabels(book as Json);
  return cached;
}

/** Book name for an address (any case), or null. */
export function bookNameFor(address: string): string | null {
  if (!byAddress) byAddress = new Map(bookLabels().map((l) => [l.address, l]));
  return byAddress.get(address.toLowerCase())?.name ?? null;
}

export interface ExistingContractName {
  address: string;
  name: string | null;
  /** The contract name of a FULL verification of the indexed code, or null. */
  verifiedName: string | null;
}

export interface LabelConflict {
  address: string;
  bookName: string;
  verifiedName: string;
}

export interface LabelPlan {
  /** The name each label's row will carry (book or verified name). */
  names: Map<string, string>;
  /** Rows whose name will change (new, null, or different). */
  rename: BookLabel[];
  /** Fully verified rows whose verified name differs from the book: verified name kept, reported. */
  conflicts: LabelConflict[];
  /** Rows already carrying the name they will keep. */
  unchanged: BookLabel[];
}

/** Pure: decides what seeding will do to each label given the current rows. */
export function planLabelUpserts(
  labels: readonly BookLabel[],
  existing: readonly ExistingContractName[],
): LabelPlan {
  const current = new Map(existing.map((e) => [e.address.toLowerCase(), e]));
  const plan: LabelPlan = { names: new Map(), rename: [], conflicts: [], unchanged: [] };
  for (const l of labels) {
    const row = current.get(l.address);
    const verifiedName = row?.verifiedName ?? null;
    const name = verifiedName ?? l.name;
    plan.names.set(l.address, name);
    if (verifiedName && verifiedName !== l.name) {
      plan.conflicts.push({ address: l.address, bookName: l.name, verifiedName });
    }
    if (row && row.name === name) plan.unchanged.push(l);
    else plan.rename.push(l);
  }
  return plan;
}

/**
 * The idempotent label upsert: inserts a row per label, or sets the name the
 * plan chose on an existing row. Built separately from the write so the SQL is
 * unit-testable.
 */
export function labelsUpsert(db: ChainDb, labels: readonly BookLabel[], names: ReadonlyMap<string, string> = new Map()) {
  return db
    .insert(contracts)
    .values(labels.map((l) => ({ address: l.address, name: names.get(l.address) ?? l.name })))
    .onConflictDoUpdate({
      target: contracts.address,
      set: { name: sql`excluded.name` },
    });
}

export interface SeedResult {
  total: number;
  renamed: number;
  unchanged: number;
  conflicts: LabelConflict[];
  dryRun: boolean;
}

/**
 * Seeds / refreshes `contracts.name` for every book address. One read (with
 * each row's full-verification name) + one batched write. With dryRun, reads
 * and plans but writes nothing.
 */
export async function seedBookLabels(
  db: ChainDb,
  opts: { labels?: readonly BookLabel[]; dryRun?: boolean; warn?: (msg: string) => void } = {},
): Promise<SeedResult> {
  const labels = opts.labels ?? bookLabels();
  const warn = opts.warn ?? ((m: string) => console.warn(m));
  if (!labels.length) return { total: 0, renamed: 0, unchanged: 0, conflicts: [], dryRun: !!opts.dryRun };
  const existing = await db
    .select({ address: contracts.address, name: contracts.name, verifiedName: fullMatchName })
    .from(contracts)
    .where(inArray(contracts.address, labels.map((l) => l.address)));
  const plan = planLabelUpserts(labels, existing);
  for (const c of plan.conflicts) {
    warn(
      `[contract-labels] ${c.address}: verified name "${c.verifiedName}" differs from address-book name "${c.bookName}"; keeping the verified name`,
    );
  }
  if (!opts.dryRun) await labelsUpsert(db, labels, plan.names);
  return {
    total: labels.length,
    renamed: plan.rename.length,
    unchanged: plan.unchanged.length,
    conflicts: plan.conflicts,
    dryRun: !!opts.dryRun,
  };
}
