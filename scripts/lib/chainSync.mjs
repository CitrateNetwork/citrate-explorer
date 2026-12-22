/**
 * Pure helpers for `scripts/sync-addresses.mjs`: turn citrate-chain sources into the explorer's
 * generated 40204 chain constants (`src/generated/chainConstants.json`). No I/O here, so the
 * parsers and the fail-closed rules are unit-tested (src/lib/citrate/chainSync.test.ts).
 *
 * Inputs (all from one citrate-chain checkout):
 *   - contracts/addresses/40204.json            the address book (its `precompiles` section)
 *   - core/execution/src/precompiles/mod.rs     PURE_PRECOMPILE_ADDRESSES + AGENT_FORK_PRECOMPILE_ADDRESSES
 *   - core/economics/assets/tok1b/tok1b-alloc.json   the block-0 SALT allocation of the live chain
 */

const PRECOMPILE_TABLES = [
  ["PURE_PRECOMPILE_ADDRESSES", "pure"],
  ["AGENT_FORK_PRECOMPILE_ADDRESSES", "agent"],
];

const ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/;

/** A short precompile id like "0x0112" as a 20-byte lowercase address. */
function shortToAddress(short) {
  const hex = short.replace(/^0x/i, "").toLowerCase();
  if (!/^[0-9a-f]{1,40}$/.test(hex)) throw new Error(`bad precompile address ${short}`);
  return `0x${hex.padStart(40, "0")}`;
}

/** SCREAMING_SNAKE to PascalCase: LORA_APPLY -> LoraApply. */
export function pascalFromConst(name) {
  return name
    .toLowerCase()
    .split("_")
    .filter(Boolean)
    .map((w) => w[0].toUpperCase() + w.slice(1))
    .join("");
}

/**
 * Read both precompile address tables from mod.rs. Each element line is
 * `path::CONST_NAME, // 0xNNNN ...`; the address comes from the comment, the name from the element.
 * Fails if a table is missing, a line does not parse, or the count disagrees with the declared size.
 */
export function parsePrecompileTables(rs) {
  const out = [];
  for (const [table, kind] of PRECOMPILE_TABLES) {
    const head = new RegExp(`pub const ${table}: \\[\\[u8; 20\\]; (\\d+)\\] = \\[([\\s\\S]*?)\\n\\];`);
    const m = rs.match(head);
    if (!m) throw new Error(`precompiles: ${table} not found in mod.rs`);
    const declared = Number(m[1]);
    const rows = m[2].split("\n").map((l) => l.trim()).filter((l) => l && !l.startsWith("//"));
    for (const row of rows) {
      const r = row.match(/^([A-Za-z0-9_:]+),\s*\/\/\s*(0x[0-9A-Fa-f]+)\b/);
      if (!r) throw new Error(`precompiles: cannot parse ${table} element: ${row}`);
      const constName = r[1].split("::").pop();
      out.push({ address: shortToAddress(r[2]), constName, table: kind });
    }
    const found = out.filter((e) => e.table === kind).length;
    if (found !== declared) throw new Error(`precompiles: ${table} declares ${declared} entries but lists ${found}`);
  }
  return out;
}

/** 1 SALT in wei: the allocation file stores every balance as 0x-hex wei. */
const WEI_PER_SALT = 10n ** 18n;

/** Whole SALT from a 0x-hex wei balance. A sub-SALT remainder means the file is not what we expect. */
function saltFromWei(hex, address) {
  if (typeof hex !== "string" || !/^0x[0-9a-fA-F]+$/.test(hex)) {
    throw new Error(`genesis alloc: bad balance for ${address}: ${JSON.stringify(hex)}`);
  }
  const wei = BigInt(hex);
  if (wei % WEI_PER_SALT !== 0n) {
    throw new Error(`genesis alloc: ${address} balance ${wei} wei is not a whole SALT`);
  }
  return (wei / WEI_PER_SALT).toString();
}

/**
 * The funded accounts of the live chain's block-0 allocation
 * (`core/economics/assets/tok1b/tok1b-alloc.json`), one row per account with a non-zero balance.
 *
 * `bucket` is the allocation's own name for the account (TREASURY, NODE_GRANT_POOL, RESERVE_A, …) or
 * null for a funded account that is not a bucket (a funded contract such as EntryPoint, or the
 * emission pool holder) — those are labelled from the address book.
 *
 * Why not `core/economics/src/genesis.rs`: that file still carries `GenesisConfig::testnet_beta`, an
 * r1005-era allocation the live chain has not used since r1006. Reading it labelled the wrong
 * accounts and left the real treasury and faucet of every later network unlabelled.
 *
 * Fail-closed: another profile's file, a malformed balance, a sub-SALT balance, a bucket with no
 * funded account, or an empty account list is an error, never a partial list.
 */
export function parseGenesisAllocations(alloc) {
  const format = String(alloc?.format ?? "");
  if (!format.startsWith("tok1b-genesis-alloc/")) {
    throw new Error(`genesis alloc: unsupported format ${JSON.stringify(alloc?.format)} (expected tok1b-genesis-alloc/*)`);
  }
  if (!Array.isArray(alloc.accounts)) throw new Error("genesis alloc: accounts is not an array");
  const bucketOf = new Map();
  for (const [name, address] of Object.entries(alloc.buckets ?? {})) {
    if (typeof address !== "string" || !ADDRESS_RE.test(address)) {
      throw new Error(`genesis alloc: bucket ${name} is not a 20-byte hex: ${address}`);
    }
    bucketOf.set(address.toLowerCase(), name);
  }
  const out = [];
  const fundedBuckets = new Set();
  for (const account of alloc.accounts) {
    if (typeof account?.address !== "string" || !ADDRESS_RE.test(account.address)) {
      throw new Error(`genesis alloc: account address is not a 20-byte hex: ${JSON.stringify(account?.address)}`);
    }
    const genesisSalt = saltFromWei(account.balance, account.address);
    if (genesisSalt === "0") continue;
    const bucket = bucketOf.get(account.address.toLowerCase()) ?? null;
    if (bucket) fundedBuckets.add(bucket);
    out.push({ address: account.address.toLowerCase(), bucket, genesisSalt });
  }
  const unfunded = [...bucketOf.values()].filter((name) => !fundedBuckets.has(name));
  if (unfunded.length) throw new Error(`genesis alloc: bucket(s) with no funded account: ${unfunded.join(", ")}`);
  if (out.length === 0) throw new Error("genesis alloc: no funded accounts");
  return out;
}

const BOOK_SECTIONS = ["contracts", "accounts", "genesis", "precompiles", "aaStack"];

/**
 * Every named address in the book, first name wins, plus `emissionPoolHolder` (a book scalar that is
 * not inside a section). Used to label a funded genesis account that the allocation does not bucket.
 */
function bookNamesByAddress(book) {
  const byAddress = new Map();
  const add = (name, address) => {
    if (typeof address !== "string" || !ADDRESS_RE.test(address)) return;
    const key = address.toLowerCase();
    if (!byAddress.has(key)) byAddress.set(key, name);
  };
  for (const section of BOOK_SECTIONS) {
    for (const [name, address] of Object.entries(book?.[section] ?? {})) add(name, address);
  }
  add("emissionPoolHolder", book?.emissionPoolHolder);
  return byAddress;
}

/**
 * Merge the book's precompiles with the chain tables (by address; a book name wins, else the
 * chain constant in PascalCase), attach descriptions and genesis labels, and fail closed on any
 * precompile without a description or genesis account without a label.
 */
export function buildChainConstants({ book, precompileRs, genesisAlloc, descriptions, genesisLabels }) {
  if (book?.chainId !== 40204) throw new Error(`book chainId is ${book?.chainId}, expected 40204`);
  const byAddr = new Map();
  for (const [name, a] of Object.entries(book.precompiles ?? {})) {
    if (typeof a !== "string" || !ADDRESS_RE.test(a)) throw new Error(`book precompile ${name} is not a 20-byte hex: ${a}`);
    byAddr.set(a.toLowerCase(), { name, sources: ["book"] });
  }
  for (const e of parsePrecompileTables(precompileRs)) {
    const hit = byAddr.get(e.address);
    if (hit) hit.sources.push(`chain:${e.table}`);
    else byAddr.set(e.address, { name: pascalFromConst(e.constName), sources: [`chain:${e.table}`] });
  }
  const missing = [];
  const precompiles = [...byAddr.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([address, v]) => {
      const purpose = descriptions[v.name];
      if (!purpose) missing.push(`${v.name} (${address})`);
      return { address, name: v.name, purpose: purpose ?? "", sources: v.sources };
    });
  if (missing.length) throw new Error(`no catalog description for precompile(s): ${missing.join(", ")}`);

  const bookNames = bookNamesByAddress(book);
  const unlabeled = [];
  const genesisAllocations = parseGenesisAllocations(genesisAlloc).map((g) => {
    const key = g.bucket ?? bookNames.get(g.address);
    const label = key ? genesisLabels[key] : undefined;
    if (!label) unlabeled.push(key ? `${key} (${g.address})` : g.address);
    return { address: g.address, label: label ?? "", genesisSalt: g.genesisSalt };
  });
  if (unlabeled.length) throw new Error(`no label for genesis account(s): ${unlabeled.join(", ")}`);
  return { precompiles, genesisAllocations };
}

/** Stable JSON for the committed file (with a do-not-edit header), newline-terminated. */
export function serializeChainConstants(constants) {
  return (
    JSON.stringify(
      {
        $comment:
          "GENERATED by `pnpm sync-addresses` from citrate-chain (contracts/addresses/40204.json, " +
          "core/execution/src/precompiles/mod.rs, core/economics/assets/tok1b/tok1b-alloc.json). Do not edit by hand.",
        chainId: 40204,
        precompiles: constants.precompiles,
        genesisAllocations: constants.genesisAllocations,
      },
      null,
      2,
    ) + "\n"
  );
}
