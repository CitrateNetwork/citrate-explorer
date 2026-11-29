/**
 * Paged `eth_getLogs` reads that follow the node's error contract
 * (citrate-chain `core/api/README.md`, "Log scanner protocol";
 * `core/api/src/canonical_logs.rs`):
 *
 *   -32002, `data.retryable`   the node cannot answer this window yet (a cold
 *                              log index deep below the tip). Retry the SAME
 *                              window with bounded exponential back-off.
 *   -32005, `data.maxBlockRange` the range is over the node's limit (the node
 *                              no longer clamps it silently). Page it smaller.
 *   anything else              stop. Do not advance, do not answer "no logs".
 *
 * -32005 without `maxBlockRange` is the node's per-method budget (rate limit),
 * not a range error, so it is neither split nor retried here.
 *
 * Errors are classified by the JSON-RPC error CODE and its structured `data`,
 * never by message text (a message is for humans and changes freely). A -32002
 * is retried only when the node marks it `data.retryable: true`.
 *
 * Every logical read has one budget ({@link LogReadBudget}) shared by all of
 * its windows, splits and retries: a cap on upstream calls and a deadline. A
 * node advertising a tiny `maxBlockRange` therefore cannot turn one public read
 * into thousands of RPC calls, and retries cannot outlive the route.
 *
 * `citrate_getLogs` (`{logs, through}`, `afterBlockHash`, -32001 on a replaced
 * cursor) is not used yet: it ships with citrate-chain#337. Moving the paged
 * callers onto it is a follow-up; until then -32001 is treated as any other
 * non-retryable error.
 *
 * Data source (Rule 11): live Citrate RPC; this module only shapes the calls.
 */
import { PublicError } from "@/lib/api/errors";

/** EIP-1474 "resource unavailable": the node's retryable log-index / receipt error. */
export const RPC_RESOURCE_UNAVAILABLE = -32002;
/** EIP-1474 "limit exceeded": over-limit range (with `maxBlockRange`) or method budget. */
export const RPC_LIMIT_EXCEEDED = -32005;

export interface RpcErrorInfo {
  code: number;
  data: unknown;
}

/**
 * The JSON-RPC `{code, data}` behind `err`. viem wraps the node's error (for
 * example `ResourceUnavailableRpcError` → `RpcRequestError`, or
 * `UnknownRpcError` (code -1) → the raw error), so the deepest numeric code on
 * the `cause` chain is the node's own.
 */
export function rpcErrorInfo(err: unknown): RpcErrorInfo | null {
  let found: RpcErrorInfo | null = null;
  let cur: unknown = err;
  for (let depth = 0; depth < 10 && cur !== null && typeof cur === "object"; depth++) {
    const o = cur as { code?: unknown; data?: unknown; cause?: unknown };
    if (typeof o.code === "number" && Number.isInteger(o.code) && o.code !== -1) {
      found = { code: o.code, data: o.data };
    }
    cur = o.cause;
  }
  return found;
}

export type LogsErrorClass = "retryable" | "range-too-large" | "fatal";

function dataField(data: unknown, key: string): unknown {
  return data !== null && typeof data === "object" ? (data as Record<string, unknown>)[key] : undefined;
}

/** How a failed eth_getLogs call is handled. By code and structured data only. */
export function classifyLogsError(err: unknown): LogsErrorClass {
  const info = rpcErrorInfo(err);
  if (!info) return "fatal";
  if (info.code === RPC_RESOURCE_UNAVAILABLE) {
    // Retried only on the node's explicit marker: a bare or malformed -32002 (for
    // example from an upstream proxy) establishes neither "indexing" nor "retry".
    return dataField(info.data, "retryable") === true ? "retryable" : "fatal";
  }
  if (info.code === RPC_LIMIT_EXCEEDED) {
    const max = dataField(info.data, "maxBlockRange");
    return typeof max === "number" && Number.isInteger(max) && max >= 0 ? "range-too-large" : "fatal";
  }
  return "fatal";
}

export interface RetryPolicy {
  /** Total attempts per window, including the first. */
  maxAttempts: number;
  /** Back-off before the 2nd attempt; doubles each attempt. */
  baseDelayMs: number;
  /** Upper bound on any single back-off. */
  maxDelayMs: number;
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
}

/**
 * One logical read's upstream budget, shared by every window, split and retry.
 * `maxCalls` counts every eth_getLogs call made (served, refused as over-limit,
 * or retried). `timeoutMs` is the wall-clock deadline for the whole read; each
 * call is bounded by the time left, and a back-off that would cross it is not
 * slept.
 */
export interface LogReadBudget {
  maxCalls: number;
  timeoutMs: number;
}

/**
 * 50 calls is the old worst case of a 10,000-block read (10 windows of 1,000)
 * with every window retried 5 times. 20 s leaves the 30 s `/api` route
 * (`src/app/api/route.ts` maxDuration) time to answer with a 503.
 */
export const DEFAULT_LOG_BUDGET: Readonly<LogReadBudget> = Object.freeze({ maxCalls: 50, timeoutMs: 20_000 });

/** Real-time seams the default policy uses (so tests neither wait nor depend on the clock). */
export const logRetryRuntime = {
  sleep: (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms)),
  now: (): number => Date.now(),
  get budget(): LogReadBudget {
    return DEFAULT_LOG_BUDGET;
  },
};

/**
 * The spend of one logical read against its {@link LogReadBudget}. `signal` is
 * aborted when the read gives up on its deadline, so a client built with it
 * (logReadClient) cancels the request in flight instead of leaving it running.
 */
export class LogReadTracker {
  calls = 0;
  readonly maxCalls: number;
  readonly deadline: number;
  private readonly ctl = new AbortController();
  constructor(budget: LogReadBudget = logRetryRuntime.budget) {
    this.maxCalls = Math.max(1, Math.floor(budget.maxCalls));
    this.deadline = logRetryRuntime.now() + Math.max(0, budget.timeoutMs);
  }
  get signal(): AbortSignal {
    return this.ctl.signal;
  }
  remainingMs(): number {
    return this.deadline - logRetryRuntime.now();
  }
  /** Gives up on the deadline: aborts whatever this read still has in flight. */
  expire(): void {
    this.ctl.abort();
  }
}

/**
 * Worst case per window: 150 + 300 + 600 + 1,200 ms of back-off over 5 attempts
 * (~2.3 s plus the calls), inside a serverless request budget.
 */
export const DEFAULT_LOG_RETRY: RetryPolicy = { maxAttempts: 5, baseDelayMs: 150, maxDelayMs: 2_000 };

/**
 * Back-off before attempt `attempt + 1`: exponential (`base * 2^(attempt-1)`),
 * capped at `maxDelayMs`, with "equal jitter" (uniform in [cap/2, cap]) so
 * concurrent readers spread out without ever retrying immediately.
 */
export function backoffDelayMs(attempt: number, policy: RetryPolicy, random: () => number = Math.random): number {
  const exp = policy.baseDelayMs * 2 ** Math.max(0, attempt - 1);
  const cap = Math.min(policy.maxDelayMs, exp);
  const r = Math.min(Math.max(random(), 0), 1);
  return cap / 2 + r * (cap / 2);
}

/**
 * Why a read gave up: the node kept answering retryable -32002 ("indexing"),
 * the read spent its upstream call budget ("budget"), or its deadline passed
 * ("deadline").
 */
export type LogsUnavailableReason = "indexing" | "budget" | "deadline";

const UNAVAILABLE_WHY: Record<LogsUnavailableReason, string> = {
  indexing: "the node is still indexing them",
  budget: "the node serves smaller ranges than this read can page within one request; narrow the range",
  deadline: "the node did not answer in time",
};

/**
 * The node could not serve a window within the read's budget. A PublicError: the
 * caller is told the read failed and to retry, never handed "no logs".
 */
export class LogsUnavailableError extends PublicError {
  readonly code = RPC_RESOURCE_UNAVAILABLE;
  constructor(
    readonly fromBlock: bigint | null,
    readonly toBlock: bigint | null,
    readonly attempts: number,
    readonly reason: LogsUnavailableReason = "indexing",
  ) {
    const range = fromBlock !== null && toBlock !== null ? ` for blocks ${fromBlock}-${toBlock}` : "";
    super(`event logs${range} are temporarily unavailable (${UNAVAILABLE_WHY[reason]}); retry shortly`);
    this.name = "LogsUnavailableError";
  }
}

const DEADLINE = Symbol("log read deadline");

/** `p`, or the DEADLINE marker if `ms` passes first. The timer never outlives the race. */
function within<T>(p: Promise<T>, ms: number): Promise<T | typeof DEADLINE> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<typeof DEADLINE>((resolve) => {
    timer = setTimeout(() => resolve(DEADLINE), Math.max(0, ms));
  });
  return Promise.race([p, expired]).finally(() => clearTimeout(timer));
}

/**
 * Run one eth_getLogs call, retrying only a retryable -32002, at most
 * `maxAttempts` times, within `tracker`'s call budget and deadline (a fresh
 * default budget when none is shared).
 */
export async function withLogsRetry<T>(
  call: () => Promise<T>,
  fromBlock: bigint | null,
  toBlock: bigint | null,
  policy: RetryPolicy = DEFAULT_LOG_RETRY,
  tracker: LogReadTracker = new LogReadTracker(),
): Promise<T> {
  const sleep = policy.sleep ?? logRetryRuntime.sleep;
  const random = policy.random ?? Math.random;
  const maxAttempts = Math.max(1, Math.floor(policy.maxAttempts));
  for (let attempt = 1; ; attempt++) {
    if (tracker.calls >= tracker.maxCalls) throw new LogsUnavailableError(fromBlock, toBlock, attempt - 1, "budget");
    const left = tracker.remainingMs();
    if (left <= 0) {
      tracker.expire();
      throw new LogsUnavailableError(fromBlock, toBlock, attempt - 1, "deadline");
    }
    tracker.calls++;
    let out: T | typeof DEADLINE;
    try {
      out = await within(call(), left);
    } catch (err) {
      if (classifyLogsError(err) !== "retryable") throw err;
      if (attempt >= maxAttempts) throw new LogsUnavailableError(fromBlock, toBlock, attempt);
      const delay = backoffDelayMs(attempt, policy, random);
      if (delay >= tracker.remainingMs()) {
        tracker.expire();
        throw new LogsUnavailableError(fromBlock, toBlock, attempt, "deadline");
      }
      await sleep(delay);
      continue;
    }
    if (out === DEADLINE) {
      tracker.expire();
      throw new LogsUnavailableError(fromBlock, toBlock, attempt, "deadline");
    }
    return out;
  }
}

export type FetchLogPage<T> = (fromBlock: bigint, toBlock: bigint) => Promise<readonly T[]>;

export interface LogPage<T> {
  fromBlock: bigint;
  toBlock: bigint;
  logs: readonly T[];
}

/**
 * Pages `[fromBlock, toBlock]` in contiguous windows of at most `chunk` blocks,
 * ascending (default) or newest first (`order: "desc"`). Yields a window only
 * once it is fully served, so a consumer that stops on an error never holds a
 * window it believes complete but isn't. A retryable -32002 retries the same
 * window ({@link withLogsRetry}); an over-limit -32005 shrinks the window (to
 * the node's `maxBlockRange` or half, whichever is smaller) and continues from
 * the same block. Any other error propagates. All windows, splits and retries
 * share one {@link LogReadBudget}; spending it rejects the read with a
 * LogsUnavailableError. Pass `tracker` to share the read's abort signal with
 * the client the pages are fetched through ({@link LogReadTracker.signal}).
 */
export async function* pageLogs<T>(
  fetchPage: FetchLogPage<T>,
  fromBlock: bigint,
  toBlock: bigint,
  opts: { chunk: bigint; retry?: RetryPolicy; budget?: LogReadBudget; tracker?: LogReadTracker; order?: "asc" | "desc" },
): AsyncGenerator<LogPage<T>> {
  const tracker = opts.tracker ?? new LogReadTracker(opts.budget ?? logRetryRuntime.budget);
  const desc = opts.order === "desc";
  let span = opts.chunk > 0n ? opts.chunk : 1n;
  let lo = fromBlock;
  let hi = toBlock;
  while (lo <= hi) {
    let from: bigint;
    let to: bigint;
    if (desc) {
      to = hi;
      from = hi - span + 1n > lo ? hi - span + 1n : lo;
    } else {
      from = lo;
      to = lo + span - 1n < hi ? lo + span - 1n : hi;
    }
    let logs: readonly T[];
    try {
      logs = await withLogsRetry(() => fetchPage(from, to), from, to, opts.retry, tracker);
    } catch (err) {
      const width = to - from + 1n;
      if (classifyLogsError(err) !== "range-too-large" || width <= 1n) throw err;
      // The node serves `toBlock - fromBlock <= maxBlockRange`, i.e. maxBlockRange+1 heights.
      const max = BigInt(dataField(rpcErrorInfo(err)?.data, "maxBlockRange") as number) + 1n;
      const half = width / 2n;
      span = max >= 1n && max < half ? max : half; // strictly smaller: always terminates
      continue;
    }
    yield { fromBlock: from, toBlock: to, logs };
    if (desc) hi = from - 1n;
    else lo = to + 1n;
  }
}

/**
 * Collects a newest-first scan, keeping only the contiguous newest blocks the
 * node fully served when the read's budget or deadline runs out after at least
 * one window. `scannedFrom` is the lowest block read (or `toBlock + 1` when
 * nothing was), so a caller can report an exact range and continue below it.
 * Any other failure, or one before the first window, propagates.
 */
export async function scanNewestFirst<T>(
  pages: AsyncGenerator<LogPage<T>>,
  toBlock: bigint,
  onPage: (page: LogPage<T>) => void,
): Promise<{ scannedFrom: bigint; complete: boolean }> {
  let scannedFrom = toBlock + 1n;
  try {
    for await (const page of pages) {
      onPage(page);
      scannedFrom = page.fromBlock;
    }
    return { scannedFrom, complete: true };
  } catch (err) {
    if (err instanceof LogsUnavailableError && err.reason !== "indexing" && scannedFrom <= toBlock) {
      return { scannedFrom, complete: false };
    }
    throw err;
  }
}
