import { describe, it, expect } from "vitest";
import { describeContract, listContracts, PRECOMPILES, CITRATE_OVERVIEW, CATALOG_NAMES } from "./contractCatalog";
import { CONTRACT_ADDRESSES, AA_STACK, BOOK_ACCOUNTS, BOOK_GENESIS_HASH, contractOnNetwork, knownLabel } from "./addresses";
import book from "@/generated/addresses.json";

describe("citrate/contractCatalog", () => {
  it("describes a known system contract with name + category + purpose", () => {
    const d = describeContract(CONTRACT_ADDRESSES.InferenceRouter);
    expect(d.known).toBe(true);
    expect(d.name).toBe("InferenceRouter");
    expect(d.category).toBe("AI / Inference");
    expect(d.purpose?.toLowerCase()).toMatch(/inference|route/);
  });

  it("a contract of an earlier network is absent: no address, no description", () => {
    // r1007 addresses of contracts this network's book does not carry.
    const r1007 = {
      LoRAFactory: "0x62e9aabec26288e60db2503f518eacf9cdcc8890",
      WrappedSALT: "0xaa918302b94a4b0e75e01e019cc6b819b4f7c906",
    };
    for (const [name, old] of Object.entries(r1007)) {
      expect(contractOnNetwork(name)).toBeNull();
      expect(CATALOG_NAMES).not.toContain(name);
      expect(describeContract(old)).toMatchObject({ known: false, name: null, purpose: null });
    }
    expect(listContracts().map((c) => c.name)).not.toContain("LoRAFactory");
  });

  it("gives the book's address for a name this network carries, and only an own key", () => {
    expect(contractOnNetwork("MemberSBTv2")).toBe(book.contracts.MemberSBTv2);
    expect(contractOnNetwork("NodeGrantPool")).toBe(book.contracts.NodeGrantPool);
    expect(contractOnNetwork("toString")).toBeNull();
    expect(contractOnNetwork("")).toBeNull();
  });

  it("describes a precompile", () => {
    const d = describeContract("0x0000000000000000000000000000000000000100");
    expect(d.isPrecompile).toBe(true);
    expect(d.name).toBe("ModelDeploy");
    expect(PRECOMPILES["0x0000000000000000000000000000000000000100"]).toBeTruthy();
  });

  it("returns known=false for a non-system address (honest)", () => {
    const d = describeContract("0x1111111111111111111111111111111111111111");
    expect(d.known).toBe(false);
    expect(d.name).toBeNull();
    expect(d.note).toMatch(/getAddress|callView/);
  });

  it("lists contracts by category", () => {
    const ai = listContracts("AI / Inference");
    expect(ai.map((c) => c.name)).toEqual(expect.arrayContaining(["ModelRegistry", "InferenceRouter"]));
    expect(ai.every((c) => c.category === "AI / Inference")).toBe(true);
    expect(listContracts().length).toBeGreaterThan(ai.length);
  });

  it("overview names the core capabilities of this network and says what is not on it", () => {
    expect(CITRATE_OVERVIEW).toMatch(/inference marketplace/i);
    expect(CITRATE_OVERVIEW).toMatch(/WorkMarket/);
    expect(CITRATE_OVERVIEW).toMatch(/MemberSBTv2/);
    expect(CITRATE_OVERVIEW).toMatch(/are not on this network/);
    // Every contract name the overview presents as live is in the book.
    for (const name of ["ModelRegistry", "InferenceRouter", "WorkMarket", "FederatedRoundLedger", "MemberSBTv2", "EntryPoint", "PQAccountFactory", "Paymaster", "ValidatorRegistryV2", "NodeGrantPool", "SbtGovernor", "GovernanceTimelock", "Treasury"]) {
      expect(CITRATE_OVERVIEW).toContain(name);
      expect(contractOnNetwork(name)).not.toBeNull();
    }
    expect(CITRATE_OVERVIEW).not.toMatch(/ComputePool|LoRAFactory|CitrateWalletFactory|CitratePaymaster/);
  });

  it("has no catalog entry for a name the vendored book does not carry (a re-roll removed it)", () => {
    const book = new Set([...Object.keys(CONTRACT_ADDRESSES), ...Object.keys(AA_STACK)]);
    expect(CATALOG_NAMES.filter((n) => !book.has(n))).toEqual([]);
  });

  it("describes this network's governance contracts", () => {
    for (const name of ["GovernanceTimelock", "SbtGovernor", "GovernedParameters", "GuardianCancellerV2", "EmergencyPause", "PrivilegedSunset", "Treasury"]) {
      const d = describeContract(CONTRACT_ADDRESSES[name]);
      expect(d.name).toBe(name);
      expect(d.category).toBe("Governance / Treasury");
      expect(d.purpose).toBeTruthy();
    }
  });

  it("describes the membership, grant and account contracts of this network", () => {
    expect(describeContract(CONTRACT_ADDRESSES.MemberSBTv2).purpose).toMatch(/membership token/i);
    const pool = describeContract(CONTRACT_ADDRESSES.NodeGrantPool);
    expect(pool.category).toBe("Staking / Economic security");
    expect(pool.purpose).toMatch(/never a spendable balance/);
    expect(listContracts("Account abstraction (ERC-4337)").map((c) => c.name)).toEqual(
      expect.arrayContaining(["EntryPoint", "PQAccount", "PQAccountFactory", "Paymaster"]),
    );
  });

  it("every contract in the book has a catalog entry (a new one cannot ship undescribed)", () => {
    expect(Object.keys(CONTRACT_ADDRESSES).filter((n) => !CATALOG_NAMES.includes(n))).toEqual([]);
  });

  it("reads a book key with a colon as one name, and labels a block-0 role account", () => {
    const addr = BOOK_ACCOUNTS["role:Orchestrator"];
    expect(addr).toMatch(/^0x[0-9a-f]{40}$/);
    expect(knownLabel(addr)).toBe("role:Orchestrator");
    expect(describeContract(addr)).toMatchObject({ known: true, name: "role:Orchestrator", category: "System", purpose: null });
  });

  it("the vendored book has no separate AA section on this network, and names its block 0", () => {
    expect(AA_STACK).toEqual({});
    expect(BOOK_GENESIS_HASH).toBe(book.genesisHash);
    expect(BOOK_GENESIS_HASH).toMatch(/^0x[0-9a-f]{64}$/);
    // The AA contracts are entries of `contracts`.
    expect(contractOnNetwork("EntryPoint")).toBe(book.contracts.EntryPoint);
  });

  it("matches book addresses case-insensitively (r1006 books are lowercase)", () => {
    const lower = CONTRACT_ADDRESSES.InferenceRouter.toLowerCase();
    const upper = "0x" + lower.slice(2).toUpperCase();
    expect(describeContract(upper).name).toBe("InferenceRouter");
  });
});
