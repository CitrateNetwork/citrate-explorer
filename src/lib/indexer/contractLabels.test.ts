import { describe, it, expect, vi } from "vitest";
import { drizzle } from "drizzle-orm/node-postgres";
import * as schema from "@/lib/db/schema";
import type { ChainDb } from "./types";
import book from "@/generated/addresses.json";
import {
  bookLabels,
  bookNameFor,
  deriveBookLabels,
  labelsUpsert,
  planLabelUpserts,
  seedBookLabels,
  type BookLabel,
} from "./contractLabels";

const ADDRESS_RE = /^0x[0-9a-f]{40}$/;

describe("vendored 40204 address book → labels", () => {
  const labels = bookLabels();

  it("labels every deployed-contract section, one name per address", () => {
    // Distinct addresses across the labelled sections (the top-level
    // CitrateMemberSBT / MembershipStakeVault keys repeat `contracts` entries).
    const expected = new Set(
      [
        ...Object.values(book.contracts),
        ...Object.values(book.aaStack),
        ...Object.values(book.genesis),
        book.governance.GOVERNANCE,
        book.governance.GUARDIAN,
        book.CitrateMemberSBT,
        book.MembershipStakeVault,
      ].map((a) => a.toLowerCase()),
    ).size;
    expect(labels).toHaveLength(expected);
    expect(new Set(labels.map((l) => l.address)).size).toBe(labels.length);
    for (const l of labels) expect(l.address).toMatch(ADDRESS_RE);
    expect(bookNameFor(book.contracts.ModelRegistry)).toBe("ModelRegistry");
    // A governance role is an alias of a contract the book already names.
    expect(bookNameFor(book.governance.GOVERNANCE.toUpperCase().replace("0X", "0x"))).toBe("GovernanceTimelock");
    expect(bookNameFor(book.governance.GUARDIAN)).toBe("GuardianTimelock");
    expect(bookNameFor(book.CitrateMemberSBT)).toBe("CitrateMemberSBT");
  });

  it("does not label precompiles or the deployer EOA", () => {
    for (const addr of Object.values(book.precompiles)) expect(bookNameFor(addr)).toBeNull();
    expect(bookNameFor(book.deployer)).toBeNull();
  });

  it("does not label the operator accounts (EOAs)", () => {
    for (const addr of Object.values(book.accounts)) expect(bookNameFor(addr)).toBeNull();
  });
});

describe("deriveBookLabels", () => {
  const A = "0x00000000000000000000000000000000000000Aa";
  it("rejects one section naming an address twice", () => {
    expect(() => deriveBookLabels({ contracts: { X: A, Y: A } })).toThrow(/twice/);
  });
  it("a later section's name for the same address is an alias: the earliest section labels it", () => {
    const out = deriveBookLabels({ contracts: { Timelock: A }, governance: { GOVERNANCE: A } });
    expect(out).toEqual([{ address: A.toLowerCase(), name: "Timelock", section: "contracts" }]);
  });
  it("tolerates the same name repeated across sections and skips non-addresses", () => {
    const out = deriveBookLabels({ contracts: { X: A, Bad: "nope" }, aaStack: { X: A }, comment: "hi", accounts: { Bundler: A } });
    expect(out).toEqual([{ address: A.toLowerCase(), name: "X", section: "contracts" }]);
  });
});

const label = (address: string, name: string): BookLabel => ({ address, name, section: "contracts" });

describe("planLabelUpserts", () => {
  it("book wins over missing/null/other names; a full verification's name outranks the book and is reported", () => {
    const plan = planLabelUpserts(
      [label("0xa1", "New"), label("0xa2", "Null"), label("0xa3", "Book"), label("0xa4", "Book"), label("0xa5", "Same"), label("0xa6", "Book")],
      [
        { address: "0xa2", name: null, verifiedName: null },
        { address: "0xa3", name: "OldName", verifiedName: null },
        { address: "0xa4", name: "Book", verifiedName: "Verified" },
        { address: "0xa5", name: "Same", verifiedName: "Same" },
        { address: "0xa6", name: "Verified", verifiedName: "Verified" },
      ],
    );
    expect(plan.rename.map((l) => l.address)).toEqual(["0xa1", "0xa2", "0xa3", "0xa4"]);
    expect(plan.unchanged.map((l) => l.address)).toEqual(["0xa5", "0xa6"]);
    expect(plan.conflicts).toEqual([
      { address: "0xa4", bookName: "Book", verifiedName: "Verified" },
      { address: "0xa6", bookName: "Book", verifiedName: "Verified" },
    ]);
    expect(plan.names.get("0xa3")).toBe("Book");
    expect(plan.names.get("0xa4")).toBe("Verified");
  });
});

describe("labelsUpsert SQL", () => {
  it("sets the planned name and touches no other column", () => {
    const db = drizzle.mock({ schema }) as unknown as ChainDb;
    const q = labelsUpsert(db, [label("0xa1", "X")]).toSQL().sql;
    const update = q.slice(q.indexOf("on conflict"));
    expect(update).toBe('on conflict ("address") do update set "name" = excluded.name');
  });
});

describe("seedBookLabels", () => {
  function recordingDb(existing: { address: string; name: string | null; verifiedName: string | null }[]) {
    const writes: unknown[] = [];
    const selectChain = { from: () => selectChain, where: async () => existing };
    const insertChain = {
      values: (v: unknown) => {
        writes.push(v);
        return insertChain;
      },
      onConflictDoUpdate: async () => [],
    };
    const db = { select: () => selectChain, insert: () => insertChain } as unknown as ChainDb;
    return { db, writes };
  }

  it("reads once, writes every label in one batch with the planned names, and logs verified-name conflicts", async () => {
    const { db, writes } = recordingDb([{ address: "0xa2", name: "B", verifiedName: "V" }]);
    const warn = vi.fn();
    const r = await seedBookLabels(db, { labels: [label("0xa1", "A"), label("0xa2", "B")], warn });
    expect(writes).toEqual([
      [
        { address: "0xa1", name: "A" },
        { address: "0xa2", name: "V" },
      ],
    ]);
    expect(r).toMatchObject({ total: 2, renamed: 2, unchanged: 0, dryRun: false });
    expect(r.conflicts).toEqual([{ address: "0xa2", bookName: "B", verifiedName: "V" }]);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("keeping the verified name"));
  });

  it("dry run plans without writing", async () => {
    const { db, writes } = recordingDb([]);
    const r = await seedBookLabels(db, { labels: [label("0xa1", "A")], dryRun: true, warn: () => {} });
    expect(writes).toHaveLength(0);
    expect(r).toMatchObject({ total: 1, renamed: 1, dryRun: true });
  });
});
