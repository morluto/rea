import { createHash } from "node:crypto";
import { expect, it, vi } from "vitest";

import {
  elfUnwindRangesSchema,
  inspectElfUnwindRangesInputSchema,
} from "../../domain/native/elfUnwindRanges.js";
import { parseElfUnwindRangesFromHandle } from "./ElfUnwindTables.js";
import {
  UNWIND_FN_A,
  UNWIND_FN_A_SIZE,
  UNWIND_FN_B,
  UNWIND_GOT_VA,
  UNWIND_HDR_VA,
  UNWIND_LSDA,
  UNWIND_PERSONALITY,
  UNWIND_SUFFIX_VA,
  elfUnwindAbsentFixture,
  elfUnwindFixture,
  elfUnwindSectionlessFixture,
} from "./ElfUnwindTables.fixture.js";
import { elfSectionTableFixture } from "./ElfSectionTable.fixture.js";
import type { ByteSource } from "../../domain/byteSource.js";
import { bufferByteSource } from "../../domain/byteSource.js";

const stringTable = vi.hoisted(() => ({
  observed: [] as number[],
  decoded: [] as number[],
}));
vi.mock("../../domain/elfStringTable.js", async (importOriginal) => {
  const original =
    await importOriginal<typeof import("../../domain/elfStringTable.js")>();
  return {
    ...original,
    observeElfStringTableEntry: (
      ...args: Parameters<typeof original.observeElfStringTableEntry>
    ) => {
      const observed = original.observeElfStringTableEntry(...args);
      stringTable.observed.push(observed.contentBytes);
      return observed;
    },
    elfStringTableText: (
      ...args: Parameters<typeof original.elfStringTableText>
    ) => {
      const text = original.elfStringTableText(...args);
      stringTable.decoded.push(text?.length ?? 0);
      return text;
    },
  };
});

const address = (value: number): string => `0x${value.toString(16)}`;

it.each([true, false])(
  "retains valid ten-byte sign padding in CIE alignment (little %s)",
  async (little) => {
    const report = await parse(
      elfUnwindFixture({
        little,
        header: "match",
        leb128: { dataAlignment: [0xfc, ...Array<number>(8).fill(0xff), 0x7f] },
      }),
    );
    expect(report.cies[0]?.data_alignment).toBe(-4);
    expect(report.coverage).toMatchObject({
      status: "complete",
      total_ranges: 2,
    });
  },
);

it("rejects an overflowing ULEB pointer instead of wrapping it to a fabricated function address", async () => {
  const report = await parse(
    elfUnwindFixture({
      header: "absent",
      leb128: {
        pointers: {
          signed: false,
          start: [0x81, ...Array<number>(8).fill(0x80), 0x02],
          size: [0x20],
        },
      },
    }),
  );
  expect(report.ranges.map((r) => r.start)).toEqual([address(UNWIND_FN_B)]);
  expect(report.coverage.status).toBe("partial");
});

it("rejects a padded negative SLEB range instead of publishing a huge positive size", async () => {
  const report = await parse(
    elfUnwindFixture({
      header: "absent",
      leb128: {
        pointers: {
          signed: true,
          start: [0x80, 0x82, 0x80, 0x02],
          size: [...Array<number>(9).fill(0xff), 0x7f],
        },
      },
    }),
  );
  expect(report.ranges.map((r) => r.start)).toEqual([address(UNWIND_FN_B)]);
  expect(report.limitations).toContain("An FDE address range is negative.");
});

it.each([
  {
    signed: false,
    start: [...Array<number>(9).fill(0xff), 0x01],
    expected: "0xffffffffffffffff",
  },
  {
    signed: true,
    start: [...Array<number>(9).fill(0x80), 0x7f],
    expected: "0x8000000000000000",
  },
  {
    signed: true,
    start: [...Array<number>(9).fill(0xff), 0x00],
    expected: "0x7fffffffffffffff",
  },
])(
  "retains the representable LEB128 boundary $expected",
  async ({ signed, start, expected }) => {
    const report = await parse(
      elfUnwindFixture({
        header: "absent",
        leb128: { pointers: { signed, start, size: [0x20] } },
      }),
    );
    expect(report.ranges.map((r) => r.start)).toContain(expected);
    expect(report.coverage.status).toBe("complete");
  },
);

it.each(
  [
    [...Array<number>(9).fill(0x80), 0x01],
    [...Array<number>(9).fill(0xff), 0x7e],
    Array<number>(10).fill(0x80),
  ].map((start) => ({ start })),
)(
  "omits an overflowing or unterminated signed operand and retains its sibling FDE (%j)",
  async ({ start }) => {
    const report = await parse(
      elfUnwindFixture({
        header: "absent",
        leb128: { pointers: { signed: true, start, size: [0x20] } },
      }),
    );
    expect(report.ranges.map((r) => r.start)).toEqual([address(UNWIND_FN_B)]);
    expect(report.coverage.status).toBe("partial");
  },
);

const parse = async (
  bytes: Buffer,
  raw: Readonly<Record<string, unknown>> = {},
  readRange?: ByteSource["readRange"],
  signal?: AbortSignal,
) => {
  const input = inspectElfUnwindRangesInputSchema.parse({
    path: "/artifacts/unwind.elf",
    ...raw,
  });
  const source =
    readRange === undefined
      ? bufferByteSource(bytes, 4096)
      : { size: bytes.length, readRange };
  return elfUnwindRangesSchema.parse(
    await parseElfUnwindRangesFromHandle(
      source,
      {
        path: input.path,
        sha256: createHash("sha256").update(bytes).digest("hex"),
        bytes: bytes.length,
      },
      input,
      signal,
    ),
  );
};

it("recovers two ELF64 ranges, an indirect personality, and a header mismatch", async () => {
  const report = await parse(elfUnwindFixture());
  expect(report.format).toBe("elf64");
  expect(report.byte_order).toBe("little");
  expect(report.machine).toBe(62);
  expect(report.type_name).toBe("shared");
  expect(report.eh_frame).toMatchObject({
    status: "present",
    source: "section",
  });
  expect(report.debug_frame.status).toBe("present");
  expect(report.cies.map((cie) => cie.augmentation.text)).toEqual([
    "zRS",
    "zPLRB",
  ]);
  expect(report.cies[0]).toMatchObject({
    version: 1,
    code_alignment: 1,
    data_alignment: -4,
    return_address_register: 16,
    pointer_encoding: { raw: 0x1b, name: "pcrel|sdata4" },
    signal_frame: true,
    b_key: false,
    instruction_bytes: 1,
    personality: null,
  });
  expect(report.cies[1]).toMatchObject({
    version: 1,
    return_address_register: 17,
    signal_frame: false,
    b_key: true,
    lsda_encoding: { raw: 0x1b, name: "pcrel|sdata4" },
    personality: {
      address: address(UNWIND_PERSONALITY),
      indirect: true,
      encoding: { raw: 0x9b, name: "pcrel|sdata4|indirect" },
    },
  });
  expect(report.ranges).toHaveLength(2);
  expect(report.ranges[0]).toMatchObject({
    index: 0,
    start: address(UNWIND_FN_A),
    end: address(UNWIND_FN_A + 0x20),
    size: "32",
    section: { text: ".text", trust: "untrusted" },
    symbol: { text: "alpha", trust: "untrusted" },
    cie_index: 0,
    lsda: null,
    personality: null,
  });
  expect(report.ranges[1]).toMatchObject({
    index: 1,
    start: address(UNWIND_FN_B),
    end: address(UNWIND_FN_B + 0x30),
    size: "48",
    section: { text: ".text", trust: "untrusted" },
    symbol: null,
    cie_index: 1,
    lsda: { address: address(UNWIND_LSDA), indirect: false },
    personality: { address: address(UNWIND_PERSONALITY), indirect: true },
  });
  expect(report.ranges.some((range) => range.symbol?.text === "mid")).toBe(
    false,
  );
  expect(report.ranges.some((range) => range.symbol?.text === "obj")).toBe(
    false,
  );
  expect(report.coverage).toMatchObject({
    status: "complete",
    total_ranges: 2,
    ranges_with_symbols: 1,
    ranges_without_symbols: 1,
    eh_frame_hdr_agreement: "disagree",
    examined_records: 4,
  });
  expect(report.limitations).toContain(
    "The .eh_frame_hdr binary search table does not match the decoded FDEs.",
  );
  expect(report.limitations).toContain(
    "CFA instructions are counted but not evaluated.",
  );
  expect(report.limitations).toContain(
    "Indirect EH pointers were not dereferenced.",
  );
  expect(report.limitations).toContain(
    ".debug_frame is present and was not decoded.",
  );
});

it("keeps separate symbol terminators in either order under an agreeing header", async () => {
  const bytes = elfUnwindFixture({ header: "match" });
  const { offset } = findSection(bytes, ".symtab");
  const alpha = bytes.readUInt32LE(offset + 24);
  const mid = bytes.readUInt32LE(offset + 48);
  bytes.writeBigUInt64LE(BigInt(UNWIND_FN_B), offset + 48 + 8);
  for (const [first, second, names] of [
    [alpha, mid, ["alpha", "mid"]],
    [mid, alpha, ["mid", "alpha"]],
  ] as const) {
    bytes.writeUInt32LE(first, offset + 24);
    bytes.writeUInt32LE(second, offset + 48);
    const report = await parse(bytes);
    expect(report.ranges.map(({ symbol }) => symbol?.text)).toEqual(names);
    expect(report.coverage).toMatchObject({
      status: "complete",
      eh_frame_hdr_agreement: "agree",
    });
    expect(report.eh_frame_hdr).toMatchObject({
      status: "present",
      version: 1,
      fde_count: 2,
      table_entries: 2,
      eh_frame_pointer: "0x401000",
    });
    expect(report.limitations).not.toContain(
      "The .eh_frame_hdr binary search table does not match the decoded FDEs.",
    );
  }
});

it.each([
  ["elf32", 32, false, 20],
  ["elf64", 64, true, 62],
] as const)(
  "decodes %s %s-endian unwind tables",
  async (_label, bits, little, machine) => {
    const report = await parse(
      elfUnwindFixture({ bits, little, machine, header: "match" }),
    );
    expect(report.format).toBe(bits === 64 ? "elf64" : "elf32");
    expect(report.byte_order).toBe(little ? "little" : "big");
    expect(report.machine).toBe(machine);
    expect(report.ranges.map((range) => range.start)).toEqual([
      address(UNWIND_FN_A),
      address(UNWIND_FN_B),
    ]);
    expect(report.cies[1]?.personality?.address).toBe(
      address(UNWIND_PERSONALITY),
    );
    expect(report.coverage.eh_frame_hdr_agreement).toBe("agree");
  },
);

it("reads a version 3 return-address register and a dynsym name", async () => {
  const version = await parse(
    elfUnwindFixture({ version3: true, header: "match" }),
  );
  expect(version.cies[0]).toMatchObject({
    version: 3,
    return_address_register: 128,
  });
  const dynsym = await parse(
    elfUnwindFixture({ symbolSource: "dynsym", header: "match" }),
  );
  expect(dynsym.ranges[0]?.symbol?.text).toBe("alpha");
  const unnamed = await parse(
    elfUnwindFixture({ symbolSource: "none", header: "match" }),
  );
  expect(unnamed.coverage).toMatchObject({
    ranges_with_symbols: 0,
    ranges_without_symbols: 2,
    status: "complete",
  });
});

it("keeps earlier FDEs when a later record is truncated", async () => {
  const report = await parse(elfUnwindFixture({ truncate: true }));
  expect(report.eh_frame.status).toBe("incomplete");
  expect(report.coverage.status).toBe("partial");
  expect(report.ranges.map((range) => range.start)).toEqual([
    address(UNWIND_FN_A),
  ]);
  expect(report.cies.map((cie) => cie.index)).toEqual([0]);
  expect(report.coverage.total_cies).toBe(2);
  expect(report.limitations).toContain(".eh_frame ended inside a record.");
  expect(report.eh_frame.status).not.toBe("absent");
});

it("reports trailing bytes after the terminator as incomplete coverage", async () => {
  const report = await parse(
    elfUnwindFixture({ trailingByte: true, header: "match" }),
  );
  expect(report.ranges).toHaveLength(2);
  expect(report.coverage.status).toBe("partial");
  expect(report.limitations).toContain(
    "Non-zero bytes follow the .eh_frame terminator.",
  );
});

it("rejects a short positional read of an admitted frame range", async () => {
  const bytes = elfUnwindFixture({ header: "match" });
  const { offset: frameOffset } = findSection(bytes, ".eh_frame");
  let frameReads = 0;
  await expect(
    parse(bytes, {}, async (offset, length) => {
      if (offset === frameOffset) {
        frameReads++;
        return Buffer.alloc(0);
      }
      return bytes.subarray(offset, offset + length);
    }),
  ).rejects.toMatchObject({
    reason: "integrity",
    integrityCheck: "read-coverage",
    message: expect.stringMatching(/unwind range.*admitted file extent/iu),
  });
  expect(frameReads).toBe(1);
});

it("reports a missing header without dropping decoded ranges", async () => {
  const report = await parse(elfUnwindFixture({ header: "absent" }));
  expect(report.ranges).toHaveLength(2);
  expect(report.eh_frame_hdr.status).toBe("absent");
  expect(report.coverage.eh_frame_hdr_agreement).toBe("unavailable");
  expect(report.coverage.status).toBe("complete");
});

it("reads one agreeing range from PT_GNU_EH_FRAME when section headers are absent", async () => {
  const report = await parse(elfUnwindSectionlessFixture());
  expect(report.eh_frame).toMatchObject({
    status: "present",
    source: "program",
  });
  expect(report.eh_frame_hdr.status).toBe("present");
  expect(report.debug_frame.status).toBe("unknown");
  expect(report.ranges).toHaveLength(1);
  expect(report.ranges[0]).toMatchObject({
    start: address(UNWIND_FN_A),
    section: null,
    symbol: null,
    cie_index: 0,
  });
  expect(report.cies[0]?.augmentation.text).toBe("zR");
  expect(report.coverage).toMatchObject({
    status: "complete",
    total_ranges: 1,
    eh_frame_hdr_agreement: "agree",
  });
  expect(report.limitations).toContain(".debug_frame presence is unknown.");
});

it("bounds a header-located .eh_frame without a terminator by its search table", async () => {
  const bytes = elfUnwindSectionlessFixture({ unterminated: "decodable" });
  const report = await parse(bytes);
  expect(report.eh_frame).toMatchObject({
    status: "present",
    source: "program",
  });
  expect(report.ranges.map((range) => range.start)).toEqual([
    address(UNWIND_FN_A),
  ]);
  expect(report.ranges).not.toContainEqual(
    expect.objectContaining({ start: address(UNWIND_FN_B) }),
  );
  expect(report.coverage).toMatchObject({
    status: "complete",
    total_ranges: 1,
    eh_frame_hdr_agreement: "agree",
    examined_records: 2,
  });
  expect(report.limitations).toContain(
    "The .eh_frame located only through the .eh_frame_hdr eh_frame_ptr has no section bounds and no terminator after the last FDE its search table names; bytes after that FDE were not decoded.",
  );
});

it("stops a header-located .eh_frame without a search table at its first undecodable record", async () => {
  const report = await parse(
    elfUnwindSectionlessFixture({
      unterminated: "undecodable",
      emptyTable: true,
    }),
  );
  expect(report.eh_frame).toMatchObject({
    status: "present",
    source: "program",
  });
  expect(report.ranges.map((range) => range.start)).toEqual([
    address(UNWIND_FN_A),
  ]);
  expect(report.coverage).toMatchObject({
    status: "partial",
    total_ranges: 1,
    examined_records: 3,
  });
  expect(report.limitations).toContain(
    "The .eh_frame located only through the .eh_frame_hdr eh_frame_ptr has no section bounds or usable search table, so decoding stopped at the first record that failed to decode.",
  );
});

it("rejects a program-header table outside the file before decoding unwind tables", async () => {
  const bytes = elfUnwindSectionlessFixture();
  bytes.writeBigUInt64LE(BigInt(bytes.length), 32);
  await expect(parse(bytes)).rejects.toThrow(
    expect.objectContaining({ kind: "malformed" }),
  );
});

it("reports .eh_frame as unknown when the header cannot locate it", async () => {
  const bytes = elfUnwindSectionlessFixture();
  const headerOffset = Number(bytes.readBigUInt64LE(64 + 56 + 8));
  bytes[headerOffset + 1] = 0x0f;
  const report = await parse(bytes);
  expect(report.eh_frame).toEqual({
    status: "unknown",
    source: null,
    location: null,
  });
  expect(report.eh_frame_hdr.status).toBe("incomplete");
  expect(report.ranges).toEqual([]);
  expect(report.coverage).toMatchObject({
    status: "partial",
    total_ranges: 0,
    total_cies: 0,
    eh_frame_hdr_agreement: "unavailable",
  });
  expect(report.limitations).toContain(
    ".eh_frame_hdr eh_frame_ptr could not be decoded.",
  );
});

it("reports known absence when no unwind section or segment is declared", async () => {
  const report = await parse(elfUnwindAbsentFixture());
  expect(report.eh_frame.status).toBe("absent");
  expect(report.debug_frame.status).toBe("absent");
  expect(report.coverage).toMatchObject({
    status: "complete",
    total_ranges: 0,
    total_cies: 0,
    eh_frame_hdr_agreement: "unavailable",
  });
  expect(report.ranges).toEqual([]);
});

it("pages ranges without changing coverage totals", async () => {
  const report = await parse(elfUnwindFixture(), { offset: 1, limit: 1 });
  expect(report.ranges.map((range) => range.index)).toEqual([1]);
  expect(report.page).toEqual({
    offset: 1,
    limit: 1,
    returned: 1,
    total: 2,
    next_offset: null,
  });
  const past = await parse(elfUnwindFixture(), { offset: 9, limit: 1 });
  expect(past.ranges).toEqual([]);
  expect(past.page).toMatchObject({
    offset: 9,
    returned: 0,
    total: 2,
    next_offset: null,
  });
});

it("preserves section preference and half-open ends across unwind pages", async () => {
  const bytes = elfUnwindFixture({
    allocatedSections: [
      {
        name: ".overlap.data",
        address: UNWIND_FN_A,
        size: 8,
        executable: false,
      },
      {
        name: ".narrow.text",
        address: UNWIND_FN_A,
        size: UNWIND_FN_B - UNWIND_FN_A,
      },
      { name: ".distant.text", address: UNWIND_FN_B + 1, size: 8 },
    ],
  });
  const first = await parse(bytes, { offset: 0, limit: 1 });
  const second = await parse(bytes, { offset: 1, limit: 1 });
  expect(first.ranges.map(({ section }) => section?.text)).toEqual([
    ".narrow.text",
  ]);
  expect(second.ranges.map(({ section }) => section?.text)).toEqual([".text"]);
  expect(second.coverage).toEqual(first.coverage);
});

it("returns only the CIEs a page's ranges name, however many the image has", async () => {
  const report = await parse(elfUnwindFixture({ extraCies: 500 }), {
    offset: 1,
    limit: 1,
  });
  expect(report.ranges.map((range) => range.cie_index)).toEqual([1]);
  expect(report.cies.map((cie) => cie.index)).toEqual([1]);
  expect(report.cies[0]?.augmentation.text).toBe("zPLRB");
  expect(report.coverage).toMatchObject({
    total_ranges: 2,
    total_cies: 502,
    examined_records: 504,
  });
  const first = await parse(elfUnwindFixture({ extraCies: 500 }), { limit: 1 });
  expect(first.cies.map((cie) => cie.index)).toEqual([0]);
  expect(first.coverage.total_cies).toBe(502);
});

it.each([
  { field: "CIE", maximum: 1, suffixNames: 0 },
  { field: "FDE", maximum: 2, suffixNames: 1 },
])(
  "fails closed when the $field budget is exhausted",
  async ({ field, maximum, suffixNames }) => {
    const bytes = elfUnwindFixture({ suffixNames });
    await expect(parse(bytes, { max_ranges: maximum })).rejects.toThrow(
      expect.objectContaining({
        failure: expect.objectContaining({
          kind: "limit",
          format: "elf-unwind-ranges",
          field,
          offset: expect.any(Number),
          limit: { name: "max_ranges", maximum },
        }),
      }),
    );
  },
);

it("preserves caller cancellation without reading a header", async () => {
  const reason = Symbol("stop before unwind inspection");
  const read = vi.fn(async () => Buffer.alloc(0));
  await expect(
    parse(elfUnwindFixture(), {}, read, AbortSignal.abort(reason)),
  ).rejects.toMatchObject({
    reason: "cancelled",
    cause: reason,
  });
  expect(read).not.toHaveBeenCalled();
});

const findSection = (bytes: Buffer, name: string) => {
  const shoff = Number(bytes.readBigUInt64LE(40));
  const count = bytes.readUInt16LE(60);
  const names = shoff + bytes.readUInt16LE(62) * 64;
  const namesOffset = Number(bytes.readBigUInt64LE(names + 24));
  for (let index = 1; index < count; index += 1) {
    const at = shoff + index * 64;
    const nameAt = namesOffset + bytes.readUInt32LE(at);
    const end = bytes.indexOf(0, nameAt);
    if (bytes.toString("latin1", nameAt, end) === name)
      return {
        offset: Number(bytes.readBigUInt64LE(at + 24)),
        headerOffset: at,
      };
  }
  throw new Error(`fixture has no ${name}`);
};

it.each(["compressed-symbols", "compressed-names", "non-string-names"])(
  "retains unwind ranges without interpreting %s as ordinary symbol storage",
  async (storage) => {
    const bytes = elfUnwindFixture({ header: "match" });
    expect((await parse(bytes)).ranges[0]?.symbol?.text).toBe("alpha");
    const section = findSection(
      bytes,
      storage === "compressed-symbols" ? ".symtab" : ".strtab",
    );
    if (storage === "non-string-names")
      bytes.writeUInt32LE(1, section.headerOffset + 4);
    else bytes.writeBigUInt64LE(0x800n, section.headerOffset + 8);

    const report = await parse(bytes);
    expect(report.ranges.map(({ start }) => start)).toEqual([
      address(UNWIND_FN_A),
      address(UNWIND_FN_B),
    ]);
    expect(report.ranges.map(({ symbol }) => symbol)).toEqual([null, null]);
    expect(report.coverage).toMatchObject({
      status: "partial",
      ranges_with_symbols: 0,
      eh_frame_hdr_agreement: "agree",
    });
  },
);

it("keeps .eh_frame ranges when .debug_frame is SHT_NOBITS", async () => {
  const report = await parse(
    elfUnwindFixture({
      header: "match",
      backing: { section: ".debug_frame", kind: "nobits" },
    }),
  );
  expect(report.debug_frame).toEqual({ status: "incomplete", location: null });
  expect(report.eh_frame.status).toBe("present");
  expect(report.ranges.map((range) => range.start)).toEqual([
    address(UNWIND_FN_A),
    address(UNWIND_FN_B),
  ]);
  expect(report.coverage).toMatchObject({
    status: "partial",
    eh_frame_hdr_agreement: "agree",
  });
  expect(report.limitations).toContain(
    ".debug_frame is declared but its bytes are not in the file; it was not examined.",
  );
});

it("reports a .debug_frame past the end of file without a file range", async () => {
  const report = await parse(
    elfUnwindFixture({
      header: "match",
      backing: { section: ".debug_frame", kind: "past-eof" },
    }),
  );
  expect(report.debug_frame).toEqual({ status: "incomplete", location: null });
  expect(report.ranges).toHaveLength(2);
  expect(report.coverage.status).toBe("partial");
});

it("decodes the in-file prefix of an .eh_frame that runs past the end of file", async () => {
  const bytes = elfUnwindFixture({
    header: "match",
    backing: { section: ".eh_frame", kind: "past-eof" },
  });
  const report = await parse(bytes);
  const { offset } = findSection(bytes, ".eh_frame");
  expect(report.eh_frame).toEqual({
    status: "incomplete",
    source: "section",
    location: { offset, bytes: bytes.length - offset },
  });
  expect(report.ranges).toHaveLength(2);
  expect(report.coverage).toMatchObject({
    status: "partial",
    total_ranges: 2,
    eh_frame_hdr_agreement: "agree",
  });
  expect(report.limitations).toContain(
    ".eh_frame extends past the end of the file; only its in-file bytes were decoded.",
  );
});

it.each([
  [".eh_frame", ".eh_frame is declared but not file-backed."],
  [".eh_frame_hdr", ".eh_frame_hdr is declared but not file-backed."],
] as const)(
  "reports a SHT_NOBITS %s without a file range",
  async (section, text) => {
    const report = await parse(
      elfUnwindFixture({
        header: "match",
        backing: { section, kind: "nobits" },
      }),
    );
    const table =
      section === ".eh_frame" ? report.eh_frame : report.eh_frame_hdr;
    expect(table.status).toBe("incomplete");
    expect(table.location).toBeNull();
    expect(report.coverage.status).toBe("partial");
    expect(report.limitations).toContain(text);
    if (section === ".eh_frame_hdr") expect(report.ranges).toHaveLength(2);
  },
);

it("resolves .eh_frame datarel pointers against the GOT, not .eh_frame_hdr", async () => {
  const report = await parse(
    elfUnwindFixture({ header: "match", datarel: "got" }),
  );
  expect(report.cies[0]?.pointer_encoding).toEqual({
    raw: 0x3b,
    name: "datarel|sdata4",
  });
  expect(report.ranges.map((range) => range.start)).toEqual([
    address(UNWIND_FN_A),
    address(UNWIND_FN_B),
  ]);
  expect(report.coverage).toMatchObject({
    status: "complete",
    eh_frame_hdr_agreement: "agree",
  });
  expect(report.limitations).toContain(
    "DW_EH_PE_datarel .eh_frame values were resolved against the GOT base from the .got.plt section.",
  );
  expect(UNWIND_GOT_VA).not.toBe(UNWIND_HDR_VA);
});

it("does not use a non-allocated GOT section as the data-relative base", async () => {
  const bytes = elfUnwindFixture({ header: "match", datarel: "got" });
  const { headerOffset } = findSection(bytes, ".got.plt");
  bytes.writeBigUInt64LE(1n, headerOffset + 8);
  bytes.writeBigUInt64LE(0x500000n, headerOffset + 16);
  const report = await parse(bytes);
  expect(report.coverage.status).toBe("partial");
  expect(report.ranges.map((range) => range.start)).not.toContain("0x4fc100");
});

it("leaves .eh_frame datarel pointers unresolved when no GOT is declared", async () => {
  const report = await parse(
    elfUnwindFixture({ header: "match", datarel: "none" }),
  );
  expect(report.ranges.map((range) => range.start)).toEqual([
    address(UNWIND_FN_B),
  ]);
  expect(report.coverage).toMatchObject({
    status: "partial",
    total_ranges: 1,
    eh_frame_hdr_agreement: "disagree",
  });
  expect(report.limitations).toContain(
    "A DW_EH_PE_datarel .eh_frame value needs a GOT base that could not be determined; that value is unresolved.",
  );
});

it("caps symbol lookup across .symtab and .dynsym together", async () => {
  const report = await parse(
    elfUnwindFixture({ header: "match", symbolCap: true }),
  );
  expect(report.ranges).toHaveLength(2);
  expect(report.coverage).toMatchObject({
    status: "partial",
    ranges_with_symbols: 0,
  });
  expect(report.limitations).toContain(
    "Symbol tables were capped at 65536 combined entries.",
  );
});

it("keeps the symbol scan allowance for later tables when an earlier table has no string table", async () => {
  const bytes = elfUnwindFixture({ header: "match", symbolCap: true });
  const section = findSection(bytes, ".symtab");
  bytes.writeUInt32LE(0, section.headerOffset + 40);
  const report = await parse(bytes);
  expect(report.ranges[0]?.symbol?.text).toBe("alpha");
  expect(report.coverage.status).toBe("partial");
  expect(report.limitations).not.toContain(
    "Symbol tables were capped at 65536 combined entries.",
  );
});

it.each([".eh_frame", ".eh_frame_hdr"] as const)(
  "reports coverage incomplete when a duplicate %s is ignored",
  async (duplicate) => {
    const report = await parse(
      elfUnwindFixture({ header: "match", duplicate }),
    );
    expect(report.ranges).toHaveLength(2);
    expect(report.coverage.status).toBe("partial");
    expect(report.limitations).toContain(
      `Multiple ${duplicate} sections were declared; only the first was decoded.`,
    );
  },
);

it.each(["duplicate-row", "shared-fde"] as const)(
  "reports header disagreement for a %s search table",
  async (header) => {
    const report = await parse(elfUnwindFixture({ header }));
    expect(report.ranges).toHaveLength(2);
    expect(report.coverage.eh_frame_hdr_agreement).toBe("disagree");
    expect(report.limitations).toContain(
      "The .eh_frame_hdr binary search table does not match the decoded FDEs.",
    );
  },
);

it.each([
  ["elf64 little-endian", 64, true],
  ["elf32 big-endian", 32, false],
] as const)(
  "keeps a 4-byte CIE ID after a 64-bit .eh_frame length (%s)",
  async (_label, bits, little) => {
    const report = await parse(
      elfUnwindFixture({
        bits,
        little,
        header: "match",
        extendedLength: true,
      }),
    );
    expect(report.cies.map((cie) => cie.augmentation.text)).toEqual([
      "zRS",
      "zPLRB",
    ]);
    expect(report.ranges.map((range) => range.start)).toEqual([
      address(UNWIND_FN_A),
      address(UNWIND_FN_B),
    ]);
    expect(report.coverage).toMatchObject({
      status: "complete",
      examined_records: 4,
      eh_frame_hdr_agreement: "agree",
    });
  },
);

it.each([
  ["elf64 little-endian", 64, true],
  ["elf32 big-endian", 32, false],
] as const)(
  "resolves .eh_frame datarel pointers against DT_PLTGOT (%s)",
  async (_label, bits, little) => {
    const report = await parse(
      elfUnwindFixture({ bits, little, header: "match", datarel: "dynamic" }),
    );
    expect(report.ranges.map((range) => range.start)).toEqual([
      address(UNWIND_FN_A),
      address(UNWIND_FN_B),
    ]);
    expect(report.coverage.status).toBe("complete");
    expect(report.limitations).toContain(
      "DW_EH_PE_datarel .eh_frame values were resolved against the GOT base from DT_PLTGOT.",
    );
  },
);

const GOT_UNKNOWN =
  "A DW_EH_PE_datarel .eh_frame value needs a GOT base that could not be determined; that value is unresolved.";

it.each([
  ["elf64 little-endian", 64, true],
  ["elf32 big-endian", 32, false],
] as const)(
  "reads DT_PLTGOT through the single PT_DYNAMIC header (%s)",
  async (_label, bits, little) => {
    const report = await parse(
      elfUnwindFixture({
        bits,
        little,
        header: "match",
        datarel: "dynamic",
        dynamicPrograms: 1,
        dynamicSection: false,
      }),
    );
    expect(report.ranges.map((range) => range.start)).toEqual([
      address(UNWIND_FN_A),
      address(UNWIND_FN_B),
    ]);
    expect(report.coverage.status).toBe("complete");
    expect(report.limitations).toContain(
      "DW_EH_PE_datarel .eh_frame values were resolved against the GOT base from DT_PLTGOT.",
    );
  },
);

it.each([
  ["repeated PT_DYNAMIC headers", { dynamicPrograms: 2 }],
  ["repeated SHT_DYNAMIC sections", { duplicate: ".dynamic" }],
] as const)(
  "keeps the GOT unknown when %s leave the dynamic table ambiguous",
  async (_label, options) => {
    const report = await parse(
      elfUnwindFixture({ header: "match", datarel: "dynamic", ...options }),
    );
    expect(report.ranges.map((range) => range.start)).not.toContain(
      address(UNWIND_FN_A),
    );
    expect(report.coverage.status).toBe("partial");
    expect(report.limitations).toContain(GOT_UNKNOWN);
  },
);

it("keeps the GOT unknown when repeated allocated .got.plt sections disagree", async () => {
  const report = await parse(
    elfUnwindFixture({
      header: "match",
      datarel: "got",
      duplicate: ".got.plt",
    }),
  );
  expect(report.ranges.map((range) => range.start)).not.toContain(
    address(UNWIND_FN_A),
  );
  expect(report.coverage.status).toBe("partial");
  expect(report.limitations).toContain(GOT_UNKNOWN);
});

it("keeps the GOT unknown when compressed dynamic storage resembles decoded entries", async () => {
  const bytes = elfUnwindFixture({ header: "match", datarel: "dynamic" });
  const section = findSection(bytes, ".dynamic");
  bytes.writeBigUInt64LE(0x800n, section.headerOffset + 8);
  const report = await parse(bytes);
  expect(report.ranges.map((range) => range.start)).not.toContain(
    address(UNWIND_FN_A),
  );
  expect(report.coverage.status).toBe("partial");
  expect(report.limitations).toContain(
    "A DW_EH_PE_datarel .eh_frame value needs a GOT base that could not be determined; that value is unresolved.",
  );
});

const DT_NULL = 0;
const DT_PLTGOT = 3;
const DT_DEBUG = 21;
const OTHER_GOT_VA = UNWIND_GOT_VA + 0x1000;

it.each([
  [
    "a second DT_PLTGOT names another base",
    [
      [DT_PLTGOT, UNWIND_GOT_VA],
      [DT_PLTGOT, OTHER_GOT_VA],
      [DT_NULL, 0],
    ],
  ],
  [
    "the table has no DT_NULL terminator",
    [
      [DT_PLTGOT, UNWIND_GOT_VA],
      [DT_DEBUG, 0],
    ],
  ],
  [
    "the scan bound ends before DT_NULL",
    [
      [DT_PLTGOT, UNWIND_GOT_VA],
      ...Array.from({ length: 4096 }, () => [DT_DEBUG, 0] as const),
      [DT_PLTGOT, OTHER_GOT_VA],
      [DT_NULL, 0],
    ],
  ],
] as const)("keeps the GOT unknown when %s", async (_label, dynamicEntries) => {
  const report = await parse(
    elfUnwindFixture({ header: "match", datarel: "dynamic", dynamicEntries }),
  );
  const starts = report.ranges.map((range) => range.start);
  expect(starts).not.toContain(address(UNWIND_FN_A));
  expect(starts).toContain(address(UNWIND_FN_B));
  expect(report.coverage.status).toBe("partial");
  expect(report.limitations).toContain(GOT_UNKNOWN);
});

it("keeps the GOT unknown when PT_DYNAMIC lies outside the file, even with a .got.plt section", async () => {
  const bytes = elfUnwindFixture({
    header: "match",
    datarel: "dynamic",
    gotPlt: true,
    dynamicPrograms: 1,
    dynamicSection: false,
  });
  bytes.writeBigUInt64LE(BigInt(bytes.length), bytes.length - 56 + 8);
  const report = await parse(bytes);
  expect(report.ranges.map((range) => range.start)).not.toContain(
    address(UNWIND_FN_A),
  );
  expect(report.coverage.status).toBe("partial");
  expect(report.limitations).toContain(GOT_UNKNOWN);
});

it.each([
  [
    "a repeated DT_PLTGOT names the same base",
    [
      [DT_PLTGOT, UNWIND_GOT_VA],
      [DT_PLTGOT, UNWIND_GOT_VA],
      [DT_NULL, 0],
    ],
  ],
  [
    "a conflicting DT_PLTGOT follows DT_NULL",
    [
      [DT_PLTGOT, UNWIND_GOT_VA],
      [DT_NULL, 0],
      [DT_PLTGOT, OTHER_GOT_VA],
    ],
  ],
] as const)(
  "resolves the GOT from DT_PLTGOT when %s",
  async (_label, dynamicEntries) => {
    const report = await parse(
      elfUnwindFixture({ header: "match", datarel: "dynamic", dynamicEntries }),
    );
    expect(report.ranges.map((range) => range.start)).toEqual([
      address(UNWIND_FN_A),
      address(UNWIND_FN_B),
    ]);
    expect(report.coverage.status).toBe("complete");
    expect(report.limitations).toContain(
      "DW_EH_PE_datarel .eh_frame values were resolved against the GOT base from DT_PLTGOT.",
    );
  },
);

it("caps .eh_frame_hdr rows at the max_ranges budget and marks the comparison incomplete", async () => {
  const report = await parse(elfUnwindFixture({ header: "duplicate-row" }), {
    max_ranges: 2,
  });
  expect(report.ranges).toHaveLength(2);
  expect(report.eh_frame_hdr).toMatchObject({
    status: "incomplete",
    fde_count: 3,
    table_entries: 2,
  });
  expect(report.coverage).toMatchObject({
    status: "partial",
    eh_frame_hdr_agreement: "unavailable",
  });
  expect(report.limitations).toContain(
    ".eh_frame_hdr declares 3 FDEs, more than the max_ranges budget of 2; only 2 search-table rows were read and the table was not compared with the decoded FDEs.",
  );
});

it("bounds an overstated .eh_frame_hdr fde_count by the section bytes", async () => {
  const report = await parse(
    elfUnwindFixture({ header: "match", headerCount: 0x7fffffff }),
    { max_ranges: 65536 },
  );
  expect(report.ranges).toHaveLength(2);
  expect(report.eh_frame_hdr).toMatchObject({
    status: "incomplete",
    fde_count: 0x7fffffff,
    table_entries: 2,
  });
  expect(report.coverage.eh_frame_hdr_agreement).toBe("unavailable");
  expect(report.limitations).toContain(
    `.eh_frame_hdr declares ${String(0x7fffffff)} FDEs but its bytes hold at most 2 search-table rows; the table is truncated.`,
  );
});

it("reports an .eh_frame_hdr fde_count above 32 bits as undecoded, keeping the FDEs", async () => {
  const report = await parse(
    elfUnwindFixture({ header: "match", headerCount: 0x1_0000_0002n }),
  );
  expect(report.ranges).toHaveLength(2);
  expect(report.eh_frame_hdr).toMatchObject({
    status: "incomplete",
    fde_count: null,
    table_entries: 0,
  });
  expect(report.coverage.eh_frame_hdr_agreement).toBe("unavailable");
  expect(report.limitations).toContain(
    ".eh_frame_hdr FDE count does not fit in 32 bits.",
  );
});

it("keeps a header with an omitted search table complete with or without a count", async () => {
  for (const count of [null, 2]) {
    const bytes = elfUnwindFixture({
      header: "match",
      headerCount: count ?? "omit",
    });
    bytes[findSection(bytes, ".eh_frame_hdr").offset + 3] = 0xff;
    const report = await parse(bytes);
    expect(report.ranges).toHaveLength(2);
    expect(report.eh_frame_hdr).toMatchObject({
      status: "present",
      fde_count: count,
      table_entries: 0,
      fde_count_encoding: { raw: count === null ? 0xff : 0x03 },
      table_encoding: { raw: 0xff },
    });
    expect(report.coverage).toMatchObject({
      status: "complete",
      eh_frame_hdr_agreement: "unavailable",
    });
    expect(report.limitations).not.toContainEqual(
      expect.stringMatching(/search table.*indirect/iu),
    );
  }
});

it("reports a raw zero LSDA pointer as no LSDA, not the field address", async () => {
  const report = await parse(
    elfUnwindFixture({ header: "match", zeroLsda: true }),
  );
  expect(report.cies[1]?.lsda_encoding).toEqual({
    raw: 0x1b,
    name: "pcrel|sdata4",
  });
  expect(report.ranges[1]).toMatchObject({
    start: address(UNWIND_FN_B),
    lsda: null,
  });
  expect(report.coverage.status).toBe("complete");
});

it("skips an FDE with a raw zero initial location as a discarded entry", async () => {
  const report = await parse(
    elfUnwindFixture({ header: "match", discardedFde: true }),
  );
  expect(report.ranges.map((range) => range.start)).toEqual([
    address(UNWIND_FN_A),
    address(UNWIND_FN_B),
  ]);
  expect(report.coverage).toMatchObject({
    status: "complete",
    total_ranges: 2,
    examined_records: 5,
    eh_frame_hdr_agreement: "agree",
  });
  expect(report.limitations).toContain(
    "1 FDE has a zero initial location and was skipped as a discarded entry.",
  );
});

it("skips relocatable-object FDEs whose initial locations are unrelocated", async () => {
  const relocatable = (addend: number): Buffer => {
    const cie = Buffer.from([
      0x14, 0, 0, 0, 0, 0, 0, 0, 1, 0x7a, 0x52, 0, 1, 0x7c, 8, 1, 0x1b, 0x0c, 4,
      4, 0x88, 1, 0, 0,
    ]);
    const fde = Buffer.from([
      0x10, 0, 0, 0, 0x1c, 0, 0, 0, 0, 0, 0, 0, 0x10, 0, 0, 0, 0, 0, 0, 0,
    ]);
    fde.writeUInt32LE(addend, 8);
    const symtab = Buffer.alloc(32);
    symtab.writeUInt8(0x03, 16 + 12);
    symtab.writeUInt16LE(1, 16 + 14);
    const rel = Buffer.alloc(8);
    rel.writeUInt32LE(cie.length + 8, 0);
    rel.writeUInt32LE((1 << 8) | 2, 4);
    const bytes = elfSectionTableFixture(
      [
        { name: ".text", type: 1, flags: 6, align: 16, body: Buffer.alloc(64) },
        {
          name: ".eh_frame",
          type: 1,
          flags: 2,
          align: 4,
          body: Buffer.concat([cie, fde, Buffer.alloc(4)]),
        },
        { name: ".rel.eh_frame", type: 9, align: 4, body: rel },
        { name: ".symtab", type: 2, align: 4, body: symtab },
        { name: ".strtab", type: 3, body: Buffer.alloc(1) },
      ],
      { bits: 32, little: true, type: 1, machine: 3 },
    );
    for (const [index, link, info, entrySize] of [
      [3, 4, 2, 8],
      [4, 5, 2, 16],
    ] as const) {
      bytes.writeUInt32LE(link, 52 + index * 40 + 24);
      bytes.writeUInt32LE(info, 52 + index * 40 + 28);
      bytes.writeUInt32LE(entrySize, 52 + index * 40 + 36);
    }
    return bytes;
  };
  for (const addend of [0x30, 0]) {
    const report = await parse(relocatable(addend));
    expect(report.type_name).toBe("relocatable");
    expect(report.ranges).toEqual([]);
    expect(report.coverage).toMatchObject({
      status: "partial",
      total_ranges: 0,
      examined_records: 2,
    });
    expect(report.limitations).toContain(
      "1 FDE in this relocatable object has an unrelocated initial location; its function start is unknown and it was skipped.",
    );
  }
  const linked = relocatable(0x30);
  linked.writeUInt16LE(3, 16); // ET_DYN
  expect((await parse(linked)).ranges).toMatchObject([
    { start: "0x50", end: "0x60" },
  ]);
});

it("does not claim PT_GNU_EH_FRAME was ignored when it supplied the header", async () => {
  const report = await parse(
    elfUnwindSectionlessFixture({ sections: ".eh_frame" }),
  );
  expect(report.eh_frame).toMatchObject({
    status: "present",
    source: "section",
  });
  expect(report.eh_frame_hdr.status).toBe("present");
  expect(report.coverage.eh_frame_hdr_agreement).toBe("agree");
  expect(
    report.limitations.some((text) => text.includes("PT_GNU_EH_FRAME was")),
  ).toBe(false);
  expect(report.limitations.some((text) => text.includes("ignored"))).toBe(
    false,
  );
});

it("notes an ignored PT_GNU_EH_FRAME only when a .eh_frame_hdr section overrides different bytes", async () => {
  const report = await parse(
    elfUnwindSectionlessFixture({ sections: ".eh_frame_hdr" }),
  );
  expect(report.eh_frame_hdr.status).toBe("present");
  expect(report.coverage.eh_frame_hdr_agreement).toBe("agree");
  expect(report.limitations).toContain(
    "PT_GNU_EH_FRAME names different bytes than the .eh_frame_hdr section; it was ignored because the section is present.",
  );
});

it("uses the load mapping for a non-allocated unwind header", async () => {
  const bytes = elfUnwindSectionlessFixture({ sections: ".eh_frame_hdr" });
  const { headerOffset } = findSection(bytes, ".eh_frame_hdr");
  bytes.writeBigUInt64LE(0n, headerOffset + 8);
  bytes.writeBigUInt64LE(0n, headerOffset + 16);
  const report = await parse(bytes);
  expect(report.coverage).toMatchObject({
    status: "complete",
    eh_frame_hdr_agreement: "agree",
  });
});

it("translates and places addresses only through SHF_ALLOC sections", async () => {
  const report = await parse(
    elfUnwindSectionlessFixture({
      sections: ".eh_frame",
      nonAllocOverlay: true,
    }),
  );
  expect(report.eh_frame).toMatchObject({
    status: "present",
    source: "section",
  });
  expect(report.eh_frame_hdr.status).toBe("present");
  expect(report.ranges).toHaveLength(1);
  expect(report.ranges[0]).toMatchObject({
    start: address(UNWIND_FN_A),
    section: null,
  });
  expect(report.coverage).toMatchObject({
    status: "complete",
    eh_frame_hdr_agreement: "agree",
  });
});

it("does not decode FDEs against a CIE with an unrecognized augmentation letter", async () => {
  const report = await parse(
    elfUnwindFixture({ header: "match", unknownAugmentation: true }),
  );
  expect(report.cies.map((cie) => cie.augmentation.text)).toEqual(["zPLRB"]);
  expect(report.ranges.map((range) => range.start)).toEqual([
    address(UNWIND_FN_B),
  ]);
  expect(report.coverage.status).toBe("partial");
  expect(report.limitations).toEqual(
    expect.arrayContaining([
      "A CIE augmentation has an unrecognized letter, so its pointer encodings cannot be trusted; that CIE was not decoded.",
      "1 FDE uses a CIE with an unrecognized augmentation letter and was not decoded.",
    ]),
  );
});

it("decodes FDEs against a CIE with the AArch64 MTE tagged-frame letter", async () => {
  const report = await parse(
    elfUnwindFixture({ header: "match", machine: 183, mteTaggedFrame: true }),
  );
  expect(report.cies.map((cie) => cie.augmentation.text)).toEqual([
    "zRSG",
    "zPLRB",
  ]);
  expect(report.ranges.map((range) => range.start)).toEqual([
    address(UNWIND_FN_A),
    address(UNWIND_FN_B),
  ]);
  expect(report.coverage).toMatchObject({
    status: "complete",
    eh_frame_hdr_agreement: "agree",
  });
  expect(report.limitations).not.toContain(
    "A CIE augmentation has an unrecognized letter, so its pointer encodings cannot be trusted; that CIE was not decoded.",
  );
});

it.each([32, 64] as const)(
  "wraps an unsigned pcrel ELF%i initial location at the address width",
  async (bits) => {
    const report = await parse(
      elfUnwindFixture({ bits, header: "match", unsignedPcrel: {} }),
    );
    expect(report.ranges[0]).toMatchObject({
      start: address(UNWIND_FN_A),
      end: address(UNWIND_FN_A + UNWIND_FN_A_SIZE),
    });
    expect(report.coverage.eh_frame_hdr_agreement).toBe("agree");
  },
);

it("wraps an ELF32 FDE end that overflows the address space", async () => {
  const report = await parse(
    elfUnwindFixture({
      bits: 32,
      header: "match",
      unsignedPcrel: { size: 0xffffff00 },
    }),
  );
  expect(report.ranges[0]).toMatchObject({
    start: address(UNWIND_FN_A),
    end: address((UNWIND_FN_A + 0xffffff00) % 2 ** 32),
    size: String(0xffffff00),
  });
});

it("scans and decodes a symbol name shared by many symbols once, only for FDE starts", async () => {
  const bytes = elfUnwindFixture({
    header: "match",
    sharedName: { symbols: 4096, bytes: 60000 },
  });
  stringTable.observed.length = 0;
  stringTable.decoded.length = 0;
  const report = await parse(bytes, { limit: 1 });
  expect(report.ranges).toHaveLength(1);
  expect(report.ranges[0]?.symbol?.text).toBe("n".repeat(60000));
  expect(report.coverage).toMatchObject({
    total_ranges: 2,
    ranges_with_symbols: 2,
  });
  const shared = (lengths: readonly number[]) =>
    lengths.filter((length) => length === 60000).length;
  expect(shared(stringTable.observed)).toBe(1);
  expect(shared(stringTable.decoded)).toBe(1);
});

it("skips an FDE whose initial location is indirect instead of reporting the pointer slot", async () => {
  const report = await parse(
    elfUnwindFixture({ header: "match", indirectStart: true }),
  );
  expect(report.ranges.map((range) => range.start)).toEqual([
    address(UNWIND_FN_B),
  ]);
  expect(report.coverage.status).toBe("partial");
  expect(report.limitations).toEqual(
    expect.arrayContaining([
      "1 FDE has an indirect initial location that was not dereferenced; its function start is unknown and it was skipped.",
      "Indirect EH pointers were not dereferenced.",
    ]),
  );
});

it("does not locate .eh_frame through an indirect .eh_frame_hdr eh_frame_ptr", async () => {
  const bytes = elfUnwindSectionlessFixture();
  bytes[Number(bytes.readBigUInt64LE(64 + 56 + 8)) + 1] = 0x9b;
  const report = await parse(bytes);
  expect(report.eh_frame.status).toBe("unknown");
  expect(report.ranges).toEqual([]);
  expect(report.eh_frame_hdr).toMatchObject({
    status: "incomplete",
    eh_frame_pointer: null,
  });
  expect(report.coverage.status).toBe("partial");
  expect(report.limitations).toContain(
    "The .eh_frame_hdr eh_frame_ptr is indirect and was not dereferenced, so it does not locate .eh_frame.",
  );
});

it("stops a header-located .eh_frame without a search table at a CIE with an unrecognized augmentation", async () => {
  const report = await parse(
    elfUnwindSectionlessFixture({
      unterminated: "rejected-cie",
      emptyTable: true,
    }),
  );
  expect(report.ranges.map((range) => range.start)).toEqual([
    address(UNWIND_FN_A),
  ]);
  expect(report.coverage).toMatchObject({
    status: "partial",
    total_ranges: 1,
    examined_records: 3,
  });
  expect(report.limitations).toEqual(
    expect.arrayContaining([
      "A CIE augmentation has an unrecognized letter, so its pointer encodings cannot be trusted; that CIE was not decoded.",
      "The .eh_frame located only through the .eh_frame_hdr eh_frame_ptr has no section bounds or usable search table, so decoding stopped at the first record that failed to decode.",
    ]),
  );
});

it("reports coverage incomplete when a duplicate PT_GNU_EH_FRAME is ignored", async () => {
  const report = await parse(
    elfUnwindSectionlessFixture({ duplicateProgramHeader: true }),
  );
  expect(report.ranges.map((range) => range.start)).toEqual([
    address(UNWIND_FN_A),
  ]);
  expect(report.coverage.status).toBe("partial");
  expect(report.limitations).toContain(
    "Multiple PT_GNU_EH_FRAME program headers were declared; only the first was decoded.",
  );
});

it("bounds the symbol-name text decoded for one page by its own allowance", async () => {
  const bytes = elfUnwindFixture({ header: "absent", suffixNames: 300 });
  const page = await parse(bytes, { limit: 200 });
  expect(page.ranges).toHaveLength(200);
  expect(page.ranges[2]).toMatchObject({
    start: address(UNWIND_SUFFIX_VA),
    symbol: { text: "s".repeat(65535) },
  });
  await expect(parse(bytes, { limit: 300 })).rejects.toThrow(
    expect.objectContaining({
      failure: expect.objectContaining({
        kind: "limit",
        limit: { name: "symbol_name_text_bytes", maximum: 16 * 1024 * 1024 },
      }),
    }),
  );
  const raised = await parse(bytes, {
    limit: 300,
    max_text_bytes: 20 * 1024 * 1024,
  });
  expect(raised.ranges).toHaveLength(300);
  await expect(
    parse(elfUnwindFixture(), { max_text_bytes: 1 }),
  ).rejects.toThrow(
    expect.objectContaining({
      failure: expect.objectContaining({
        kind: "limit",
        limit: { name: "symbol_name_text_bytes", maximum: 1 },
      }),
    }),
  );
});

it("reads only the selected symbol name when adjacent ranges share string bytes", async () => {
  const bytes = elfUnwindFixture({ header: "absent", suffixNames: 2 });
  const { offset } = findSection(bytes, ".strtab");
  const reads: { offset: number; length: number }[] = [];
  stringTable.observed.length = 0;
  const page = { offset: 2, limit: 1 };
  const report = await parse(bytes, page, async (at, length) => {
    if (at === offset + 1 || at === offset + 2)
      reads.push({ offset: at, length });
    return bytes.subarray(at, at + length);
  });
  expect(report.ranges).toMatchObject([
    {
      index: 2,
      start: address(UNWIND_SUFFIX_VA),
      size: "4",
      symbol: { text: "s".repeat(65535), trust: "untrusted" },
    },
  ]);
  expect(reads.filter(({ length }) => length < 65536)).toEqual([
    { offset: offset + 1, length: 65535 },
  ]);
  expect(stringTable.observed.filter((length) => length >= 65534)).toEqual([
    65535,
  ]);
});

it("refills a symbol window that ends before a different name's terminator", async () => {
  const fixture = elfUnwindFixture({ header: "absent", suffixNames: 2 });
  const { headerOffset } = findSection(fixture, ".strtab");
  const { offset: symbols } = findSection(fixture, ".symtab");
  const first = "a".repeat(32768);
  const second = "b".repeat(32768);
  const strings = Buffer.from(`\0${first}\0${second}\0`, "latin1");
  const bytes = Buffer.concat([fixture, strings]);
  bytes.writeBigUInt64LE(BigInt(fixture.length), headerOffset + 24);
  bytes.writeBigUInt64LE(BigInt(strings.length), headerOffset + 32);
  bytes.writeUInt32LE(first.length + 2, symbols + 48);
  const report = await parse(bytes, { offset: 2, limit: 2 });
  expect(report.ranges.map(({ symbol }) => symbol?.text)).toEqual([
    first,
    second,
  ]);
  expect(report.coverage.ranges_with_symbols).toBe(2);
});

it("completes a CIE whose fields follow a NUL at the read window boundary", async () => {
  const bytes = elfUnwindFixture({ header: "match", longAugmentation: 65522 });
  const report = await parse(bytes);
  expect(report.ranges.map(({ start }) => start)).toEqual([
    address(UNWIND_FN_A),
    address(UNWIND_FN_B),
  ]);
  expect(report.coverage).toMatchObject({
    status: "complete",
    total_ranges: 2,
  });
  expect(report.cies[0]).toMatchObject({
    code_alignment: 1,
    data_alignment: -4,
    return_address_register: 16,
    signal_frame: true,
  });
});

it("reads a long CIE augmentation as one byte slice instead of building it per character", async () => {
  const letters = 1 << 20;
  const bytes = elfUnwindFixture({
    header: "match",
    longAugmentation: letters,
  });
  const fromCharCode = vi.spyOn(String, "fromCharCode");
  try {
    const report = await parse(bytes, { limit: 1 });
    expect(report.cies[0]).toMatchObject({
      augmentation: { text: `zRS${"S".repeat(letters)}` },
      signal_frame: true,
    });
    expect(report.coverage.status).toBe("complete");
    expect(fromCharCode.mock.calls.length).toBeLessThan(1000);
  } finally {
    fromCharCode.mockRestore();
  }
});

it("does not compare or bound by an .eh_frame_hdr search table with an indirect encoding", async () => {
  const bytes = elfUnwindFixture({ header: "match" });
  bytes[findSection(bytes, ".eh_frame_hdr").offset + 3] = 0xbb;
  const report = await parse(bytes);
  expect(report.ranges.map((range) => range.start)).toEqual([
    address(UNWIND_FN_A),
    address(UNWIND_FN_B),
  ]);
  expect(report.eh_frame_hdr).toMatchObject({
    status: "incomplete",
    table_entries: 0,
    fde_count: 2,
  });
  expect(report.coverage).toMatchObject({
    status: "partial",
    eh_frame_hdr_agreement: "unavailable",
  });
  expect(report.limitations).toContain(
    "The .eh_frame_hdr search table uses an indirect encoding that was not dereferenced; it was not compared with the decoded FDEs.",
  );

  const sectionless = elfUnwindSectionlessFixture({
    unterminated: "decodable",
  });
  sectionless[Number(sectionless.readBigUInt64LE(64 + 56 + 8)) + 3] = 0xbb;
  const unbounded = await parse(sectionless);
  expect(unbounded.coverage.status).toBe("partial");
  expect(unbounded.limitations).not.toContain(
    "The .eh_frame located only through the .eh_frame_hdr eh_frame_ptr has no section bounds and no terminator after the last FDE its search table names; bytes after that FDE were not decoded.",
  );
});

it("leaves a non-zero indirect .eh_frame_hdr FDE count unresolved", async () => {
  const bytes = elfUnwindFixture({ header: "match" });
  bytes[findSection(bytes, ".eh_frame_hdr").offset + 2] = 0x83;
  const report = await parse(bytes);
  expect(report.ranges).toHaveLength(2);
  expect(report.eh_frame_hdr).toMatchObject({
    status: "incomplete",
    fde_count: null,
    table_entries: 0,
  });
  expect(report.coverage).toMatchObject({
    status: "partial",
    eh_frame_hdr_agreement: "unavailable",
  });
  expect(report.limitations).toContain(
    "The .eh_frame_hdr FDE count uses an indirect encoding that was not dereferenced, so the count and search table are unknown.",
  );
});

it("names a range from an STT_GNU_IFUNC resolver symbol at its exact start", async () => {
  const report = await parse(
    elfUnwindFixture({ header: "match", ifunc: true }),
  );
  expect(report.ranges[0]).toMatchObject({
    start: address(UNWIND_FN_A),
    symbol: { text: "alpha" },
  });
  expect(report.coverage.ranges_with_symbols).toBe(1);
  expect(report.limitations).toContain(
    "A symbol name from an STT_GNU_IFUNC symbol names the resolver that starts at that address, not the implementation it selects at run time.",
  );
});

it("names an ARM Thumb range from a function symbol whose value sets bit 0", async () => {
  for (const variant of [
    { symbolSource: "symtab" },
    { symbolSource: "dynsym" },
    { ifunc: true },
  ] as const) {
    const report = await parse(
      elfUnwindFixture({
        bits: 32,
        machine: 40,
        header: "match",
        thumb: true,
        ...variant,
      }),
    );
    expect(report.ranges[0]).toMatchObject({
      start: address(UNWIND_FN_A),
      symbol: { text: "alpha" },
    });
  }
  const x86 = await parse(
    elfUnwindFixture({ bits: 32, machine: 3, header: "match", thumb: true }),
  );
  expect(x86.ranges[0]?.symbol?.text).toBe("$t");
});

it("excludes load mappings whose file size exceeds memory size", async () => {
  const bytes = elfUnwindSectionlessFixture();
  const phoff = Number(bytes.readBigUInt64LE(32));
  bytes.writeBigUInt64LE(0n, phoff + 40);
  const report = await parse(bytes);
  expect(report.coverage.status).toBe("partial");
  expect(report.limitations).toContain(
    "An invalid PT_LOAD mapping was excluded from unwind address resolution.",
  );
});

it("compares the header pointer with a nonallocated frame's mapped address", async () => {
  const bytes = elfUnwindSectionlessFixture({ sections: ".eh_frame_hdr" });
  const section = findSection(bytes, ".eh_frame");
  bytes.writeBigUInt64LE(0n, section.headerOffset + 8);
  bytes.writeBigUInt64LE(0n, section.headerOffset + 16);
  expect((await parse(bytes)).coverage.eh_frame_hdr_agreement).toBe("agree");
});
