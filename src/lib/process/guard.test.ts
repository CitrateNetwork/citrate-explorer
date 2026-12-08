import { spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import pg from "pg";
import { fatal, installProcessGuard } from "./guard";

const SENTINEL = "Sentinel-Pw-93d0b1";
const URL_WITH_PW = `postgres://citratescan_verify:${SENTINEL}@db.invalid:25060/citratescan`;
const ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const CHILD = fileURLToPath(new URL("./tests/crash-child.ts", import.meta.url));

function runChild(mode: "guard" | "raw") {
  const r = spawnSync(process.execPath, ["--import", "tsx", CHILD, mode], {
    cwd: ROOT,
    env: { ...process.env, DATABASE_URL: URL_WITH_PW, NODE_OPTIONS: "" },
    encoding: "utf8",
    timeout: 30_000,
  });
  return { status: r.status, out: `${r.stdout}\n${r.stderr}` };
}

describe("process guard", () => {
  it("reports an uncaught error as one redacted line and exits 1", () => {
    const proc = new EventEmitter();
    const lines: string[] = [];
    const exits: number[] = [];
    installProcessGuard("t", proc as unknown as NodeJS.Process, { write: (l) => lines.push(l), exit: (c) => exits.push(c) });
    const client = new pg.Client({ connectionString: URL_WITH_PW });
    const err = Object.assign(new Error(`lost ${URL_WITH_PW}`), { code: "57P01", client });
    proc.emit("uncaughtException", err);
    proc.emit("unhandledRejection", { client, message: `password=${SENTINEL}` });
    expect(exits).toEqual([1, 1]);
    expect(lines).toHaveLength(2);
    for (const l of lines) {
      expect(l).not.toContain(SENTINEL);
      expect(Object.keys(JSON.parse(l)).sort()).toEqual(["code", "event", "level", "message"]);
    }
  });

  it("exits even when the report cannot be written", () => {
    const exits: number[] = [];
    fatal("t", "fatal", new Error("x"), 1, { write: () => { throw new Error("EPIPE"); }, exit: (c) => exits.push(c) });
    expect(exits).toEqual([1]);
  });

  it("a crashing worker with the guard exits 1 and prints no secret", () => {
    const { status, out } = runChild("guard");
    expect(status).toBe(1);
    expect(out).toContain("crash-child.uncaught_exception");
    expect(out).toContain("57P01");
    expect(out).not.toContain(SENTINEL);
    expect(out).not.toContain("connectionParameters");
    expect(out).not.toContain("citratescan_verify");
  });

  it("control: without the guard, Node's default crash output dumps the pg client", () => {
    // Proves the fixture reproduces the crash the guard exists for; if this stops
    // dumping, the test above would pass vacuously.
    const { status, out } = runChild("raw");
    expect(status).not.toBe(0);
    expect(out).toContain("connectionParameters");
    expect(out).toContain("citratescan_verify");
  });
});
