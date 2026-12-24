# Changelog

All notable changes to CitrateScan (`citrate-explorer`). Format loosely follows
[Keep a Changelog](https://keepachangelog.com/); the authoritative history is the
Agentile sprint record under `.agentile/sprints/`.

## [Unreleased]

### Changed · Block-zero labels (RM13)
- Clarify four TOK1B allocation labels on network 40204. Check each label against its
  named account in the address book. Balances, account order and precompiles are unchanged.

### Changed: address book synced to the live 40204 network (2026-12-11 genesis)
- `src/generated/addresses.json` is identical to citrate-chain `contracts/addresses/40204.json`
  (`bookKind` tok1b, block 0 `0xe369690404ecbcaeeeca7e9706ee0398e25c8d35e49c9752ff3fa94fdcdff82e`).
  The earlier book described a network that is retired.
- `pnpm sync-addresses` reads a `bookKind: "tok1b"` book: it has no `aaStack` section, and the
  genesis allocations come from citrate-chain `core/economics/assets/tok1b/tok1b-alloc.json`
  (every funded block-0 account, named by the book) instead of `GenesisConfig::testnet_beta`.
  The precompile catalog also reads `PQ_PRECOMPILE_ADDRESSES` (ML-DSA-65 verify 0x0123, STARK
  verify 0x0131) and marks the slots of `TOK1B_RETIRED_PRECOMPILE_ADDRESSES` (0x0108, 0x0130) as
  retired. A book with no `bookKind` is read as before.
- A contract an earlier network had and this one does not (the compute pool family, the LoRA
  registry, the education stack, WrappedSALT, the CitrateWallet account stack, and others) has
  no catalog entry, no label and no address here: `contractOnNetwork(name)` returns null and
  the agent is told to say "not on this network". The catalog describes the 36 contracts of
  this network's block 0; a test refuses a book contract with no description and a catalog
  entry the book does not carry.
- The block-0 role and reserve accounts the book names are labelled in forensic reads.
- CI `address-drift.yml` also checks out `tok1b-alloc.json`.
- Deploy note: the index of the retired network does not apply to this one. The indexer's
  genesis guard refuses to write until the reset in DEPLOY.md section 4a is run by the owner.

### Changed: AgentSBT pages for member-minted agents (2026-10-05 reroll)
- Members mint their own AgentSBT from their wallet (gated on the membership SBT) under the
  member organization. The agent page and `/api/agents/[tokenId]` now report `mintSender`, the
  mint transaction's sender, read from the chain: the holder for a member's own mint, the
  sending account otherwise. Parent org stays whatever `getAgent` stores.
- Copy: the agents pages explain member minting, and say "Holder" rather than "Owner".

### Added: HUP US-7.1 AC2, AgentSBT agent pages (2026-10-04)
- `#/agents` (registered agents, newest first) and `#/agent/<tokenId>` (DID, owner,
  parent organization, identity-key fingerprint, quarantine flag, mint transaction),
  read from the AgentSBT pinned in the address book. An empty registry renders
  "No agents registered yet." Linked from the address page (the registry itself and
  any holder) and the token page.
- `GET /api/agents` and `GET /api/agents/[tokenId]`; MCP + in-app tool `getAgent`
  (reviewed read-only, `readOnlyHint: true`).
- Transfer history comes from the index when provisioned, else a bounded
  `eth_getLogs` window (one contract, Transfer topic and token id).
- `scripts/anvil-agent-sbt.sh`: builds AgentSBT + OrganizationSBT from citrate-chain
  and runs the anvil test (real deploy, no mocks).
- Address book synced to the 2026-09-29 reroll (identical to citrate-chain main
  `contracts/addresses/40204.json`), which adds `AgentSBT`.
### Changed: generated 40204 chain constants (2026-10-05 reroll prep)
- `pnpm sync-addresses` now also writes `src/generated/chainConstants.json`: the
  precompile catalog (the book's `precompiles` merged with citrate-chain's
  `PURE_PRECOMPILE_ADDRESSES` and `AGENT_FORK_PRECOMPILE_ADDRESSES`, so the agent
  precompiles 0x0112/0x0113/0x0121/0x0122 and 0x0130 are listed) and the genesis SALT
  allocations (citrate-chain `GenesisConfig::testnet_beta`). New flags `--chain`,
  `--only book|constants`; `--check` covers both. It fails on a precompile with no
  description or a genesis account with no label (`scripts/lib/chainLabels.mjs`).
- `GENESIS_ALLOCATIONS` and `PRECOMPILES` read the generated file. The hand-written
  0x1000/0x1001/0x1003 "state precompile" entries are gone (no chain source lists them),
  and the inference precompiles carry the book's names (ModelDeploy, ModelInference, ...).
- `NEXT_PUBLIC_MODEL_REGISTRY` / `NEXT_PUBLIC_INFERENCE_ROUTER` override the book only
  when set to a well-formed address; `.env.example` leaves them unset.
- CI `address-drift.yml` (and `scripts/check-address-drift.sh`) also check the generated
  constants against citrate-chain.

### Added — S-1 Indexer + AI foundation (in progress, 2026-06-02)
- Typed DAG RPC layer (`src/lib/citrate/rpc.ts`): `getDagBlock` exposing
  `selected_parent_hash` / `merge_parent_hashes[]` / `blue_score`, `isFinal`, WS client.
- Indexer worker upgraded: ingests blocks/txs/**receipts/logs**/`dag_edges`,
  blue_score-resume cursor (`indexer_state`), finality reconciliation, and
  reorg→`superseded` handling (never deletes; finalized rows immutable).
- Schema reconciled: `dag_edges (child_hash, parent_hash, kind)`, `superseded`
  flag, `indexer_state`; migration `0000_flashy_salo.sql`.
- AI agent: read-only tool harness with per-call **audit logging**,
  `explainTransaction` synthesis (decodes ERC-20/721 Transfer/Approval),
  dual-unit (SALT + grains) outputs, `exploreDag` selected-parent walk, and a
  **Privy auth gate** on `/api/chat`.
- Hybrid crypto fully tested (E2EE round-trip, hashed key, at-rest).
- **TLA+** `specs/tla/SelectedParentReconcile.tla` (finality-immutability +
  no-deletion, passes TLC); `no-linear-chain-assumption` tripwire.
- Ratchets: tests 10 → 30 (all green incl. live-RPC), specs 0 → 1, tripwires 5 → 6.
- Provisioning handoff for Neon / Privy / worker host / inference.

### Added — S-0 Bootstrap (2026-06-02)
- Bootstrapped `citrate-explorer` from the Agentile skeleton (13 rules, four
  ratchets, CI workflows).
- Canonical constants (`.agentile/CONFIG.md`), product spec, and the full planset
  `2026-06-02-citrate-explorer-v1` (S-1..S-6).
- Design documents for the async design-team prototype: `DESIGN_BRIEF.md`,
  `DESIGN_HARNESS_AND_SETTINGS.md`, `EXPLORER_SPEC.md`, `SYSTEM_PROMPTS.md`.
- Stack scaffold: Next.js 16 / React 19 / viem+wagmi / Privy / Vercel AI SDK v6 /
  Drizzle+Neon, plus the backend skeleton (`src/lib/{citrate,ai,db,harness,
  indexer,verify,crypto}`, `src/app/api/*` route stubs).
- Registered in the Citrate federation (`citrate-federation/manifest.toml`).
