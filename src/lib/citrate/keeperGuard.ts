/**
 * Hardening: whether the CitratePulse keeper (scripts/beacon/run.ts) may run against the
 * network the vendored book describes. On a `bookKind: "tok1b"` book it is not on this
 * network, and the script stops with this reason before it reads a key or dials the RPC.
 *
 * Data source (Rule 7): the vendored book `src/generated/addresses.json` (`bookKind`).
 */
import canonicalAddresses from "@/generated/addresses.json";

export const BEACON_NOT_ON_NETWORK = "the CitratePulse keeper is not on this network";

/** The refusal for a book of this kind, or null when the keeper may run. */
export function beaconKeeperRefusalFor(bookKind: string | null | undefined): string | null {
  return bookKind?.trim().toLowerCase() === "tok1b" ? BEACON_NOT_ON_NETWORK : null;
}

/** The refusal for the vendored book, or null when the keeper may run. */
export function beaconKeeperRefusal(): string | null {
  return beaconKeeperRefusalFor((canonicalAddresses as { bookKind?: string }).bookKind);
}
