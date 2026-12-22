/**
 * The only hand-written part of the generated 40204 chain constants: what each precompile does and
 * what each genesis account is for. Addresses never live here; they come from citrate-chain.
 * `pnpm sync-addresses` fails when the chain adds a precompile or genesis account that has no entry,
 * so a new one cannot ship unlabeled.
 */

/** Catalog description per precompile name (book name, else the chain constant in PascalCase). */
export const PRECOMPILE_DESCRIPTIONS = {
  ModelDeploy: "Precompile: deploy a model to the inference runtime (needs a node hosting model weights).",
  ModelInference: "Precompile: run inference on a deployed model (inference runtime).",
  BatchInference: "Precompile: run a batch of inference requests (inference runtime).",
  ModelMetadata: "Precompile: read a deployed model's metadata (inference runtime).",
  ModelBenchmark: "Precompile: benchmark a deployed model (inference runtime).",
  ModelEncryption: "Precompile: model encryption helpers (inference runtime).",
  TensorCommit: "Precompile: commit to a tensor (hash commitment used by inference proofs).",
  InferenceProofVerify: "Precompile: verify an inference result proof.",
  MerkleVerifyTensor: "Precompile: verify a Merkle proof over tensor data.",
  FoldCommdVerify: "Precompile: verify a recursive-fold CommD storage proof (feature-gated activation).",
  TensorMatmulQ16: "Precompile: deterministic Q16 fixed-point matrix multiply.",
  TensorDotQ16: "Precompile: deterministic Q16 fixed-point dot product.",
  TensorSoftmaxQ16: "Precompile: deterministic Q16 fixed-point softmax.",
  TensorReluQ16: "Precompile: deterministic Q16 fixed-point ReLU.",
  TensorLinearQ16: "Precompile: deterministic Q16 fixed-point linear layer.",
  TensorTransposeQ16: "Precompile: deterministic Q16 fixed-point transpose.",
  BelnapAggregate: "Precompile: Belnap four-valued aggregation for federated learning rounds.",
  RoutingInference: "Precompile: routing-model inference (picks a route for a request).",
  LoraApply: "Agent precompile: apply a LoRA adapter, W + (alpha / r)(B . A), on one Q16.16 tile.",
  LoraMerge: "Agent precompile: weighted merge of LoRA adapters on one Q16.16 tile (federated-learning aggregate checks).",
  Ed25519Verify: "Precompile: Ed25519 signature verification.",
  MemoryAnchorVerify: "Agent precompile: verify a nightly memory-anchor inclusion proof against its day commitment.",
  AgentOps: "Agent precompile: DeviceLink and DeviceRevocation signature checks (agent device binding).",
  X402Eip712Verify: "Precompile: verify an x402 EIP-712 payment signature.",
  X402TransferAuthVerify: "Precompile: verify an x402 transfer authorization.",
  X402BatchPaymentVerify: "Precompile: verify a batch of x402 payments.",
  Mldsa65Verify: "Precompile: ML-DSA-65 (FIPS 204) post-quantum signature verification.",
  StarkVerify: "Precompile: verify a STARK proof.",
};

/**
 * Label per genesis account, keyed by the allocation's bucket name (TREASURY, NODE_GRANT_POOL,
 * RESERVE_A…) or, for a funded account the allocation does not bucket, by its address-book name
 * (`EntryPoint`, `emissionPoolHolder`).
 */
export const GENESIS_LABELS = {
  TREASURY: "Genesis treasury",
  NODE_GRANT_POOL: "Node grant pool (block-0 stake grants)",
  RESERVE_A: "Reserve A",
  RESERVE_B: "Reserve B",
  RESERVE_C: "Reserve C",
  TEAM_VESTING: "Team vesting",
  EntryPoint: "EntryPoint (paymaster gas deposit)",
  emissionPoolHolder: "Emission pool holder (block subsidy)",
};
