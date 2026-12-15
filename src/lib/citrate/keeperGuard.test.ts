/**
 * Hardening: the CitratePulse keeper (scripts/beacon/run.ts) refuses by name on a
 * network where it is not on this network, before it reads a key or dials the RPC.
 */
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import canonicalAddresses from "@/generated/addresses.json";
import { BEACON_NOT_ON_NETWORK, beaconKeeperRefusal, beaconKeeperRefusalFor } from "./keeperGuard";

const RUN_TS = fileURLToPath(new URL("../../../scripts/beacon/run.ts", import.meta.url));

describe("beaconKeeperRefusalFor", () => {
  it("refuses on a tok1b book, and the reason says not on this network", () => {
    for (const kind of ["tok1b", "TOK1B", " tok1b "]) {
      expect(beaconKeeperRefusalFor(kind)).toBe(BEACON_NOT_ON_NETWORK);
    }
    expect(BEACON_NOT_ON_NETWORK).toContain("not on this network");
  });

  it("applies no refusal for a book of an earlier network", () => {
    expect(beaconKeeperRefusalFor(null)).toBeNull();
    expect(beaconKeeperRefusalFor(undefined)).toBeNull();
    expect(beaconKeeperRefusalFor("r1007")).toBeNull();
  });

  it("the reason promises nothing later", () => {
    for (const word of ["yet", "soon", "coming"]) {
      expect(BEACON_NOT_ON_NETWORK.toLowerCase().split(/[^a-z]+/)).not.toContain(word);
    }
  });
});

describe("beaconKeeperRefusal (the vendored book)", () => {
  it("follows the vendored book's kind", () => {
    const kind = (canonicalAddresses as { bookKind?: string }).bookKind ?? null;
    expect(beaconKeeperRefusal()).toBe(beaconKeeperRefusalFor(kind));
  });

  it("refuses on the vendored book of this network", () => {
    expect(beaconKeeperRefusal()).toBe(BEACON_NOT_ON_NETWORK);
  });
});

describe("scripts/beacon/run.ts", () => {
  const src = readFileSync(RUN_TS, "utf8");

  it("checks the guard before it reads the keeper key, builds an account or dials the RPC", () => {
    const guard = src.indexOf("beaconKeeperRefusal()");
    expect(guard).toBeGreaterThan(-1);
    const main = src.indexOf("async function main()");
    expect(main).toBeGreaterThan(-1);
    const body = src.slice(main);
    const g = body.indexOf("beaconKeeperRefusal()");
    expect(g).toBeGreaterThan(-1);
    for (const later of ["privateKeyToAccount(KEY)", "createWalletClient(", "KEEPER_PRIVATE_KEY is required"]) {
      const at = body.indexOf(later);
      expect(at, later).toBeGreaterThan(-1);
      expect(g, later).toBeLessThan(at);
    }
  });

  it("reads the keeper key from the environment only inside main(), after the guard", () => {
    const main = src.indexOf("async function main()");
    const env = src.indexOf("process.env.KEEPER_PRIVATE_KEY");
    expect(env).toBeGreaterThan(main);
    expect(src.lastIndexOf("process.env.KEEPER_PRIVATE_KEY")).toBe(env);
    expect(env).toBeGreaterThan(src.indexOf("beaconKeeperRefusal()", main));
  });

  it("exits non-zero with the reason and sends nothing on refusal", () => {
    const g = src.indexOf("beaconKeeperRefusal()");
    const window = src.slice(g, g + 400);
    expect(window).toContain("process.exit(1)");
    expect(window).toContain("console.error");
  });

  it("does not describe the keeper key as funded", () => {
    expect(src).not.toContain("the funded keeper EOA");
    expect(src.toLowerCase()).not.toContain("funding dip");
  });
});
