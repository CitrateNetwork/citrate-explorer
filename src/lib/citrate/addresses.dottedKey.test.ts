import { describe, expect, it, vi } from "vitest";

// A book key may contain a dot (the archived r1007 book carried "Quorum.AnchorRegistry").
// The live book has no such key, so this file loads the address module over a small book
// that does, and pins that a dotted key is one name and never a nested path. The two
// addresses are the archived r1007 values (retired network, used here as fixture data only).
const DOTTED = "0x902d63e13fadd0669ad8ebfc03fbfe78f8fc4a21";
const PLAIN = "0xab87534ef027b52bb6233e889f758767127bf47a";

vi.mock("@/generated/addresses.json", () => ({
  default: {
    chainId: 40204,
    contracts: {
      "Quorum.AnchorRegistry": "0x902d63e13fadd0669ad8ebfc03fbfe78f8fc4a21",
      AnchorRegistry: "0xab87534ef027b52bb6233e889f758767127bf47a",
    },
  },
}));

describe("citrate/addresses: a dotted book key", () => {
  it("is read as one name, not a nested path", async () => {
    const { CONTRACT_ADDRESSES, contractOnNetwork, knownLabel } = await import("./addresses");
    expect(CONTRACT_ADDRESSES["Quorum.AnchorRegistry"]).toBe(DOTTED);
    expect(contractOnNetwork("Quorum.AnchorRegistry")).toBe(DOTTED);
    expect(contractOnNetwork("AnchorRegistry")).toBe(PLAIN);
    expect(knownLabel(DOTTED)).toBe("Quorum.AnchorRegistry");
    expect(knownLabel(PLAIN)).toBe("AnchorRegistry");
  });

  it("does not resolve the part before or after the dot on its own", async () => {
    const { contractOnNetwork } = await import("./addresses");
    expect(contractOnNetwork("Quorum")).toBeNull();
    expect(contractOnNetwork("Quorum.")).toBeNull();
    expect(contractOnNetwork(".AnchorRegistry")).toBeNull();
  });

  it("the catalog describes the dotted address by its full name", async () => {
    const { describeContract } = await import("./contractCatalog");
    const d = describeContract(DOTTED);
    expect(d.known).toBe(true);
    expect(d.name).toBe("Quorum.AnchorRegistry");
    expect(describeContract(PLAIN).name).toBe("AnchorRegistry");
  });
});
