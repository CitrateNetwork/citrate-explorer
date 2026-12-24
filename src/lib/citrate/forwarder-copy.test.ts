import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

// The gasless forwarder's absence is stated as a fact about this network, with no "yet".
const FILES = ["src/lib/contract/kit.ts", "src/lib/citrate/use-sponsored-write.ts"];
const read = (p: string) => readFileSync(join(process.cwd(), p), "utf8");

describe("gasless forwarder copy", () => {
  for (const f of FILES) {
    it(`${f}: says the forwarder is not on this network, with no "yet"`, () => {
      const src = read(f);
      expect(src.indexOf("not deployed on this network yet")).toBe(-1);
      expect(src.indexOf("The gasless forwarder is not on this network.")).toBeGreaterThan(-1);
    });
  }
});
