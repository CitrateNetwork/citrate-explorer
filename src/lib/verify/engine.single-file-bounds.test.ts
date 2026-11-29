import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type { ChainReader } from "./chain";
import type { ChainDb } from "@/lib/indexer/types";
import type { JobRow } from "./store";

/**
 * Compile-input bounds for the paths the compile-bomb suite does not cover: the
 * single-file (flattened) path and a malformed bound override. The bound holds
 * at both ends of verification v2: the front door (fromApiJson) refuses the
 * submission, and the worker (processJob) re-checks a queued job before it
 * calls the compiler. In every refused case the compiler is never invoked.
 *
 * Hermetic: the worker gets an in-test database and chain reader, and the
 * application database client is replaced so nothing here can reach a
 * configured DATABASE_URL.
 */
vi.mock("@/lib/db/client", () => ({
  getDb: () => {
    throw new Error("the bounds suite must not reach the application database");
  },
  isDbEnabled: () => false,
}));

import { processJob } from "./job";
import { fromApiJson, type VerifyRequest } from "./request";

const compileSpy = vi.fn(async () => ({ contracts: {}, compiler: "vX" }));

const ADDR = ("0x" + "d".repeat(40)) as `0x${string}`;

const chain: ChainReader = {
  chainId: 40204,
  genesisHash: async () => "0x" + "0".repeat(64),
  getCode: async () => "0xabcd",
  getTransaction: async () => null,
  getReceipt: async () => null,
  getStorageAt: async () => "0x" + "0".repeat(64),
  call: async () => "0x",
};
// The refused paths never reach the database; findCreation is only hit after a compile.
const db = {
  select: () => ({ from: () => ({ where: () => ({ orderBy: () => ({ limit: async () => [] }), limit: async () => [] }) }) }),
} as unknown as ChainDb;

function jobFor(request: VerifyRequest): JobRow {
  return {
    id: "sf",
    kind: "verify",
    status: "running",
    origin: "api",
    chainId: 40204,
    genesisHash: null,
    address: ADDR,
    request: JSON.stringify(request),
    sourceHash: null,
    attempts: 1,
    workerId: "t",
    lockedAt: new Date(),
    createdAt: new Date(),
    startedAt: new Date(),
    finishedAt: null,
    resultCode: null,
    resultMessage: null,
    matchType: null,
    verifiedContractId: null,
  };
}

const work = (req: VerifyRequest) => processJob(jobFor(req), { db, chain, compile: compileSpy });

function manySources(n: number): Record<string, { content: string }> {
  const sources: Record<string, { content: string }> = {};
  for (let i = 0; i < n; i++) sources[`S${i}.sol`] = { content: "contract S {}" };
  return sources;
}

/** A queued standard-JSON job carrying `n` sources (as if queued before a bound changed). */
function queuedWithSources(n: number): VerifyRequest {
  return {
    address: ADDR,
    format: "solidity-standard-json-input",
    compilerVersion: "0.8.26",
    stdJsonInput: { language: "Solidity", sources: manySources(n) } as VerifyRequest["stdJsonInput"],
    contractIdentifier: null,
    constructorArgs: null,
    creationTxHash: null,
    libraries: {},
  };
}

const singleFile = (optimizationRuns: number) =>
  fromApiJson({ address: ADDR, format: "solidity-single-file", compilerVersion: "0.8.26", source: "contract A {}", optimizationRuns });

beforeEach(() => compileSpy.mockClear());
afterEach(() => {
  vi.unstubAllEnvs();
});

describe("single-file verification is bounded before solc", () => {
  it("refuses an out-of-range optimizer runs value at the front door and in the worker, without compiling", async () => {
    expect(() => singleFile(1_000_000_001)).toThrow(/optimizer runs/i);
    // A queued single-file job that carries one is refused by the worker too.
    const req = singleFile(200);
    const settings = (req.stdJsonInput.settings ?? {}) as { optimizer?: { enabled?: boolean; runs?: number } };
    req.stdJsonInput = { ...req.stdJsonInput, settings: { ...settings, optimizer: { enabled: true, runs: 1_000_000_001 } } };
    const out = await work(req);
    expect(out.status).toBe("fail");
    expect(out.message.toLowerCase()).toContain("optimizer runs");
    expect(compileSpy).not.toHaveBeenCalled();
  });

  it("still compiles an in-range runs value", async () => {
    await work(singleFile(200));
    expect(compileSpy).toHaveBeenCalledTimes(1);
  });
});

describe("a malformed bound override falls back to the default, never to unlimited", () => {
  it.each(["abc", "0", "-5", "1.5", " "])("CITRATE_VERIFY_MAX_SOURCES=%j keeps the 64-source cap", async (raw) => {
    vi.stubEnv("CITRATE_VERIFY_MAX_SOURCES", raw);
    expect(() =>
      fromApiJson({
        address: ADDR,
        format: "solidity-standard-json-input",
        compilerVersion: "0.8.26",
        source: JSON.stringify({ language: "Solidity", sources: manySources(65) }),
      }),
    ).toThrow(/too many source files/);
    const out = await work(queuedWithSources(65));
    expect(out.status).toBe("fail");
    expect(out.message.toLowerCase()).toContain("too many source files");
    expect(compileSpy).not.toHaveBeenCalled();
  });

  it("a valid override is honoured", async () => {
    vi.stubEnv("CITRATE_VERIFY_MAX_SOURCES", "100");
    await work(queuedWithSources(65));
    expect(compileSpy).toHaveBeenCalledTimes(1);
  });
});
