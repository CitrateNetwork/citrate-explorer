import { describe, expect, it } from "vitest";
import pg from "pg";
import { backoffMs, knownSecrets, MAX_ERROR_MESSAGE, redactSecrets, safeErrorFields } from "./safeError";

const SENTINEL = "Sentinel-Pw-7f3a9c";
const URL_WITH_PW = `postgres://citratescan_verify:${SENTINEL}@db.example:25060/citratescan`;

describe("redactSecrets", () => {
  it("strips URL userinfo, password= values and known secrets", () => {
    const out = redactSecrets(
      `connect ${URL_WITH_PW} failed; password=${SENTINEL} pwd: 'x${SENTINEL}' raw ${SENTINEL}`,
      [SENTINEL],
    );
    expect(out).not.toContain(SENTINEL);
    expect(out).not.toContain("citratescan_verify:");
    expect(out).toContain("postgres://***@db.example:25060/citratescan");
  });

  it("strips a URL-encoded password taken from DATABASE_URL", () => {
    const enc = encodeURIComponent("p@ss/w:rd%x");
    const secrets = knownSecrets({ DATABASE_URL: `postgres://u:${enc}@h/d` } as unknown as NodeJS.ProcessEnv);
    expect(redactSecrets("got p@ss/w:rd%x and " + enc, secrets)).not.toMatch(/p@ss|p%40ss/);
  });
});

describe("safeErrorFields", () => {
  it("never serializes a pg client attached to the error (pg-pool sets err.client)", () => {
    const client = new pg.Client({ connectionString: URL_WITH_PW });
    const err = Object.assign(new Error("terminating connection due to administrator command"), {
      code: "57P01",
      client,
    });
    const fields = safeErrorFields(err, [SENTINEL]);
    expect(fields).toEqual({ code: "57P01", message: "terminating connection due to administrator command" });
    expect(JSON.stringify(fields)).not.toContain(SENTINEL);
  });

  it("always scrubs the DATABASE_URL credential, even when extra secrets are passed", () => {
    const prev = process.env.DATABASE_URL;
    process.env.DATABASE_URL = URL_WITH_PW;
    try {
      expect(safeErrorFields(new Error(`echo ${SENTINEL}`), []).message).not.toContain(SENTINEL);
    } finally {
      if (prev === undefined) delete process.env.DATABASE_URL;
      else process.env.DATABASE_URL = prev;
    }
  });

  it("redacts and bounds the message, and rejects odd codes", () => {
    const err = { code: "x".repeat(200), message: `${"a".repeat(1000)} ${URL_WITH_PW}` };
    const f = safeErrorFields(err, [SENTINEL]);
    expect(f.code).toBe("unknown");
    expect(f.message.length).toBeLessThanOrEqual(MAX_ERROR_MESSAGE + 3);
    expect(safeErrorFields(`boom ${URL_WITH_PW}`, [SENTINEL]).message).not.toContain(SENTINEL);
    expect(safeErrorFields(undefined).message).toBe("non-error value");
  });

  it("survives a throwing getter", () => {
    const err = Object.defineProperty({}, "message", { get() { throw new Error(SENTINEL); } });
    expect(safeErrorFields(err, [SENTINEL])).toEqual({ code: "unknown", message: "non-error value" });
  });
});

describe("backoffMs", () => {
  it("doubles from the base and caps", () => {
    expect([0, 1, 2, 3, 4, 10, 1000].map((n) => backoffMs(n, 2000, 60_000))).toEqual([
      2000, 2000, 4000, 8000, 16000, 60_000, 60_000,
    ]);
  });

  it("never returns a hot-loop delay for a bad base", () => {
    for (const base of [0, -5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(backoffMs(3, base, 60_000)).toBeGreaterThanOrEqual(1_000);
    }
    expect(backoffMs(Number.NaN, 2000, Number.NaN)).toBe(2000);
  });
});
