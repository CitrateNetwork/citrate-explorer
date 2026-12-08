/**
 * A database 'error' event (DB maintenance: "terminating connection due to
 * administrator command", 57P01) must not crash the process, and nothing it
 * logs may contain the connection string or the password.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import pg from "pg";

const SENTINEL = "Sentinel-Pw-41c2e8";
const URL_WITH_PW = `postgres://citratescan_verify:${SENTINEL}@db.invalid:25060/citratescan`;

function captureConsole() {
  const lines: string[] = [];
  const grab = (...a: unknown[]) => {
    lines.push(a.map((x) => (typeof x === "string" ? x : JSON.stringify(x) ?? String(x))).join(" "));
  };
  for (const m of ["log", "info", "warn", "error", "debug"] as const) vi.spyOn(console, m).mockImplementation(grab);
  return lines;
}

function maintenanceError(client: pg.Client): Error {
  // The shape pg-pool emits for an idle client: the client rides on the error.
  return Object.assign(new Error("terminating connection due to administrator command"), { code: "57P01", client });
}

async function hardenedPool(): Promise<pg.Pool> {
  vi.resetModules();
  vi.stubEnv("NODE_ENV", "test");
  vi.stubEnv("DATABASE_URL", URL_WITH_PW);
  vi.stubEnv("DATABASE_CA_CERT", "");
  const { getDb } = await import("./client");
  const db = getDb();
  expect(db).not.toBeNull();
  return (db as unknown as { $client: pg.Pool }).$client;
}

describe("database error events", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  it("a pool 'error' does not throw and logs no secret", async () => {
    const pool = await hardenedPool();
    const lines = captureConsole();
    const client = new pg.Client({ connectionString: URL_WITH_PW });
    expect(() => pool.emit("error", maintenanceError(client), client)).not.toThrow();
    const out = lines.join("\n");
    expect(out).toContain("57P01");
    expect(out).not.toContain(SENTINEL);
    expect(out).not.toContain("connectionParameters");
    await pool.end();
  });

  it("an 'error' on a checked-out client does not throw and logs no secret", async () => {
    const pool = await hardenedPool();
    const lines = captureConsole();
    const client = new pg.Client({ connectionString: URL_WITH_PW });
    pool.emit("connect", client);
    expect(client.listenerCount("error")).toBeGreaterThan(0);
    expect(() => client.emit("error", maintenanceError(client))).not.toThrow();
    const out = lines.join("\n");
    expect(out).toContain("client_error");
    expect(out).not.toContain(SENTINEL);
    await pool.end();
  });

  it("an unhardened pool would throw (the guard the hardening replaces)", () => {
    const raw = new pg.Pool({ connectionString: URL_WITH_PW });
    const client = new pg.Client({ connectionString: URL_WITH_PW });
    expect(() => raw.emit("error", maintenanceError(client), client)).toThrow(/administrator command/);
  });
});
