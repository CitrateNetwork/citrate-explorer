/**
 * Verification status of an indexed contract, from the authoritative records.
 *
 * Verification v2 (src/lib/verify) writes every result to `verified_contracts`;
 * nothing writes `contracts.verified`, so the directory and the label seeder
 * read the records instead. A record counts for a `contracts` row only when it
 * is for this index's chain (`genesis_hash` = indexer_state.genesis_hash) and
 * for the code the index recorded (`runtime_code_hash` = contracts.bytecode_hash),
 * the same key the contract page uses (src/lib/verify/read.ts). Legacy records
 * (no genesis, copied from the v1 store) never count, as in the machine APIs.
 * The best record wins in the store's order: full, then partial, then similar.
 *
 * Only a FULL match is "verified" (src/lib/verify/badge.ts, FWA-C12-05). A
 * partial or similar match is reported under its own status, never as verified.
 *
 * Data source (Rule 11): the verified_contracts and indexer_state tables.
 */
import { sql, type SQL } from "drizzle-orm";
import { contracts, indexerState, verifiedContracts } from "@/lib/db/schema";
import { verificationBadge, type VerificationStatus } from "@/lib/verify/badge";

const INDEX_GENESIS = sql`(select ${indexerState.genesisHash} from ${indexerState} where ${indexerState.id} = 1)`;

/** Records that count for the `contracts` row in the enclosing query (see the module comment). */
const FOR_ROW = sql`v.address = lower(${contracts.address})
  and v.genesis_hash = ${INDEX_GENESIS}
  and v.runtime_code_hash = lower(${contracts.bytecodeHash})
  and v.source_format <> 'legacy'`;

/** The best counting record's match type (full / partial / similar), or null. */
export const bestMatchType: SQL<string | null> = sql<string | null>`(
  select v.match_type from ${verifiedContracts} v where ${FOR_ROW}
  order by case v.match_type when 'full' then 0 when 'partial' then 1 else 2 end, v.created_at
  limit 1)`;

/** The contract name of the earliest FULL counting record, or null. */
export const fullMatchName: SQL<string | null> = sql<string | null>`(
  select v.contract_name from ${verifiedContracts} v where ${FOR_ROW} and v.match_type = 'full'
  order by v.created_at
  limit 1)`;

export interface ContractVerification {
  /** True only for a full match. */
  verified: boolean;
  status: VerificationStatus;
}

/** The directory's verification fields for a best match type. */
export function contractVerification(matchType: string | null | undefined): ContractVerification {
  const b = verificationBadge(matchType);
  return { verified: b.verified, status: b.status };
}
