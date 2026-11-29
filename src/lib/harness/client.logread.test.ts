/**
 * The log reader's client (logReadClient): the pager does its own retries and
 * keeps one budget per read, so the transport must not retry underneath it, and
 * the read's AbortSignal must reach the HTTP request. The default harness
 * client keeps its transport retries for every other read. The node is a
 * loopback JSON-RPC server that always refuses eth_getLogs as over-limit.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { buildHarnessClient, logReadClient } from "./client";

const ADDR = "0x1111111111111111111111111111111111111111";
let server: http.Server;
let url = "";
let requests = 0;
let delayMs = 0;
// A second node that answers eth_getLogs with [] at once: the configured fallback.
let healthy: http.Server;
let healthyUrl = "";
let healthyRequests = 0;

beforeAll(async () => {
  server = http.createServer((req, res) => {
    requests++;
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const r = JSON.parse(body) as { id: number };
      const send = () => {
        if (res.destroyed) return;
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ jsonrpc: "2.0", id: r.id, error: { code: -32005, message: "range too large", data: { maxBlockRange: 9 } } }));
      };
      if (delayMs) setTimeout(send, delayMs);
      else send();
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  healthy = http.createServer((req, res) => {
    healthyRequests++;
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const r = JSON.parse(body) as { id: number };
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ jsonrpc: "2.0", id: r.id, result: [] }));
    });
  });
  await new Promise<void>((r) => healthy.listen(0, "127.0.0.1", () => r()));
  healthyUrl = `http://127.0.0.1:${(healthy.address() as AddressInfo).port}`;
});
afterAll(() => {
  server.close();
  healthy.close();
});
beforeEach(() => {
  requests = 0;
  delayMs = 0;
  healthyRequests = 0;
});

const read = (c: ReturnType<typeof buildHarnessClient>) => c.getLogs({ address: ADDR, fromBlock: 0n, toBlock: 99n }).catch((e: unknown) => e);

describe("logReadClient", () => {
  it("sends exactly one HTTP request per call: no transport retries under the pager", async () => {
    await read(logReadClient(undefined, { primary: url }));
    expect(requests).toBe(1);
  });

  it("the default harness client still retries transport errors for other reads", async () => {
    await read(buildHarnessClient({ primary: url }));
    expect(requests).toBeGreaterThan(1);
  });

  it("an aborted read signal cancels the request in flight", async () => {
    delayMs = 2_000;
    const ctl = new AbortController();
    const started = Date.now();
    const p = read(logReadClient(ctl.signal, { primary: url }));
    setTimeout(() => ctl.abort(), 50);
    const err = await p;
    expect(err).toBeInstanceOf(Error);
    expect(Date.now() - started).toBeLessThan(1_000);
  });

  it("a read signal does not switch off the per-call timeout", async () => {
    delayMs = 1_500;
    const ctl = new AbortController();
    const started = Date.now();
    const err = await read(logReadClient(ctl.signal, { primary: url, timeout: 200 }));
    expect(err).toBeInstanceOf(Error);
    expect(Date.now() - started).toBeLessThan(1_000);
  });

  it("a hung primary still fails over to the configured fallback within the per-call timeout", async () => {
    delayMs = 1_500;
    const ctl = new AbortController();
    const started = Date.now();
    const out = await logReadClient(ctl.signal, { primary: url, fallback: healthyUrl, timeout: 200 }).getLogs({
      address: ADDR,
      fromBlock: 0n,
      toBlock: 99n,
    });
    expect(out).toEqual([]);
    expect(healthyRequests).toBe(1);
    expect(Date.now() - started).toBeLessThan(1_000);
  });
});
