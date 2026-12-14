/**
 * Citrate contract knowledge pack (RA-5).
 *
 * `knownLabel` (addresses.ts) tells the agent a contract's NAME; this layer tells it
 * what each one DOES — so the agent can explain Citrate's architecture, not just label
 * an address. Curated metadata is keyed by contract NAME and joined to the canonical
 * address map at read time (so a chain re-roll updates addresses with no edit here).
 *
 * This is documented knowledge about Citrate's OWN system contracts (not fabricated
 * chain data, Rule 11). Live deployment state is still confirmed via getAddress/eth_getCode.
 */
import type { Address } from "viem";
import { CONTRACT_ADDRESSES, AA_STACK, knownLabel } from "./addresses";
import chainConstants from "@/generated/chainConstants.json";

export type ContractCategory =
  | "AI / Inference"
  | "Compute / GPU-share"
  | "Learning / Education"
  | "Governance / Treasury"
  | "Staking / Economic security"
  | "Tokenization / Data"
  | "Payments"
  | "Account abstraction (ERC-4337)"
  | "Precompile"
  | "System";

interface CatalogEntry {
  category: ContractCategory;
  purpose: string;
}

/**
 * Curated purpose by contract NAME. Names match the vendored address book, which describes one
 * network: a contract an earlier network had and this one does not is not listed here (the test
 * suite refuses an entry the book does not carry), so it is never described as live.
 */
const CATALOG: Record<string, CatalogEntry> = {
  // AI / Inference
  ModelRegistry: { category: "AI / Inference", purpose: "Registry of AI models available for on-chain inference (model hash → metadata, owner, pricing, providers)." },
  InferenceRouter: { category: "AI / Inference", purpose: "Routes inference requests to registered GPU providers and settles payment; providers stake SALT and register an OpenAI-compatible endpoint." },
  ProviderRegistry: { category: "AI / Inference", purpose: "Governed list state for the cloud model providers the desktop app already knows." },
  UsageReceipts: { category: "AI / Inference", purpose: "Opt-in daily commitment to a member's local usage log." },
  // Compute / GPU-share
  FederatedRoundLedger: { category: "Compute / GPU-share", purpose: "On-chain record of a cluster-scoped federated-learning round: commits participant, input, output and merged-adapter roots, accepted after a challenge window unless proven wrong on chain." },
  FLRoundVerifier: { category: "Compute / GPU-share", purpose: "Verifier for a federated-learning offer in the WorkMarket: the offer is verified when its FederatedRoundLedger round is accepted." },
  WorkMarket: { category: "Compute / GPU-share", purpose: "One SALT escrow for federated-learning rounds and agent tasks: a poster opens an offer with a budget, and a verifier contract decides when it is done." },
  TaskVerifier: { category: "Compute / GPU-share", purpose: "Verifier for a task offer in the WorkMarket: verified when the requester accepts the result, or when the review window ends." },
  WorkAttestations: { category: "Compute / GPU-share", purpose: "A member's signed claim that a unit of agent work happened." },
  // Membership (the vote in SbtGovernor) and its proof
  MemberSBTv2: { category: "Governance / Treasury", purpose: "The membership token: one soulbound token per person, minted with a zero-knowledge membership proof." },
  CitrateMembershipVerifierV2: { category: "Governance / Treasury", purpose: "Verifies the hash-based STARK membership proof for MemberSBTv2 through the StarkVerify precompile." },
  AttestorRegistry: { category: "Governance / Treasury", purpose: "The attestors allowed to commit membership roots, with a mint cap per epoch." },
  AgentSBT: { category: "Tokenization / Data", purpose: "Soulbound token for an agent; each agent belongs to an OrganizationSBT." },
  OrganizationSBT: { category: "Tokenization / Data", purpose: "Soulbound token for an organization that agents belong to." },
  OrgBudgets: { category: "Tokenization / Data", purpose: "Per-organization spending ceilings, kept as an accounting limit (it never moves funds)." },
  // Governance / Treasury
  GovernanceTimelock: { category: "Governance / Treasury", purpose: "GOVERNANCE: an OpenZeppelin TimelockController that queues and executes protocol governance operations after its minimum delay." },
  SbtGovernor: { category: "Governance / Treasury", purpose: "The governor: one live membership token, one vote, with delegation by token id." },
  GovernedParameters: { category: "Governance / Treasury", purpose: "Protocol parameters that governance may change only within bounds, after a delay and in limited steps." },
  GuardianCancellerV2: { category: "Governance / Treasury", purpose: "Holds the canceller role on the GovernanceTimelock so the guardian can cancel a queued operation, except one that only removes or replaces the guardian." },
  EmergencyPause: { category: "Governance / Treasury", purpose: "The emergency role's bounded pause of named contracts." },
  PrivilegedSunset: { category: "Governance / Treasury", purpose: "The on-chain end date of the transitional emergency and guardian roles." },
  Treasury: { category: "Governance / Treasury", purpose: "The timelocked treasury contract." },
  TeamVesting: { category: "Governance / Treasury", purpose: "Vesting contract holding team SALT: nothing is released before the cliff, then it releases over time to the beneficiary." },
  FeeRouter: { category: "Governance / Treasury", purpose: "Splits protocol fees between the Treasury, the Burner and the staking fee share." },
  Burner: { category: "Governance / Treasury", purpose: "A permanent value sink: SALT sent here by the FeeRouter is out of circulation." },
  // Staking / Economic security
  ValidatorRegistryV2: { category: "Staking / Economic security", purpose: "The validator set: registration by membership token, exit and slashing." },
  NodeGrantPool: { category: "Staking / Economic security", purpose: "The node grant pool and the validator bond: a grant is a bond held inside the pool for a membership token, never a spendable balance." },
  StakingTiers: { category: "Staking / Economic security", purpose: "Staking for the marketplace fee share." },
  // Tokenization / Data
  DatasetRegistry: { category: "Tokenization / Data", purpose: "Versioned, labelled dataset manifests." },
  // Account abstraction
  EntryPoint: { category: "Account abstraction (ERC-4337)", purpose: "ERC-4337 v0.7 EntryPoint — the account-abstraction user-op entry point." },
  SenderCreator: { category: "Account abstraction (ERC-4337)", purpose: "The EntryPoint's helper that deploys an account from a user-op's initCode." },
  PQAccount: { category: "Account abstraction (ERC-4337)", purpose: "The post-quantum smart account implementation: an ERC-4337 v0.7 account guarded by ML-DSA-65 keys." },
  PQAccountFactory: { category: "Account abstraction (ERC-4337)", purpose: "CREATE2 factory that deploys PQAccount clones." },
  Paymaster: { category: "Account abstraction (ERC-4337)", purpose: "The verifying paymaster that sponsors approved ERC-4337 user-ops." },
  GuardianRecoveryModule: { category: "Account abstraction (ERC-4337)", purpose: "Social-recovery module for AA wallets." },
  GuardianRecoveryModuleV2: { category: "Account abstraction (ERC-4337)", purpose: "M-of-N guardian recovery with a 72 hour delay and owner cancel." },
};

/** Names with curated catalog metadata. Each must be a key of the vendored book's `contracts` or `aaStack`. */
export const CATALOG_NAMES: readonly string[] = Object.freeze(Object.keys(CATALOG));

/**
 * Citrate precompiles (fixed system addresses, not in the contracts map), GENERATED by
 * `pnpm sync-addresses` from the book's `precompiles` and citrate-chain's precompile tables
 * (`PURE_PRECOMPILE_ADDRESSES`, `AGENT_FORK_PRECOMPILE_ADDRESSES`). Keyed by lowercase address.
 */
export const PRECOMPILES: Record<string, { name: string; purpose: string }> = Object.fromEntries(
  chainConstants.precompiles.map((p) => [p.address.toLowerCase(), { name: p.name, purpose: p.purpose }]),
);

/**
 * One-paragraph orientation for the agent / an MCP resource. It names only what the vendored
 * book and the generated precompile catalog carry for this network.
 */
export const CITRATE_OVERVIEW =
  "Citrate (chain 40204) is an AI-native Layer-1 BlockDAG (GHOSTDAG). Native token SALT " +
  "(18 decimals; wei = grains). Its block-0 system contracts implement an AI inference marketplace " +
  "(ModelRegistry + InferenceRouter), a work market for federated-learning rounds and agent tasks " +
  "(WorkMarket + FederatedRoundLedger), membership (MemberSBTv2, minted with a STARK proof), " +
  "post-quantum ERC-4337 account abstraction (EntryPoint, PQAccountFactory, Paymaster; accounts sign " +
  "with ML-DSA-65), validator staking and the node grant pool (ValidatorRegistryV2, NodeGrantPool), and " +
  "governance and treasury (SbtGovernor, GovernanceTimelock, Treasury). Contracts of earlier networks " +
  "that are not in this network's address book (for example a GPU compute-share pool, a LoRA registry, " +
  "an education stack, a wrapped SALT token) are not on this network. Precompiles live at 0x…0100-0x…0106 " +
  "(inference runtime), 0x…0107-0x…0111 (verification, Q16 compute, learning), 0x…0112/0113/0121/0122 " +
  "(agent: LoRA, memory anchors, device ops), 0x…0120 (Ed25519), 0x…0123 (ML-DSA-65), 0x…0131 (STARK " +
  "verify) and 0x…0200-0x…0202 (x402); 0x…0108 and 0x…0130 are retired on this network and fail every call.";

export interface ContractDescription {
  address: string;
  name: string | null;
  category: ContractCategory | null;
  purpose: string | null;
  isPrecompile: boolean;
  known: boolean;
  note: string;
}

/** Describe a Citrate system contract / precompile by address (catalog knowledge). */
export function describeContract(address: string): ContractDescription {
  const a = address.toLowerCase();
  const pre = PRECOMPILES[a];
  if (pre) {
    return { address: a, name: pre.name, category: "Precompile", purpose: pre.purpose, isPrecompile: true, known: true, note: "Citrate precompile (documented system address)." };
  }
  const name = knownLabel(address);
  const entry = name ? CATALOG[name] : undefined;
  return {
    address: a,
    name: name ?? null,
    category: entry?.category ?? (name ? "System" : null),
    purpose: entry?.purpose ?? null,
    isPrecompile: false,
    known: !!name,
    note: name
      ? "From Citrate's documented contract catalog. Confirm live code with getAddress/getContractCode."
      : "Not a known Citrate system contract. Use getAddress to inspect it, or callView to read its functions.",
  };
}

export interface CatalogListing {
  name: string;
  address: Address;
  category: ContractCategory;
  purpose: string;
}

/** List Citrate's documented system contracts, optionally by category. */
export function listContracts(category?: ContractCategory): CatalogListing[] {
  const all: Record<string, Address> = { ...CONTRACT_ADDRESSES, ...AA_STACK };
  const out: CatalogListing[] = [];
  for (const [name, addr] of Object.entries(all)) {
    const entry = CATALOG[name];
    if (!entry) continue;
    if (category && entry.category !== category) continue;
    out.push({ name, address: addr, category: entry.category, purpose: entry.purpose });
  }
  return out.sort((x, y) => x.category.localeCompare(y.category) || x.name.localeCompare(y.name));
}

export const CONTRACT_CATEGORIES: ContractCategory[] = [
  "AI / Inference",
  "Compute / GPU-share",
  "Learning / Education",
  "Governance / Treasury",
  "Staking / Economic security",
  "Tokenization / Data",
  "Payments",
  "Account abstraction (ERC-4337)",
  "Precompile",
];
