/**
 * Hardening: the wallet-write rule of the vendored book. What this network does not
 * accept is refused by name before the wallet is asked; a book of an earlier network
 * applies none of it.
 */
import { describe, it, expect } from "vitest";
import canonicalAddresses from "@/generated/addresses.json";
import { BOOK_WRITE_RULE, walletWriteRefusal, type NetworkWriteRule } from "./networkWriteRule";

const ENTRY_POINT = "0x00000000000000000000000000000000000000e1" as const;
const FACTORY = "0x00000000000000000000000000000000000000f1" as const;
const OTHER = "0x00000000000000000000000000000000000000a1" as const;
const TOK1B: NetworkWriteRule = { bookKind: "tok1b", entryPoint: ENTRY_POINT, accountFactory: FACTORY };
const EARLIER: NetworkWriteRule = { bookKind: null, entryPoint: null, accountFactory: null };
const wallet = (to: `0x${string}`, value: bigint, senderHasCode: boolean | null) => ({ path: "wallet" as const, to, value, senderHasCode });

describe("BOOK_WRITE_RULE", () => {
  it("comes from the vendored book: its kind, EntryPoint and account factory", () => {
    const book = canonicalAddresses as { bookKind?: string; contracts: Record<string, string> };
    expect(BOOK_WRITE_RULE.bookKind).toBe(book.bookKind ?? null);
    expect(BOOK_WRITE_RULE.bookKind).toBe("tok1b");
    expect(BOOK_WRITE_RULE.entryPoint).toBe(book.contracts.EntryPoint);
    expect(BOOK_WRITE_RULE.accountFactory).toBe(book.contracts.PQAccountFactory);
  });
});

describe("walletWriteRefusal on a tok1b book", () => {
  it("refuses a call from an account with no code, and the reason says not on this network", () => {
    expect(walletWriteRefusal(TOK1B, wallet(OTHER, 0n, false))).toMatch(/not on this network/);
    expect(walletWriteRefusal(TOK1B, wallet(OTHER, 5n, false))).toMatch(/not on this network/);
  });

  it("allows a call from an account with code", () => {
    expect(walletWriteRefusal(TOK1B, wallet(OTHER, 0n, true))).toBeNull();
    expect(walletWriteRefusal(TOK1B, wallet(OTHER, 5n, true))).toBeNull();
  });

  it("allows a zero-value call to the EntryPoint or the account factory from an account with no code (address case ignored)", () => {
    expect(walletWriteRefusal(TOK1B, wallet(ENTRY_POINT, 0n, false))).toBeNull();
    expect(walletWriteRefusal(TOK1B, wallet(FACTORY, 0n, false))).toBeNull();
    expect(walletWriteRefusal(TOK1B, wallet(FACTORY.toUpperCase().replace("0X", "0x") as `0x${string}`, 0n, false))).toBeNull();
    expect(walletWriteRefusal(TOK1B, wallet(ENTRY_POINT, 0n, null))).toBeNull();
  });

  it("refuses a call that carries value to the EntryPoint or the account factory from an account with no code", () => {
    expect(walletWriteRefusal(TOK1B, wallet(ENTRY_POINT, 1n, false))).toMatch(/not on this network/);
    expect(walletWriteRefusal(TOK1B, wallet(FACTORY, 1n, false))).toMatch(/not on this network/);
  });

  it("refuses when the account's code is unknown, with a reason that says to re-simulate", () => {
    const r = walletWriteRefusal(TOK1B, wallet(OTHER, 0n, null));
    expect(r).toMatch(/could not check your connected account/);
    expect(r).toMatch(/re-simulate/);
  });

  it("a book that does not name the EntryPoint or the factory exempts nothing", () => {
    const bare: NetworkWriteRule = { bookKind: "tok1b", entryPoint: null, accountFactory: null };
    expect(walletWriteRefusal(bare, wallet(ENTRY_POINT, 0n, false))).toMatch(/not on this network/);
  });

  it("refuses the gasless path for every account", () => {
    for (const hasCode of [true, false, null]) {
      expect(walletWriteRefusal(TOK1B, { path: "gasless", to: OTHER, value: 0n, senderHasCode: hasCode })).toBe("the gasless relay is not on this network");
    }
  });

  it("no reason promises anything later", () => {
    const reasons = [
      walletWriteRefusal(TOK1B, wallet(OTHER, 0n, false)),
      walletWriteRefusal(TOK1B, wallet(OTHER, 0n, null)),
      walletWriteRefusal(TOK1B, { path: "gasless", to: OTHER, value: 0n, senderHasCode: true }),
    ];
    for (const r of reasons) {
      expect(r).not.toBeNull();
      for (const word of ["yet", "soon", "coming"]) expect(r!.toLowerCase().split(/[^a-z]+/)).not.toContain(word);
    }
  });
});

describe("walletWriteRefusal on a book of an earlier network", () => {
  it("applies no refusal on either path", () => {
    expect(walletWriteRefusal(EARLIER, wallet(OTHER, 5n, false))).toBeNull();
    expect(walletWriteRefusal(EARLIER, wallet(OTHER, 0n, null))).toBeNull();
    expect(walletWriteRefusal(EARLIER, { path: "gasless", to: OTHER, value: 0n, senderHasCode: false })).toBeNull();
  });
});
