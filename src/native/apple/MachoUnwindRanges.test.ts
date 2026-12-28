import { describe, expect, it } from "vitest";

import { CPU } from "../../artifacts/apple/MachoImage.fixture.js";
import { bufferByteSource } from "../../domain/byteSource.js";
import {
  BinaryFormatFailure,
  BinaryReader,
  BinaryResourceFailure,
} from "../../domain/binaryContainer.js";
import {
  MACHO_UNWIND_LIMITATIONS as TEXT,
  inspectMachoUnwindRangesInputSchema,
  machoUnwindRangesSchema,
  type MachoUnwindRanges,
} from "../../domain/native/machoUnwindRanges.js";
import type { StableArtifactHandle } from "../../resources/index.js";
import { machoFunctionStartsUniversal } from "./MachoFunctionStarts.fixture.js";
import {
  ARM64_UNWIND,
  MACHO_UNWIND_SECTION_OFFSET,
  X64_UNWIND,
  arm64UnwindImage,
  machoUnwindImage,
  unwindInfoSection,
  x64UnwindImage,
  type UnwindFixturePage,
  type UnwindInfoFixture,
} from "./MachoUnwindRanges.fixture.js";
import { readUnwindInfoHeader } from "./MachoUnwindInfo.js";
import { parseMachoUnwindRangesFromHandle } from "./MachoUnwindRanges.js";
import { markOverlaps } from "./MachoUnwindTable.js";

const SHA = "a".repeat(64);

const parse = async (
  bytes: Buffer,
  raw: Readonly<Record<string, unknown>> = {},
  signal?: AbortSignal,
): Promise<MachoUnwindRanges> => {
  const input = inspectMachoUnwindRangesInputSchema.parse({
    path: "/artifacts/program",
    ...raw,
  });
  const source = bufferByteSource(bytes);
  const handle: StableArtifactHandle = {
    sha256: SHA,
    size: source.size,
    prefix: source.prefix,
    readRange: source.readRange,
  };
  return machoUnwindRangesSchema.parse(
    await parseMachoUnwindRangesFromHandle(
      handle,
      { path: input.path, sha256: SHA, bytes: bytes.length },
      input,
      signal,
    ),
  );
};

const parseFixture = (
  fixture: UnwindInfoFixture,
  raw: Readonly<Record<string, unknown>> = {},
) => parse(machoUnwindImage(unwindInfoSection(fixture)), raw);

const patched = (
  fixture: UnwindInfoFixture,
  patch: (section: Buffer) => void,
): Buffer => {
  const section = unwindInfoSection(fixture);
  patch(section);
  return machoUnwindImage(section);
};

const refusal = async (image: Buffer, raw = {}): Promise<unknown> => {
  try {
    await parse(image, raw);
  } catch (error) {
    return error;
  }
  throw new Error("Expected the unwind table to be refused");
};

const frame = 0x04000000;
const simplePages: readonly UnwindFixturePage[] = [
  {
    functions: [
      [0x1000, frame],
      [0x1040, frame],
    ],
  },
  { functions: [[0x1100, frame]] },
];

describe("Mach-O unwind ranges", () => {
  it("lists arm64 ranges from compressed and regular pages", async () => {
    const report = await parse(arm64UnwindImage());
    expect(report).toMatchObject({
      architecture: "arm64",
      image_base: "0x100000000",
      unwind_info: {
        status: "present",
        address: "0x100002000",
        file_offset: MACHO_UNWIND_SECTION_OFFSET,
        version: 1,
        common_encodings: { section_offset: 28, count: 2, values: null },
        personalities: {
          section_offset: 36,
          count: 1,
          pointer_offsets: ["0x3f00"],
        },
        index: { section_offset: 40, count: 3 },
      },
      eh_frame: { address: "0x100003000", size: 0x100 },
      coverage: {
        status: "complete",
        total_functions: 6,
        function_continuations: 1,
        dwarf_functions: 1,
        lsda_functions: 1,
        total_pages: 2,
        total_lsda_entries: 1,
      },
      page: { returned: 6, total: 6, next_offset: null },
      pages: [],
    });
    expect(
      report.functions.map((entry) => [
        entry.function_offset,
        entry.address,
        entry.derived_length,
        entry.encoding,
        entry.mode,
      ]),
    ).toEqual([
      ["0x1000", "0x100001000", 0x40, "0x4000000", "frame"],
      ["0x1040", "0x100001040", 0x80, "0x54000000", "frame"],
      ["0x10c0", "0x1000010c0", 0x40, "0x2001000", "frameless"],
      ["0x1100", "0x100001100", 0x80, "0x3000040", "dwarf"],
      ["0x1180", "0x100001180", 0x40, "0x84000001", "frame"],
      ["0x11c0", "0x1000011c0", 0x40, "0x0", "none"],
    ]);
    expect(report.functions[1]).toMatchObject({
      page_index: 0,
      function_start: true,
      personality: { index: 1, pointer_offset: "0x3f00" },
      has_lsda: true,
      lsda_offset: "0x3800",
      dwarf_fde_offset: null,
    });
    expect(report.functions[3]).toMatchObject({
      page_index: 1,
      dwarf_fde_offset: "0x40",
      personality: null,
      lsda_offset: null,
    });
    expect(report.functions[4]?.function_start).toBe(false);
  });

  it("decodes x86_64 modes and keeps a DWARF entry's LSDA", async () => {
    const report = await parse(x64UnwindImage());
    expect(report.coverage).toMatchObject({
      status: "complete",
      lsda_functions: 2,
      unmatched_lsda_entries: 0,
    });
    expect(report.functions.map((entry) => entry.mode)).toEqual([
      "rbp_frame",
      "stack_immediate",
      "stack_indirect",
      "dwarf",
    ]);
    expect(report.functions[0]).toMatchObject({
      personality: { index: 2, pointer_offset: "0x3f08" },
      lsda_offset: "0x3800",
    });
    expect(report.functions[3]).toMatchObject({
      has_lsda: false,
      lsda_offset: "0x3820",
      dwarf_fde_offset: "0x18",
      derived_length: 0x40,
      issues: [],
    });
  });

  it("pages the first-level index with its sentinel and common encodings", async () => {
    const report = await parse(arm64UnwindImage(), { kind: "pages" });
    expect(report.functions).toEqual([]);
    expect(report.page).toMatchObject({ total: 3, returned: 3 });
    expect(report.unwind_info.common_encodings?.values).toEqual([
      "0x4000000",
      "0x54000000",
    ]);
    expect(report.pages).toMatchObject([
      {
        kind: "compressed",
        raw_kind: 3,
        function_offset: "0x1000",
        first_function_index: 0,
        function_count: 3,
        page_encoding_count: 1,
        lsda_count: 1,
      },
      {
        kind: "regular",
        raw_kind: 2,
        function_offset: "0x1100",
        first_function_index: 3,
        function_count: 3,
        page_encoding_count: 0,
        lsda_count: 0,
      },
      {
        kind: "sentinel",
        raw_kind: null,
        function_offset: "0x1200",
        second_level_section_offset: 0,
        first_function_index: null,
        function_count: 0,
      },
    ]);
  });

  it("filters and pages without changing the counts", async () => {
    const all = await parse(arm64UnwindImage());
    for (const [kind, indexes] of [
      ["dwarf", [3]],
      ["lsda", [1]],
      ["issues", []],
    ] as const) {
      const selected = await parse(arm64UnwindImage(), { kind });
      expect(selected.functions.map((entry) => entry.index)).toEqual(indexes);
      expect(selected.page.total).toBe(indexes.length);
      expect(selected.coverage).toEqual(all.coverage);
    }
    const middle = await parse(arm64UnwindImage(), { offset: 2, limit: 2 });
    expect(middle.functions).toEqual(all.functions.slice(2, 4));
    expect(middle.page).toMatchObject({ total: 6, next_offset: 4 });
    const counts = await parse(arm64UnwindImage(), { limit: 0 });
    expect(counts.functions).toEqual([]);
    expect(counts.page).toMatchObject({ returned: 0, next_offset: 0 });
    const past = await parse(arm64UnwindImage(), { offset: 6 });
    expect(past.page).toMatchObject({ returned: 0, next_offset: null });
  });

  it("reads the selected slice of a universal file", async () => {
    const universal = machoFunctionStartsUniversal(
      arm64UnwindImage(),
      x64UnwindImage(),
    );
    const report = await parse(universal, { architecture: "x86_64" });
    expect(report.architecture).toBe("x86_64");
    expect(report.coverage.total_functions).toBe(
      X64_UNWIND.pages[0].functions.length,
    );
    const slice = report.selected_slice?.offset ?? 0;
    expect(slice).toBeGreaterThan(0);
    expect(report.unwind_info.file_offset).toBe(
      slice + MACHO_UNWIND_SECTION_OFFSET,
    );
  });

  it("separates an absent table, an unsupported architecture and a dSYM", async () => {
    const absent = await parse(arm64UnwindImage({ sectionName: "__const" }));
    expect(absent.unwind_info.status).toBe("absent");
    expect(absent.coverage.status).toBe("complete");
    expect(absent.limitations).toEqual([TEXT.absent]);
    for (const cpu of [CPU.i386, { type: 0x0200000c, subtype: 1 }]) {
      const report = await parse(arm64UnwindImage({ cpu }));
      expect(report.unwind_info).toMatchObject({
        status: "unsupported_architecture",
        version: null,
      });
      expect(report.coverage).toMatchObject({
        status: "partial",
        total_functions: 0,
      });
    }
    const companion = await parse(arm64UnwindImage({ textFileBytes: 0 }));
    expect(companion.unwind_info).toMatchObject({
      status: "no_file_bytes",
      file_offset: null,
    });
    expect(companion.coverage.status).toBe("partial");
  });

  it("decodes the first of several sections and says so", async () => {
    const report = await parse(arm64UnwindImage({ duplicate: true }));
    expect(report.coverage).toMatchObject({
      status: "partial",
      duplicate_sections: 1,
      total_functions: 6,
    });
    expect(report.limitations).toContain(TEXT.duplicateSections);
  });

  it("flags a header that is not mapped at the __TEXT address", async () => {
    const report = await parse(
      arm64UnwindImage({ textFileOffset: 0x1000, textFileBytes: 0x3000 }),
    );
    expect(report.coverage).toMatchObject({
      status: "partial",
      text_not_at_header: 1,
    });
  });
});

describe("Mach-O unwind issues", () => {
  it("reports a dwarf entry that claims an LSDA the table does not hold", async () => {
    const report = await parseFixture({
      pages: [
        {
          kind: "regular",
          functionOffset: 0x1000,
          functions: [
            [0x1000, 0x43000040],
            [0x1040, 0x03000080],
          ],
        },
      ],
      end: 0x1100,
    });
    expect(report.functions.map((entry) => entry.issues)).toEqual([
      ["lsda_missing"],
      [],
    ]);
    expect(report.coverage.status).toBe("partial");
  });

  it("flags unsorted, empty and out-of-page function offsets", async () => {
    const report = await parseFixture({
      pages: [
        {
          kind: "regular",
          functionOffset: 0x1000,
          functions: [
            [0x1040, frame],
            [0x1000, frame],
            [0x1080, frame],
            [0x1080, frame],
            [0x5000, frame],
          ],
        },
      ],
      end: 0x1100,
    });
    expect(
      report.functions.map((entry) => [entry.derived_length, entry.issues]),
    ).toEqual([
      [null, ["end_before_start"]],
      [0x80, ["unsorted"]],
      [0, ["empty_range"]],
      [0x3f80, []],
      [null, ["end_before_start", "outside_page", "out_of_text"]],
    ]);
    expect(report.coverage).toMatchObject({
      status: "partial",
      functions_with_issues: 4,
    });
  });

  it("keeps an entry whose encoding index names no encoding", async () => {
    const report = await parseFixture({
      pages: [{ functions: [[0x1000, frame]], encodingSlot: 9 }],
      end: 0x1100,
    });
    expect(report.functions).toMatchObject([
      {
        derived_length: 0x100,
        encoding: null,
        mode: null,
        has_lsda: null,
        issues: ["encoding_unresolved"],
      },
    ]);
  });

  it("flags encodings that disagree with the tables they name", async () => {
    const report = await parseFixture({
      personalities: [0x3f00],
      pages: [
        {
          functions: [
            [0x1000, 0x24000000],
            [0x1010, 0x44000000],
            [0x1020, 0x04000000],
            [0x1030, 0x03000100],
            [0x1040, 0x01000000],
          ],
          lsda: [
            [0x1020, 0x3800],
            [0x1028, 0x3808],
          ],
        },
      ],
      end: 0x1100,
    });
    expect(report.functions.map((entry) => entry.issues)).toEqual([
      ["personality_unresolved"],
      ["lsda_missing"],
      ["lsda_unflagged"],
      ["fde_outside_eh_frame"],
      ["mode_unknown"],
    ]);
    expect(report.functions[0]?.personality).toEqual({
      index: 2,
      pointer_offset: null,
    });
    expect(report.coverage).toMatchObject({
      total_lsda_entries: 2,
      unmatched_lsda_entries: 1,
      unsorted_lsda_entries: 0,
    });
  });

  it("counts LSDA entries that are out of order", async () => {
    const report = await parseFixture({
      ...ARM64_UNWIND,
      pages: [
        {
          functions: [
            [0x1000, 0x44000000],
            [0x1040, 0x44000000],
          ],
          lsda: [
            [0x1040, 0x3808],
            [0x1000, 0x3800],
          ],
        },
      ],
    });
    expect(report.coverage).toMatchObject({
      status: "partial",
      unsorted_lsda_entries: 1,
      unmatched_lsda_entries: 0,
    });
    expect(report.functions.map((entry) => entry.lsda_offset)).toEqual([
      "0x3800",
      "0x3808",
    ]);
  });

  it("keeps readable pages beside an unknown kind and a missing page", async () => {
    const report = await parseFixture(
      {
        pages: [
          { functions: [[0x1000, frame]], rawKind: 7, lsda: [[0x1000, 1]] },
          { functions: [[0x1100, frame]], missing: true },
          { functions: [[0x1200, frame]] },
        ],
        end: 0x1300,
      },
      { kind: "pages" },
    );
    expect(report.pages.map((page) => [page.kind, page.issues])).toEqual([
      ["unknown", ["unknown_kind"]],
      ["missing", ["missing_page"]],
      ["compressed", []],
      ["sentinel", []],
    ]);
    expect(report.pages[0]?.raw_kind).toBe(7);
    expect(report.pages[2]?.first_function_index).toBe(0);
    expect(report.coverage).toMatchObject({
      status: "partial",
      total_functions: 1,
      undecoded_pages: 2,
      pages_with_issues: 2,
      unmatched_lsda_entries: 1,
    });
  });

  it("flags out-of-order index entries and a sentinel that names a page", async () => {
    const image = patched(
      {
        pages: [
          { functions: [[0x1100, frame]] },
          { functions: [[0x1000, frame]] },
        ],
        end: 0x1200,
      },
      (section) => section.writeUInt32LE(0x40, 28 + 2 * 12 + 4),
    );
    const report = await parse(image, { kind: "pages" });
    expect(report.pages.map((page) => page.issues)).toEqual([
      [],
      ["out_of_order"],
      ["sentinel_has_page"],
    ]);
    const { functions } = await parse(image);
    expect(functions.map((entry) => entry.derived_length)).toEqual([
      null,
      0x200,
    ]);
  });

  it("flags pages that share bytes with each other or with the header arrays", async () => {
    const same = patched({ pages: simplePages, end: 0x1200 }, (section) =>
      section.writeUInt32LE(section.readUInt32LE(28 + 4), 28 + 12 + 4),
    );
    const report = await parse(same, { kind: "pages" });
    expect(report.pages.map((page) => page.issues)).toEqual([
      ["overlaps"],
      ["overlaps"],
      [],
    ]);
    expect(report.coverage.overlapping_header_arrays).toBe(0);

    const headers = patched(
      { common: [frame], pages: simplePages, end: 0x1200 },
      (section) => section.writeUInt32LE(24, 4),
    );
    expect((await parse(headers)).coverage.overlapping_header_arrays).toBe(1);
  });

  it("flags a page whose entry array covers its encodings", async () => {
    const report = await parseFixture(
      {
        pages: [
          {
            functions: [
              [0x1000, frame],
              [0x1040, frame],
            ],
            entryCount: 3,
          },
        ],
        end: 0x1200,
      },
      { kind: "pages" },
    );
    expect(report.pages[0]).toMatchObject({
      function_count: 3,
      issues: ["arrays_overlap"],
    });
    expect(report.coverage.total_functions).toBe(3);
  });
});

describe("Mach-O unwind refusals", () => {
  it.each([
    ["an unsupported version", 0, 2, "unsupported"],
    ["common encodings past the section", 8, 0x10000, "malformed"],
    ["personalities past the section", 16, 0x10000, "malformed"],
    ["an index past the section", 24, 0x10000, "malformed"],
    ["an index offset past the section", 20, 0xffffffff, "malformed"],
    ["an index with no sentinel", 24, 0, "malformed"],
    ["a page past the section", 28 + 4, 0x10000, "malformed"],
    ["an LSDA range that runs backwards", 28 + 8, 0xf000, "malformed"],
    ["an LSDA range that splits an entry", 28 + 8, 60, "malformed"],
  ])("refuses %s", async (_name, offset, value, kind) => {
    const failure = await refusal(
      patched({ pages: simplePages, end: 0x1200 }, (section) =>
        section.writeUInt32LE(value, offset),
      ),
    );
    expect(failure).toBeInstanceOf(BinaryFormatFailure);
    expect(failure).toMatchObject({ failure: { kind, format: "macho" } });
  });

  it.each([
    ["entry count", { entryCount: 0xffff }],
    ["entry offset", { entryPageOffset: 0xfff0 }],
    ["encoding count", { encodingsCount: 0xffff }],
  ])("refuses a page whose %s leaves the section", async (_name, page) => {
    const failure = await refusal(
      machoUnwindImage(
        unwindInfoSection({
          pages: [{ functions: [[0x1000, frame]], ...page }],
          end: 0x1200,
        }),
      ),
    );
    expect(failure).toMatchObject({ failure: { kind: "malformed" } });
  });

  it("refuses a section cut inside its header, its file or its segment", async () => {
    const short = await refusal(arm64UnwindImage({ sectionBytes: 20 }));
    expect(short).toMatchObject({
      failure: {
        kind: "truncated",
        extent: { availableBytes: 20, requiredBytes: 28 },
      },
    });
    const past = await refusal(arm64UnwindImage({ sectionBytes: 0x3000 }));
    expect(past).toMatchObject({
      failure: { kind: "truncated", field: "__unwind_info" },
    });
    const outside = await refusal(
      arm64UnwindImage({ textFileBytes: MACHO_UNWIND_SECTION_OFFSET }),
    );
    expect(outside).toMatchObject({
      failure: { kind: "malformed", field: "__unwind_info" },
    });
  });

  it("refuses a section placed outside its segment's virtual extent", async () => {
    expect(
      await refusal(arm64UnwindImage({ sectionAddressShift: 0x100000 })),
    ).toMatchObject({
      failure: { kind: "malformed", field: "__unwind_info" },
    });
  });

  it("refuses ciphertext instead of decoding it", async () => {
    expect(await refusal(arm64UnwindImage({ cryptid: 1 }))).toMatchObject({
      failure: { kind: "unsupported", undecodedContent: true },
    });
    const plain = await parse(arm64UnwindImage({ cryptid: 0 }));
    expect(plain.coverage.status).toBe("complete");
  });

  it("refuses encryption metadata it cannot resolve instead of reading the table", async () => {
    expect(
      await refusal(arm64UnwindImage({ cryptid: 0, cryptPad: 1 })),
    ).toMatchObject({
      failure: { kind: "malformed", field: "LC_ENCRYPTION_INFO" },
    });
  });

  it("states which header values the report leaves out", async () => {
    const wide = await parseFixture(
      {
        common: Array.from({ length: 300 }, () => frame),
        personalities: [0x3f00, 0x3f08, 0x3f10, 0x3f18, 0x3f20],
        pages: simplePages,
        end: 0x1200,
      },
      { kind: "pages" },
    );
    expect(wide.unwind_info.common_encodings).toMatchObject({ count: 300 });
    expect(wide.unwind_info.common_encodings?.values).toHaveLength(256);
    expect(wide.unwind_info.personalities).toMatchObject({ count: 5 });
    expect(wide.unwind_info.personalities?.pointer_offsets).toHaveLength(3);
    expect(wide.limitations).toEqual(
      expect.arrayContaining([
        expect.stringContaining("lists the first 256 of 300"),
        expect.stringContaining("lists the first 3 of 5"),
      ]),
    );
    const narrow = await parse(arm64UnwindImage(), { kind: "pages" });
    expect(narrow.limitations.join(" ")).not.toMatch(/lists the first/u);
  });

  it("measures the whole table before refusing max_entries", async () => {
    const required = 6 + 3 + 1;
    const failure = await refusal(arm64UnwindImage(), {
      max_entries: required - 1,
      limit: 1,
    });
    expect(failure).toBeInstanceOf(BinaryResourceFailure);
    expect(failure).toMatchObject({
      failure: { limit: { maximum: required - 1, required } },
    });
    const fits = await parse(arm64UnwindImage(), { max_entries: required });
    expect(fits.coverage.total_functions).toBe(6);
  });

  it("refuses an __unwind_info section above max_structure_bytes before reading it", async () => {
    const failure = await refusal(arm64UnwindImage({ sectionBytes: 512 }), {
      max_structure_bytes: 256,
    });
    expect(failure).toBeInstanceOf(BinaryResourceFailure);
    expect(failure).toMatchObject({
      failure: {
        limit: { name: "max_structure_bytes", maximum: 256, required: 512n },
      },
    });
    const fits = await parse(arm64UnwindImage(), { max_structure_bytes: 256 });
    expect(fits.coverage.total_functions).toBe(6);
  });

  it("stops on cancellation between batches of entries", async () => {
    const functions = Array.from(
      { length: 1500 },
      (_, index) => [0x1000 + index, frame] as const,
    );
    const image = machoUnwindImage(
      unwindInfoSection({
        pages: Array.from({ length: 4 }, () => ({
          kind: "regular" as const,
          functions,
        })),
        end: 0x1000 + functions.length,
      }),
    );
    const controller = new AbortController();
    const reason = new Error("caller stopped");
    const running = parse(image, {}, controller.signal);
    setImmediate(() => controller.abort(reason));
    await expect(running).rejects.toMatchObject({ cause: reason });
    const complete = await parse(image, { limit: 0 });
    expect(complete.coverage.total_functions).toBe(6000);
  });

  it("stops the header scan of a large first-level index on cancellation", async () => {
    const section = unwindInfoSection({
      pages: Array.from({ length: 4200 }, (_, index) => ({
        kind: "regular" as const,
        functionOffset: 0x1000 + index,
        functions: [[0x1000 + index, frame] as const],
      })),
      end: 0x1000 + 4200,
    });
    const reader = new BinaryReader(section, true, "macho");
    const controller = new AbortController();
    const reason = new Error("caller stopped");
    controller.abort(reason);
    await expect(
      readUnwindInfoHeader(reader, controller.signal),
    ).rejects.toMatchObject({ cause: reason });
    const header = await readUnwindInfoHeader(reader);
    expect(header.index.count).toBe(4201);
  });
});

describe("page overlap scan", () => {
  const pages = 20_000;
  const scan = async (abortAtTurn?: number) => {
    const section = unwindInfoSection({
      pages: [
        {
          kind: "regular",
          functionOffset: 0x1000,
          functions: [[0x1000, 0] as const],
        },
      ],
      end: 0x1001,
    });
    const header = await readUnwindInfoHeader(
      new BinaryReader(section, true, "macho"),
    );
    const starts = Uint32Array.from(
      { length: pages },
      (_, at) => 0x10_0000 + (pages - at) * 8,
    );
    const ends = starts.map((start) => start + 8);
    const controller = new AbortController();
    let turns = 0;
    let finished = false;
    const tick = (): void => {
      if (finished) return;
      turns += 1;
      if (turns === abortAtTurn) controller.abort(new Error("caller stopped"));
      setImmediate(tick);
    };
    setImmediate(tick);
    try {
      const overlapping = await markOverlaps(
        header,
        starts,
        ends,
        new Uint8Array(pages + 1),
        controller.signal,
      );
      return { overlapping, turns };
    } finally {
      finished = true;
    }
  };

  it("counts header arrays that overlap inside a page covering both", async () => {
    const section = unwindInfoSection({
      common: [0x0100_0000],
      pages: [
        {
          kind: "regular",
          functionOffset: 0x1000,
          functions: [[0x1000, 0] as const],
        },
      ],
      end: 0x1001,
    });
    section.writeUInt32LE(24, 4);
    const header = await readUnwindInfoHeader(
      new BinaryReader(section, true, "macho"),
    );
    const issues = new Uint8Array(1);
    expect(
      await markOverlaps(
        header,
        Uint32Array.of(0),
        Uint32Array.of(section.length),
        issues,
        undefined,
      ),
    ).toBe(1);
    expect(issues[0]).not.toBe(0);
  });

  it("finishes, and stops during both the sort and the sweep", async () => {
    const control = await scan();
    expect(control.overlapping).toBe(0);
    expect(control.turns).toBeGreaterThan(4);
    for (const turn of [1, control.turns - 1])
      await expect(scan(turn)).rejects.toMatchObject({
        cause: { message: "caller stopped" },
      });
  });
});
