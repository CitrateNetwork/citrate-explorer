import type { Address, Hex } from "viem";
import { getChainStatus, getAddress, getBalance, getTransaction, getLogs, readContract } from "@/lib/harness/ops";
import { harnessClient, logReadClient } from "@/lib/harness/client";
import { citrateRequest } from "@/lib/citrate/rpc";
import { guardProxyCall } from "@/lib/harness/allowlist";
import { erc20Abi } from "@/lib/citrate/abi";
import { searchTransactions } from "@/lib/indexer/repository";
import { validateApiKey, extractApiKey, clientIp, INVALID_KEY_MESSAGE } from "@/lib/api/keys";
import { checkRateLimit } from "@/lib/api/ratelimit";
import { publicMessage } from "@/lib/api/errors";
import {
  classifyLogsError,
  DEFAULT_LOG_RETRY,
  LogReadTracker,
  LogsUnavailableError,
  RPC_LIMIT_EXCEEDED,
  RPC_RESOURCE_UNAVAILABLE,
  rpcErrorInfo,
  withLogsRetry,
} from "@/lib/harness/logPaging";

/**
 * Etherscan-compatible REST surface: `/api/v1?module=&action=&...&apikey=`.
 * Envelope `{status, message, result}` (proxy module returns the raw JSON-RPC
 * envelope) so existing tooling works against CitrateScan. Key-gated + rate
 * limited (P-7). Index-dependent actions degrade honestly when the indexer/DB
 * isn't provisioned. (See EXPLORER_SPEC.md §3.)
 */
const ok = (result: unknown, message = "OK") => Response.json({ status: "1", message, result });
const noData = (message = "No records found") => Response.json({ status: "0", message, result: [] });
const fail = (message: string) => Response.json({ status: "0", message, result: null });
const rpcOk = (result: unknown) => Response.json({ jsonrpc: "2.0", id: 1, result });
const rpcErr = (message: string, code = -32600, data?: unknown, init?: ResponseInit) =>
  Response.json({ jsonrpc: "2.0", id: 1, error: data === undefined ? { code, message } : { code, message, data } }, init);
/** Seconds a caller should wait before retrying a read the node could not serve yet. */
const LOGS_RETRY_AFTER_S = "5";

export async function GET(req: Request) {
  // Key + rate limit.
  const check = await validateApiKey(extractApiKey(req), clientIp(req));
  if (check.unavailable) {
    return Response.json(
      { status: "0", message: "API key service unavailable", result: null },
      { status: 503, headers: { "retry-after": "60" } },
    );
  }
  if (check.throttled) {
    return Response.json(
      { status: "0", message: "Max rate limit reached", result: null },
      { status: 429, headers: { "retry-after": String(check.retryAfter ?? 1) } },
    );
  }
  if (check.id.startsWith("bad:")) return fail(INVALID_KEY_MESSAGE);
  if (check.quotaExceeded) {
    return Response.json(
      { status: "0", message: "Daily API key quota exceeded", result: null },
      { status: 429, headers: { "retry-after": "3600" } },
    );
  }
  const rl = await checkRateLimit(check.id, check.perSec || 2);
  if (!rl.ok) {
    return Response.json(
      { status: "0", message: "Max rate limit reached", result: null },
      { status: 429, headers: { "retry-after": String(rl.retryAfter ?? 1) } },
    );
  }

  const p = new URL(req.url).searchParams;
  const mod = (p.get("module") || "").toLowerCase();
  const action = p.get("action") || "";

  try {
    // ---- proxy: JSON-RPC passthrough (allowlisted read methods) ----
    if (mod === "proxy") {
      const params = buildProxyParams(action, p);
      if (params === null) return rpcErr("params is not valid JSON", -32602);
      // One chokepoint: method allowlist + per-method bounds (PBA-L3c-039: a raw
      // eth_getLogs must not bypass the ops.getLogs range/address/topic limits).
      const guarded = guardProxyCall(action, params);
      if (!guarded.ok) return rpcErr(guarded.error, guarded.code === -32601 ? -32600 : guarded.code);
      if (action === "eth_getLogs") {
        // A retryable -32002 is retried with back-off; an exhausted retry or an
        // over-limit range is reported with the node's code, never as [].
        const f = guarded.params[0] as { fromBlock?: string; toBlock?: string };
        const from = typeof f?.fromBlock === "string" ? BigInt(f.fromBlock) : null;
        const to = typeof f?.toBlock === "string" ? BigInt(f.toBlock) : null;
        const tracker = new LogReadTracker();
        const logs = logReadClient(tracker.signal);
        try {
          return rpcOk(await withLogsRetry(() => citrateRequest(logs, action, guarded.params), from, to, DEFAULT_LOG_RETRY, tracker));
        } catch (err) {
          if (err instanceof LogsUnavailableError) {
            return rpcErr(err.message, RPC_RESOURCE_UNAVAILABLE, { retryable: true }, { status: 503, headers: { "retry-after": LOGS_RETRY_AFTER_S } });
          }
          if (classifyLogsError(err) === "range-too-large") {
            // Keep the node's validated limit, so a client can page (and tell this from a method budget).
            const max = (rpcErrorInfo(err)?.data as { maxBlockRange: number }).maxBlockRange;
            return rpcErr("eth_getLogs range is over this node's limit; request it in smaller pages", RPC_LIMIT_EXCEEDED, { maxBlockRange: max });
          }
          throw err;
        }
      }
      const result = await citrateRequest(harnessClient(), action, guarded.params);
      return rpcOk(result);
    }

    // ---- account ----
    if (mod === "account") {
      if (action === "balance") {
        const a = p.get("address");
        if (!isAddr(a)) return fail("invalid address");
        return ok((await getAddress(a as Address)).balanceWei);
      }
      if (action === "balancemulti") {
        const addrs = (p.get("address") || "").split(",").filter(isAddr).slice(0, 20);
        const out = await Promise.all(addrs.map(async (a) => ({ account: a, balance: (await getBalance(a as Address)).balance.grains })));
        return ok(out);
      }
      if (action === "txlist") {
        const a = p.get("address");
        if (!isAddr(a)) return fail("invalid address");
        const res = await searchTransactions(a as Address, 100);
        if (!("provisioned" in res) || res.provisioned === false) return noData("No transactions found (indexer not provisioned)");
        return ((res as { results: unknown[] }).results.length ? ok((res as { results: unknown[] }).results) : noData("No transactions found"));
      }
      if (action === "txlistinternal") return noData("No internal transactions found (indexing in P-2+)");
      if (action === "tokentx" || action === "tokennfttx") return noData("No token transfers found (token indexing pending)");
      if (action === "getminedblocks") return noData("Not tracked");
    }

    // ---- transaction ----
    if (mod === "transaction") {
      const hash = p.get("txhash");
      if (!isHash(hash)) return fail("invalid txhash");
      const tx = await getTransaction(hash as Hex);
      if (action === "gettxreceiptstatus") return ok({ status: tx.status === "success" ? "1" : tx.status === "reverted" ? "0" : "" });
      if (action === "getstatus") return ok({ isError: tx.status === "reverted" ? "1" : "0", errDescription: tx.status === "reverted" ? "Reverted" : "" });
    }

    // ---- block ----
    if (mod === "block") {
      if (action === "getblockcountdown") return fail("Finality on Citrate is depth-based, not a countdown — use citrate_getDagStats");
      if (action === "getblocknobytime") return fail("Block-by-timestamp needs the indexer (pending)");
      if (action === "getblockreward") return fail("No block-reward model exposed by this network");
    }

    // ---- logs ----
    if (mod === "logs" && action === "getLogs") {
      const address = p.get("address");
      const fromBlock = p.get("fromBlock");
      const toBlock = p.get("toBlock");
      // EX-B-004: a contract address and an explicit numeric range are required;
      // ops.getLogs caps the span and chunks the RPC calls.
      const from = parseBlock(fromBlock);
      const to = parseBlock(toBlock);
      if (!isAddr(address) || from === null || to === null) {
        return fail("getLogs requires a contract address and explicit numeric fromBlock/toBlock");
      }
      const result = await getLogs({ address: address as Address, fromBlock: from, toBlock: to });
      if (!result.logs.length) return noData("No logs found");
      // Etherscan shape (array result); truncation is signalled in `message`.
      return ok(result.logs, result.truncated ? "OK (truncated at 1000 logs; narrow the range)" : "OK");
    }

    // ---- stats ----
    if (mod === "stats") {
      if (action === "tokensupply") {
        const c = p.get("contractaddress");
        if (!isAddr(c)) return fail("invalid contractaddress");
        const supply = await readContract({ address: c as Address, abi: erc20Abi as never, functionName: "totalSupply" });
        return ok(String(supply));
      }
      if (action === "ethsupply" || action === "saltsupply") return fail("Total SALT supply is not exposed via a single RPC call");
    }

    // ---- gastracker ----
    if (mod === "gastracker" && action === "gasoracle") {
      const s = await getChainStatus();
      const gwei = (Number(s.gasPriceWei) / 1e9).toString();
      return ok({ LastBlock: s.blockNumber, SafeGasPrice: gwei, ProposeGasPrice: gwei, FastGasPrice: gwei, suggestBaseFee: gwei });
    }

    return fail(`Unsupported or not-yet-implemented module/action: ${mod}/${action}`);
  } catch (err) {
    if (err instanceof LogsUnavailableError) {
      // The read failed: say so, never "No logs found".
      return Response.json({ status: "0", message: err.message, result: null }, { status: 503, headers: { "retry-after": LOGS_RETRY_AFTER_S } });
    }
    return fail(publicMessage(err, "api.v1"));
  }
}

function isAddr(a: string | null): a is string {
  return !!a && /^0x[0-9a-fA-F]{40}$/.test(a);
}
/** A decimal or 0x-hex block number; block tags ("latest", "earliest") are refused. */
function parseBlock(b: string | null): bigint | null {
  if (!b || !/^(0x[0-9a-fA-F]{1,16}|[0-9]{1,20})$/.test(b)) return null;
  return BigInt(b);
}
function isHash(h: string | null): h is string {
  return !!h && /^0x[0-9a-fA-F]{64}$/.test(h);
}

/**
 * Map Etherscan proxy query params to JSON-RPC positional params. Returns null
 * when an explicit `params` is not valid JSON (refused, never silently replaced).
 */
function buildProxyParams(method: string, p: URLSearchParams): unknown | null {
  const raw = p.get("params");
  if (raw) {
    try { return JSON.parse(raw); } catch { return null; }
  }
  const tag = p.get("tag") || "latest";
  switch (method) {
    case "eth_blockNumber":
    case "eth_gasPrice":
    case "eth_chainId":
      return [];
    case "eth_getBlockByNumber":
      return [p.get("tag") || "latest", p.get("boolean") === "true"];
    case "eth_getBlockByHash":
      return [p.get("blockhash"), p.get("boolean") === "true"];
    case "eth_getTransactionByHash":
    case "eth_getTransactionReceipt":
      return [p.get("txhash")];
    case "eth_getBalance":
    case "eth_getCode":
    case "eth_getTransactionCount":
      return [p.get("address"), tag];
    case "eth_getStorageAt":
      return [p.get("address"), p.get("position") || "0x0", tag];
    case "eth_call":
      return [{ to: p.get("to"), data: p.get("data") }, tag];
    case "eth_estimateGas":
      return [{ to: p.get("to"), data: p.get("data"), value: p.get("value") || undefined }];
    default:
      return [];
  }
}
