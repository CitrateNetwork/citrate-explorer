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

/** Curated purpose by contract NAME. Names match the canonical address map. */
const CATALOG: Record<string, CatalogEntry> = {
  // AI / Inference
  ModelRegistry: { category: "AI / Inference", purpose: "Registry of AI models available for on-chain inference (model hash → metadata, owner, pricing, providers)." },
  InferenceRouter: { category: "AI / Inference", purpose: "Routes inference requests to registered GPU providers and settles payment; providers stake SALT and register an OpenAI-compatible endpoint." },
  ModelMarketplace: { category: "AI / Inference", purpose: "Marketplace for listing and discovering AI models and their access terms." },
  ModelAccessControl: { category: "AI / Inference", purpose: "Gates who may invoke a model (licensing / access policies)." },
  AIModelRegistryPortable: { category: "AI / Inference", purpose: "Portable (cross-deployment) variant of the AI model registry." },
  AIInferenceRouterPortable: { category: "AI / Inference", purpose: "Portable (cross-deployment) variant of the inference router." },
  AILearningCycleCorePortable: { category: "AI / Inference", purpose: "Portable core for the AI learning/training cycle." },
  // Compute / GPU-share
  ComputePool: { category: "Compute / GPU-share", purpose: "Pool of GPU compute providers; coordinates job assignment and staking for the compute-share marketplace." },
  ComputeVerifier: { category: "Compute / GPU-share", purpose: "Verifies that compute/inference work was actually performed before payout." },
  ComputeMarketplace: { category: "Compute / GPU-share", purpose: "Matches compute buyers with GPU providers." },
  ComputePoolTraining: { category: "Compute / GPU-share", purpose: "Compute pool specialized for model training / LoRA fine-tuning jobs." },
  ComputePricingOracle: { category: "Compute / GPU-share", purpose: "On-chain pricing oracle for compute (per-token / per-GPU-hour rates)." },
  BulkComputeGateway: { category: "Compute / GPU-share", purpose: "Batched dispatch gateway for large compute jobs." },
  FederatedRoundLedger: { category: "Compute / GPU-share", purpose: "On-chain record of a cluster-scoped federated-learning round: commits participant, input, output and merged-adapter roots, accepted after a challenge window unless proven wrong on chain." },
  // Learning / Education
  LearningPool: { category: "Learning / Education", purpose: "Pooled incentives for the learning/education stack." },
  LearningCycleManager: { category: "Learning / Education", purpose: "Orchestrates learning cycles (rounds of training/evaluation)." },
  ClassroomRegistry: { category: "Learning / Education", purpose: "Registry of classrooms in the education stack." },
  ClassroomClusterV1: { category: "Learning / Education", purpose: "Compute cluster backing a classroom." },
  MentorMatcher: { category: "Learning / Education", purpose: "Matches mentors with learners." },
  EduForwarder: { category: "Learning / Education", purpose: "EIP-2771 trusted forwarder for gasless education-stack transactions." },
  // Governance / Treasury
  TreasuryGovernor: { category: "Governance / Treasury", purpose: "Governs the treasury — proposals and execution." },
  InstitutionalVault: { category: "Governance / Treasury", purpose: "Vault holding institutional funds." },
  StablecoinTreasury: { category: "Governance / Treasury", purpose: "Manages stablecoin reserves." },
  ContributionAccounting: { category: "Governance / Treasury", purpose: "On-chain accounting of contributions." },
  TestnetFarmingAccounting: { category: "Governance / Treasury", purpose: "Accounting of testnet farming rewards." },
  BudgetAllocation: { category: "Governance / Treasury", purpose: "Allocates budget across programs." },
  CashoutRequest: { category: "Governance / Treasury", purpose: "Handles cashout / withdrawal requests." },
  GovernanceTimelock: { category: "Governance / Treasury", purpose: "GOVERNANCE: an OpenZeppelin TimelockController that queues and executes protocol governance operations after its minimum delay." },
  GovernanceMultisig: { category: "Governance / Treasury", purpose: "m-of-n MultisigProposer that is the GovernanceTimelock's proposer, executor and canceller; each schedule, execute or cancel runs once enough owners approve it." },
  GuardianTimelock: { category: "Governance / Treasury", purpose: "GUARDIAN: an OpenZeppelin TimelockController for the guardian council, which can veto queued GOVERNANCE operations through the GuardianCanceller." },
  GuardianMultisig: { category: "Governance / Treasury", purpose: "m-of-n MultisigProposer that is the GuardianTimelock's proposer, executor and canceller." },
  GuardianCanceller: { category: "Governance / Treasury", purpose: "Holds the canceller role on the GovernanceTimelock so the guardian can cancel a queued GOVERNANCE operation, except one that only removes or replaces the guardian." },
  TeamVesting_team_1: { category: "Governance / Treasury", purpose: "OpenZeppelin VestingWalletCliff holding team SALT: nothing vests before the cliff, then linearly; release() pays native SALT to the beneficiary." },
  PatronageLedger: { category: "Governance / Treasury", purpose: "Cooperative patronage rail: non-transferable patronage units (compute x data quality) and the patronage-dividend accumulator. Carries no votes." },
  // Staking / Economic security
  NematocystSlashing: { category: "Staking / Economic security", purpose: "Slashing module for misbehaving providers/validators." },
  // Archive notice: this entry describes a superseded tokenomics experiment; it is not the
  // planned tokenomics, and final versions will be published before mainnet.
  MarketMakerAllocation: { category: "Staking / Economic security", purpose: "Allocates market-making incentives." },
  HeartbeatMonitor: { category: "Staking / Economic security", purpose: "Tracks provider liveness via heartbeats." },
  DisputeResolution: { category: "Staking / Economic security", purpose: "Resolves disputes over compute/inference results." },
  // Tokenization / Data
  WrappedSALT: { category: "Tokenization / Data", purpose: "ERC-20 wrapper of native SALT (wSALT) for contracts that need an ERC-20 interface." },
  AgentDecisionRegistry: { category: "Tokenization / Data", purpose: "Records agent decisions on-chain for auditability." },
  SpecRegistry: { category: "Tokenization / Data", purpose: "Registry of specifications / standards." },
  IPFSIncentives: { category: "Tokenization / Data", purpose: "Incentivizes IPFS pinning / decentralized storage." },
  LoRAFactory: { category: "Tokenization / Data", purpose: "On-chain registry/factory for LoRA fine-tune adapters — register, discover, and serve LoRAs that specialize the base models." },
  "Quorum.AnchorRegistry": { category: "Tokenization / Data", purpose: "Append-only registry of audit-chain commitments for the Quorum stack: a record's hash is anchored here so an auditor can verify the off-chain log against it." },
  TEEAttestationRegistry: { category: "Tokenization / Data", purpose: "Registry of TEE (trusted-execution) attestations for verifiable compute." },
  // Payments
  X402Facilitator: { category: "Payments", purpose: "HTTP-402 micropayment facilitator for paid API/inference access." },
  X402Paywall: { category: "Payments", purpose: "HTTP-402 paywall gating access until payment." },
  // Account abstraction
  EntryPoint: { category: "Account abstraction (ERC-4337)", purpose: "ERC-4337 v0.7 EntryPoint — the account-abstraction user-op entry point." },
  CitrateWallet: { category: "Account abstraction (ERC-4337)", purpose: "Smart-contract wallet instance." },
  CitrateWalletFactory: { category: "Account abstraction (ERC-4337)", purpose: "Factory that deploys CitrateWallet accounts." },
  CitratePaymaster: { category: "Account abstraction (ERC-4337)", purpose: "Sponsors gas for AA user-ops (gasless UX)." },
  WebAuthnP256Validator: { category: "Account abstraction (ERC-4337)", purpose: "WebAuthn/passkey (P-256) signature validator for AA wallets." },
  CitrateECDSAValidator: { category: "Account abstraction (ERC-4337)", purpose: "ECDSA signature validator for AA wallets." },
  GuardianRecoveryModule: { category: "Account abstraction (ERC-4337)", purpose: "Social-recovery module for AA wallets." },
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

/** One-paragraph orientation for the agent / an MCP resource. */
export const CITRATE_OVERVIEW =
  "Citrate (chain 40204) is an AI-native Layer-1 BlockDAG (GHOSTDAG). Native token SALT " +
  "(18 decimals; wei = grains). Its system contracts implement an AI inference marketplace " +
  "(ModelRegistry + InferenceRouter), a GPU compute-share marketplace (ComputePool family), " +
  "an on-chain LoRA fine-tune registry (LoRAFactory), an education stack, ERC-4337 account " +
  "abstraction, HTTP-402 micropayments, and treasury/staking. Precompiles live at 0x…0100-0x…0106 " +
  "(inference runtime), 0x…0107-0x…0111 (verification, Q16 compute, learning), 0x…0112/0113/0121/0122 " +
  "(agent: LoRA, memory anchors, device ops), 0x…0120 (Ed25519), 0x…0130 (fold proof verify) and " +
  "0x…0200-0x…0202 (x402).";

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
