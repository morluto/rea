import { describe, expect, it } from "vitest";

import { refusedAt } from "../../../tests/support/issueFacts.js";
import {
  dwarfLanguageName,
  dwarfUnitsSchema,
  inspectDwarfUnitsInputSchema,
} from "./dwarfUnits.js";

const absent = { state: "absent" as const, value: null };
const limitations = [
  "Child DIEs, types, line tables, and location expressions are not read.",
];

const report = {
  artifact: {
    path: "/artifacts/program",
    sha256: "a".repeat(64),
    bytes: 128,
  },
  format: "elf" as const,
  bits: 64 as const,
  byte_order: "little" as const,
  machine: 62,
  architecture: "x86_64" as const,
  sections: [],
  debug_info: "absent" as const,
  omissions: [
    {
      name: ".debug_info",
      reason: ".debug_info was not observed in this file",
    },
  ],
  units: [],
  total_units: 0,
  page: { offset: 0, limit: 32, next_offset: null },
  coverage: { status: "complete" as const, reason: null },
  limitations,
};

describe("DWARF compile-unit schema", () => {
  it("names DWARF 5 languages and leaves later codes unnamed", () => {
    expect(dwarfLanguageName(0x0c)).toBe("C99");
    expect(dwarfLanguageName(0x1c)).toBe("Rust");
    expect(dwarfLanguageName(0x0025)).toBe("BLISS");
    expect(dwarfLanguageName(0x26)).toBeNull();
  });

  it("accepts an absent-info report and applies paging defaults", () => {
    expect(dwarfUnitsSchema.parse(report)).toMatchObject({
      debug_info: "absent",
      coverage: { status: "complete" },
      total_units: 0,
    });
    expect(
      inspectDwarfUnitsInputSchema.parse({ path: "/artifacts/program" }),
    ).toMatchObject({
      offset: 0,
      limit: 32,
      max_file_bytes: 67_108_864,
    });
    for (const limit of [0, 257])
      expect(
        refusedAt(inspectDwarfUnitsInputSchema, {
          path: "/artifacts/program",
          limit,
        }),
      ).toEqual(["limit"]);
  });

  it("lets absent debug info leave coverage partial but holds no units", () => {
    const unread = {
      ...report,
      coverage: { status: "partial", reason: "Type units were not read." },
    };
    expect(refusedAt(dwarfUnitsSchema, unread)).toEqual([]);
    expect(
      dwarfUnitsSchema.safeParse({
        ...unread,
        total_units: 1,
        page: { ...report.page, offset: 1 },
      }).error?.issues,
    ).toEqual([expect.objectContaining({ path: ["debug_info"] })]);
  });

  it("admits offsets past 100000 and requires next_offset to follow the page", () => {
    expect(
      inspectDwarfUnitsInputSchema.parse({
        path: "/artifacts/program",
        offset: 250_000,
      }),
    ).toMatchObject({ offset: 250_000 });
    expect(
      refusedAt(dwarfUnitsSchema, {
        ...report,
        page: { offset: 0, limit: 32, next_offset: 0 },
      }),
    ).toEqual(["page.next_offset"]);
  });

  const info = {
    name: ".debug_info",
    role: ".debug_info",
    offset: 16,
    size: 20,
    compression: "zlib",
    uncompressed_size: 40,
  };
  const unit = {
    offset: 0,
    file_offset: null,
    length: 8,
    version: 4,
    unit_type: null,
    address_size: 8,
    offset_size: 4,
    abbrev_offset: 0,
    tag: 0x11,
    die_complete: true,
    name: absent,
    comp_dir: absent,
    producer: absent,
    dwo_name: absent,
    language: absent,
    language_name: null,
    stmt_list: absent,
    low_pc_present: false,
    issues: [],
  };

  it.each<[string, object, string[]]>([
    ["one unit in compressed info", {}, []],
    [
      "a debug section it calls absent",
      { debug_info: "absent", units: [], total_units: 0 },
      ["debug_info"],
    ],
    [
      "a file offset in compressed info",
      { units: [{ ...unit, file_offset: 16 }] },
      ["units"],
    ],
    [
      "a page shorter than its units",
      { total_units: 2, page: { offset: 0, limit: 32, next_offset: 1 } },
      ["units"],
    ],
  ])("reads a report with %s", (_name, change, refused) => {
    expect(
      refusedAt(dwarfUnitsSchema, {
        ...report,
        sections: [info],
        debug_info: "present",
        omissions: [],
        units: [unit],
        total_units: 1,
        ...change,
      }),
    ).toEqual(refused);
  });
});
