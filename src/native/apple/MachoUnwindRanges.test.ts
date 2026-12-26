import { describe, expect, it } from "vitest";

import { CPU } from "../../artifacts/apple/MachoImage.fixture.js";
import { bufferByteSource } from "../../domain/byteSource.js";
import {
  BinaryFormatFailure,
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
import { parseMachoUnwindRangesFromHandle } from "./MachoUnwindRanges.js";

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
