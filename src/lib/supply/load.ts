/**
 * The /supply page (TOK1B N2-2, crosswalk X16): circulating supply and release calendar of the
 * TOK1B genesis, computed by the vendored package src/generated/supply-dashboard (citrate-chain
 * packages/supply-dashboard; `pnpm sync-supply-dashboard`).
 *
 * Data sources (Rule 11):
 *   - constants: src/generated/supply-dashboard/canonical.json (citrate-chain
 *     economics/generated/canonical.json);
 *   - addresses: src/generated/supply-dashboard-book.json, the rehearsal or ceremony supply book
 *     from the TOK1B genesis builder; `null` until one is published;
 *   - balances and NodeGrantPool views: live Citrate JSON-RPC through the read-only harness
 *     client (eth_chainId, eth_blockNumber, eth_getBalance, eth_call, eth_getBlockByNumber);
 *   - base fees burned: a figure covering every DAG block (indexer over all blocks or a node
 *     counter). None exists yet, so the page says so instead of showing a figure.
 * Any missing or inconsistent input gives the unavailable state; nothing is estimated.
 */
import {
  buildSupplyView,
  canonical,
  loadBook,
  loadEconomics,
  readClock,
  readSupplySnapshot,
  renderSupplyDashboard,
  type SupplyView,
  type Transport,
} from "@/generated/supply-dashboard/index.ts";
import type { PublicClient } from "viem";
import { citrateRequest } from "@/lib/citrate/rpc";

/**
 * The page's transport over the read-only harness client. Each method is a fixed literal (the
 * package's read set); anything else is refused, so no caller-supplied method reaches the node.
 */
export function harnessTransport(client: PublicClient): Transport {
  return async (method, params) => {
    switch (method) {
      case "eth_chainId":
        return citrateRequest(client, "eth_chainId", params);
      case "eth_blockNumber":
        return citrateRequest(client, "eth_blockNumber", params);
      case "eth_getBalance":
        return citrateRequest(client, "eth_getBalance", params);
      case "eth_call":
        return citrateRequest(client, "eth_call", params);
      case "eth_getBlockByNumber":
        return citrateRequest(client, "eth_getBlockByNumber", params);
      default:
        throw new Error(`supply page: ${method} refused (read-only)`);
    }
  };
}

export interface BaseFeeBurned {
  readonly grains: bigint;
  readonly throughBlock: bigint;
  readonly ref: string;
}

export interface SupplyPageInputs {
  /** The supply book JSON, or null while none is published. */
  readonly book: unknown;
  readonly transport: Transport;
  /** Base fees burned through a block, from a source covering every DAG block; null while none exists. */
  readonly baseFeeBurned: BaseFeeBurned | null;
  /** Mainnet T0 (unix seconds) from its governance record; null during the beta. */
  readonly t0: bigint | null;
}

export type SupplyPage =
  | { readonly kind: "unavailable"; readonly reason: string }
  | { readonly kind: "ready"; readonly view: SupplyView; readonly html: string };

const unavailable = (reason: string): SupplyPage => ({ kind: "unavailable", reason });

export async function loadSupplyPage(i: SupplyPageInputs): Promise<SupplyPage> {
  const econ = loadEconomics(canonical);
  if (i.book === null || i.book === undefined)
    return unavailable("No TOK1B supply address book is published yet (rehearsal genesis or ceremony genesis). No figures are shown.");
  let book;
  try {
    book = loadBook(i.book, econ);
  } catch (err) {
    return unavailable(`The supply address book is invalid: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (book.status === "fixture") return unavailable("The supply address book is a test fixture. No figures are shown.");
  if (i.baseFeeBurned === null)
    return unavailable("Base fees burned have no source covering every DAG block yet, so circulating supply is not shown.");
  try {
    // State is read at the executed head (checked before and after); the base-fee figure must
    // run through that same head.
    const snapshot = await readSupplySnapshot(i.transport, book, econ, { baseFeeBurned: i.baseFeeBurned });
    const clock = await readClock(i.transport, econ, { blockNumber: snapshot.blockNumber });
    const view = buildSupplyView({ econ, book, snapshot, clock, t0: i.t0 });
    return { kind: "ready", view, html: renderSupplyDashboard(view) };
  } catch (err) {
    return unavailable(`Chain read failed: ${err instanceof Error ? err.message : String(err)}`);
  }
}
