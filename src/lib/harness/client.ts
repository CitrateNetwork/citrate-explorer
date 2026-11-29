import { createPublicClient, http, fallback, type PublicClient } from "viem";
import { citrate } from "@/lib/citrate/chain";

/** Per-attempt read timeout. */
export const HARNESS_TIMEOUT_MS = 9_000;

const PRIMARY =
  process.env.NEXT_PUBLIC_CITRATE_RPC_URL ?? "https://rpc.citrate.ai";
// Optional direct-node fallback — used ONLY server-side (browser can't call http
// from an https page). Helps when the edge blips but the node is up. OPT-IN: set
// CITRATE_RPC_FALLBACK to a node URL to enable. We no longer hardcode a plaintext
// node IP (P-8 WP-8.1) — operators provide one explicitly, ideally over TLS.
const FALLBACK = process.env.CITRATE_RPC_FALLBACK;

const TRANSPORT_OPTS = { retryCount: 2, retryDelay: 700, timeout: HARNESS_TIMEOUT_MS };

export interface HarnessClientOptions {
  primary?: string;
  fallback?: string;
  /**
   * JSON-RPC batching: calls issued in the same tick go out as one batch POST
   * of at most this many calls. The Citrate node accepts batches of up to 100
   * (core/api/src/rpc_limits.rs MAX_BATCH_SIZE). Unset or 1 = no batching.
   */
  batchSize?: number;
  /** Transport-level retries per call (default 2). The log pager passes 0: it retries itself. */
  retryCount?: number;
  /**
   * Aborts every HTTP request this client makes (the log pager's read deadline).
   * It is merged with viem's own per-call timeout signal, so the timeout (and a
   * failover to the fallback URL) still applies.
   */
  signal?: AbortSignal;
  /** Per-call timeout in ms (default HARNESS_TIMEOUT_MS). */
  timeout?: number;
}

/**
 * fetch that aborts on either the request's own signal (viem's per-call timeout)
 * or `extra`. Passing `extra` as fetchOptions.signal instead would REPLACE the
 * timeout signal in viem's http transport and silently disable the timeout.
 */
function fetchWithSignal(extra: AbortSignal): typeof fetch {
  return (input, init) => fetch(input, { ...init, signal: init?.signal ? AbortSignal.any([init.signal, extra]) : extra });
}

/** Builds a read-only client. `harnessClient()` is this with the env config. */
export function buildHarnessClient(o: HarnessClientOptions = {}): PublicClient {
  const primary = o.primary ?? PRIMARY;
  const fallbackUrl = o.primary === undefined ? FALLBACK : o.fallback;
  const batch = o.batchSize && o.batchSize > 1 ? { batchSize: Math.min(100, o.batchSize), wait: 0 } : false;
  const opts = {
    ...TRANSPORT_OPTS,
    batch,
    ...(o.retryCount !== undefined ? { retryCount: Math.max(0, Math.floor(o.retryCount)) } : {}),
    ...(o.timeout !== undefined ? { timeout: Math.max(1, Math.floor(o.timeout)) } : {}),
    ...(o.signal ? { fetchFn: fetchWithSignal(o.signal) } : {}),
  };
  const transport = fallbackUrl
    ? fallback([http(primary, opts), http(fallbackUrl, opts)], {
        retryCount: o.retryCount !== undefined ? 0 : 1,
        rank: false,
      })
    : http(primary, opts);
  return createPublicClient({ chain: citrate, transport });
}

/**
 * The harness's read-only client. No account, no signer — structurally incapable
 * of writing. With a configured fallback it tries the fronted domain first, then
 * the raw node. RPC host is fixed server-side config (no SSRF). SERVER-ONLY.
 */
export function harnessClient(): PublicClient {
  return buildHarnessClient();
}

/**
 * The client the eth_getLogs pager reads through (src/lib/harness/logPaging.ts).
 * No transport retries: the pager retries -32002 and splits -32005 itself and
 * charges every call to one per-read budget, so each budgeted call is one HTTP
 * request (one per configured URL with a fallback). `signal` is the read's
 * deadline: aborting it cancels the request in flight. SERVER-ONLY.
 */
export function logReadClient(signal?: AbortSignal, o: Omit<HarnessClientOptions, "retryCount" | "signal"> = {}): PublicClient {
  return buildHarnessClient({ ...o, retryCount: 0, signal });
}
