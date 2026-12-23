#!/usr/bin/env node
/**
 * Vendor the TOK1B supply dashboard (crosswalk X16) from one citrate-chain checkout:
 *
 *   src/generated/supply-dashboard/*.ts, canonical.json   byte copies of citrate-chain
 *                                                          packages/supply-dashboard/src/
 *   src/generated/supply-dashboard-book.json               the TOK1B address book for the
 *                                                          supply page, or `null` while none
 *                                                          is published
 *
 * Usage:
 *   pnpm sync-supply-dashboard [--chain <citrate-chain dir>] [--book <tok1b-supply-book/1 json>] [--check]
 *
 *   --chain   the citrate-chain checkout (default: ../citrate-chain, or CITRATE_CHAIN_DIR)
 *   --book    the rehearsal (N1-6) or ceremony (N2-1) supply book written by the genesis
 *             builder; a `fixture` book is refused, so the explorer never shows test addresses
 *   --check   write nothing; exit 1 if a vendored source differs from the chain checkout
 *
 * The vendored sources are never edited here: they are the package's own files, so a review of
 * citrate-chain packages/supply-dashboard covers them.
 */
import { existsSync, readFileSync, readdirSync, writeFileSync, mkdirSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);
const argValue = (flag) => {
  const i = args.indexOf(flag);
  return i >= 0 ? args[i + 1] : undefined;
};
const CHECK_MODE = args.includes("--check");
const CHAIN = resolve(argValue("--chain") ?? process.env.CITRATE_CHAIN_DIR ?? resolve(REPO_ROOT, "..", "citrate-chain"));
const BOOK = argValue("--book");
const SRC = resolve(CHAIN, "packages", "supply-dashboard", "src");
const OUT = resolve(REPO_ROOT, "src", "generated", "supply-dashboard");
const BOOK_OUT = resolve(REPO_ROOT, "src", "generated", "supply-dashboard-book.json");

const fail = (msg) => {
  console.error(`[sync-supply-dashboard] ${msg}`);
  process.exit(1);
};
if (!existsSync(SRC)) fail(`not found: ${SRC}\n  Pass --chain <citrate-chain checkout> (or set CITRATE_CHAIN_DIR).`);

const files = readdirSync(SRC).filter((f) => f.endsWith(".ts") || f === "canonical.json").sort();
for (const need of ["index.ts", "canonical.json", "render.ts"]) if (!files.includes(need)) fail(`${SRC} has no ${need}`);

const outputs = new Map(files.map((f) => [resolve(OUT, f), readFileSync(resolve(SRC, f), "utf8")]));

if (BOOK !== undefined) {
  const book = JSON.parse(readFileSync(resolve(BOOK), "utf8"));
  if (book.format !== "tok1b-supply-book/1") fail(`${BOOK}: format is not tok1b-supply-book/1`);
  if (book.status !== "rehearsal" && book.status !== "ceremony") fail(`${BOOK}: status ${book.status} refused (rehearsal or ceremony only)`);
  outputs.set(BOOK_OUT, JSON.stringify(book, null, 2) + "\n");
}

if (CHECK_MODE) {
  let drift = false;
  for (const [path, text] of outputs) {
    if (path === BOOK_OUT) continue;
    const committed = existsSync(path) ? readFileSync(path, "utf8") : null;
    if (committed !== text) {
      drift = true;
      console.error(`[sync-supply-dashboard] ${path} is OUT OF SYNC with ${SRC}`);
    }
  }
  const extra = existsSync(OUT) ? readdirSync(OUT).filter((f) => !files.includes(f)) : [];
  for (const f of extra) {
    drift = true;
    console.error(`[sync-supply-dashboard] ${resolve(OUT, f)} is not in ${SRC}`);
  }
  if (drift) fail("run `pnpm sync-supply-dashboard --chain <citrate-chain>` and commit the diff.");
  console.log(`[sync-supply-dashboard] ${files.length} files match ${SRC}`);
  process.exit(0);
}

mkdirSync(OUT, { recursive: true });
for (const [path, text] of outputs) {
  writeFileSync(path, text);
  console.log(`[sync-supply-dashboard] wrote ${path}`);
}
