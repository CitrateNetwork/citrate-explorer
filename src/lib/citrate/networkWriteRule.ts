/**
 * Hardening: which wallet writes the approval dialog lets through, decided from the
 * vendored book before the user's wallet is asked to sign. What this network does not
 * accept is refused by name ("not on this network"); a book of an earlier network (no
 * `bookKind`) applies none of it.
 *
 * Data source (Rule 7): the vendored book `src/generated/addresses.json` (its
 * `bookKind`, `contracts.EntryPoint`, `contracts.PQAccountFactory`) and, per call, the
 * connected account's code read by kit `prepareWrite` (`eth_getCode` on the Citrate RPC).
 */
import type { Address } from "viem";
import { BOOK_KIND, contractOnNetwork } from "./addresses";

export interface NetworkWriteRule {
  /** The book's kind, for example "tok1b"; null for a book of an earlier network. */
  bookKind: string | null;
  /** The book's EntryPoint, or null when the book does not name one. */
  entryPoint: Address | null;
  /** The book's account factory, or null when the book does not name one. */
  accountFactory: Address | null;
}

export const BOOK_KIND_TOK1B = "tok1b";

/** The rule of the vendored book. */
export const BOOK_WRITE_RULE: NetworkWriteRule = Object.freeze({
  bookKind: BOOK_KIND,
  entryPoint: contractOnNetwork("EntryPoint"),
  accountFactory: contractOnNetwork("PQAccountFactory"),
});

export interface WalletWriteFacts {
  path: "wallet" | "gasless";
  to: Address;
  value: bigint;
  /** Whether the connected account holds code; null when it could not be read. */
  senderHasCode: boolean | null;
}

const same = (a: string | null, b: string) => a !== null && a.toLowerCase() === b.toLowerCase();

/**
 * Why this network does not accept the write, or null when the rule has nothing against it.
 * The reasons are shown in the approval dialog as they are.
 */
export function walletWriteRefusal(rule: NetworkWriteRule, w: WalletWriteFacts): string | null {
  if (rule.bookKind?.trim().toLowerCase() !== BOOK_KIND_TOK1B) return null;
  if (w.path === "gasless") return "the gasless relay is not on this network";
  if (w.senderHasCode === true) return null;
  if (w.value === 0n && (same(rule.entryPoint, w.to) || same(rule.accountFactory, w.to))) return null;
  if (w.senderHasCode === null) return "could not check your connected account on this network: re-simulate";
  return "this write from a plain wallet key account is not on this network";
}
