import { describe, expect, it } from "vitest";

import { createTestTempFile } from "../../../tests/fixtures/temporaryDirectory.js";
import { closedAfterTest } from "../../../tests/support/closedAfterTest.js";
import { createPeUnwindRangesService } from "../../composition/binaryDiagnostics/peUnwindRanges.js";
import {
  PE_UNWIND_LIMITATIONS,
  peUnwindRangesSchema,
  type PeUnwindRanges,
} from "../../domain/native/peUnwindRanges.js";
import {
  peUnwindImage,
  type PeUnwindFixtureOptions,
} from "./PeUnwindRanges.fixture.js";

const ARM64 = 0xaa64;
const RECORD = 0x2000;
const CODES = Buffer.from([0xe1, 0x81, 0xe4, 0xe3]);

const words = (...values: number[]): Buffer => {
  const bytes = Buffer.alloc(values.length * 4);
  values.forEach((value, index) => bytes.writeUInt32LE(value, index * 4));
  return bytes;
};

const packed = (
  flag: 1 | 2,
  length: number,
  { regF = 0, regI = 0, homes = 0, cr = 0, frame = 0 } = {},
): number =>
  (flag |
    ((length / 4) << 2) |
    (regF << 13) |
    (regI << 16) |
    (homes << 20) |
    (cr << 21) |
    ((frame / 16) << 23)) >>>
  0;

const header = (
  length: number,
  { version = 0, handler = 0, packedEpilog = 0, epilogs = 0, words = 0 } = {},
): number =>
  ((length / 4) |
    (version << 18) |
    (handler << 20) |
    (packedEpilog << 21) |
    (epilogs << 22) |
    (words << 27)) >>>
  0;

const report = async (
  entries: readonly (readonly [begin: number, word: number])[],
  record?: Buffer,
  options: Partial<PeUnwindFixtureOptions> & { kind?: string } = {},
): Promise<PeUnwindRanges> => {
  const { kind = "all", ...image } = options;
  const path = await createTestTempFile(
    "rea-pe-arm64-unwind-",
    "image.exe",
    peUnwindImage({
      entries: [],
      machine: ARM64,
      table: words(...entries.flat()),
      blobs: record === undefined ? [] : [{ rva: RECORD, bytes: record }],
      ...image,
    }),
  );
  const service = closedAfterTest(createPeUnwindRangesService());
  const result = await service.inspect({ path, limit: 64, kind });
  if (!result.ok) throw result.error;
  return peUnwindRangesSchema.parse(result.value.normalized_result);
};

const recordEntry = async (record: Buffer) => {
  const { entries, coverage } = await report([[0x1000, RECORD]], record);
  return { entry: entries[0]!, coverage };
};

describe("ARM64 PE exception directory", () => {
  it("decodes packed functions and fragments", async () => {
    const whole = packed(1, 0x5c, { regI: 3, cr: 3, frame: 48 });
    const fragment = packed(2, 0x1ffc, {
      regF: 7,
      regI: 10,
      homes: 1,
      cr: 1,
      frame: 8176,
    });
    const value = await report([
      [0x1000, whole],
      [0x105c, fragment],
    ]);
    expect(value).toMatchObject({
      machine: ARM64,
      exception_directory: { status: "present", size: 16 },
      coverage: {
        status: "complete",
        total_entries: 2,
        primary_entries: 1,
        chained_entries: 1,
        entries_with_issues: 0,
      },
      limitations: [
        PE_UNWIND_LIMITATIONS.arm64Codes,
        PE_UNWIND_LIMITATIONS.leaf,
      ],
    });
    expect(value.entries).toEqual([
      {
        index: 0,
        begin_rva: "0x1000",
        end_rva: "0x105c",
        unwind_rva: null,
        kind: "primary",
        unwind_version: null,
        unwind_flags: null,
        unwind_code_count: null,
        parent: null,
        primary_index: 0,
        issues: [],
        arm64: {
          form: "packed",
          unwind_word: `0x${whole.toString(16)}`,
          reg_f: 0,
          reg_i: 3,
          homes_parameters: false,
          cr: 3,
          frame_bytes: 48,
        },
      },
      expect.objectContaining({
        begin_rva: "0x105c",
        end_rva: "0x3058",
        kind: "chained",
        primary_index: null,
        arm64: {
          form: "packed",
          unwind_word: `0x${fragment.toString(16)}`,
          reg_f: 7,
          reg_i: 10,
          homes_parameters: true,
          cr: 1,
          frame_bytes: 8176,
        },
      }),
    ]);
  });

  it.each([
    [
      "separate epilog scopes",
      Buffer.concat([
        words(header(0x40, { epilogs: 2, words: 1 }), 0, 0),
        CODES,
      ]),
      { epilog_packed: false, epilog_scope_count: 2, unwind_code_bytes: 4 },
    ],
    [
      "one packed epilog",
      Buffer.concat([
        words(header(0x40, { packedEpilog: 1, epilogs: 3, words: 1 })),
        CODES,
      ]),
      {
        epilog_packed: true,
        epilog_scope_count: 1,
        packed_epilog_code_index: 3,
        unwind_code_bytes: 4,
      },
    ],
    [
      "a handler after the unwind codes",
      Buffer.concat([
        words(header(0x40, { handler: 1, epilogs: 1, words: 1 }), 0),
        CODES,
        words(0x1234, 0xffff),
      ]),
      { has_handler: true, handler_rva: "0x1234", handler_data_rva: "0x2010" },
    ],
    [
      "an extended header",
      Buffer.concat([
        words(header(0x40, { handler: 1 }), (40 << 16) | 33),
        words(...Array.from({ length: 33 }, () => 0)),
        Buffer.alloc(160, 0xe3),
        words(0x1234),
      ]),
      {
        has_handler: true,
        epilog_scope_count: 33,
        unwind_code_bytes: 160,
        handler_rva: "0x1234",
        handler_data_rva: "0x2130",
      },
    ],
    [
      "an extended header with a packed epilog",
      Buffer.concat([
        words(header(0x40, { packedEpilog: 1 }), (1 << 16) | 2),
        CODES,
      ]),
      {
        epilog_packed: true,
        epilog_scope_count: 1,
        packed_epilog_code_index: 2,
        unwind_code_bytes: 4,
      },
    ],
  ])("decodes a record with %s", async (_name, record, expected) => {
    const { entry, coverage } = await recordEntry(record);
    expect(coverage).toMatchObject({ status: "complete", primary_entries: 1 });
    expect(entry).toMatchObject({
      end_rva: "0x1040",
      unwind_rva: "0x2000",
      unwind_version: 0,
      kind: "primary",
      issues: [],
      arm64: {
        form: "xdata",
        unwind_word: "0x2000",
        has_handler: false,
        packed_epilog_code_index: null,
        handler_rva: null,
        handler_data_rva: null,
        ...expected,
      },
    });
  });

  it("reports a record that starts with end_c as a fragment", async () => {
    const { entry } = await recordEntry(
      Buffer.concat([
        words(header(0x40, { words: 1 })),
        Buffer.from([0xe5, 0x81, 0xe4, 0xe3]),
      ]),
    );
    expect(entry).toMatchObject({
      kind: "chained",
      parent: null,
      primary_index: null,
      issues: [],
    });
  });

  it("lists every entry it cannot decode with its reason", async () => {
    const value = await report(
      [
        [0x1000, 0x2003],
        [0x1010, 0x9000],
        [0x1020, RECORD],
        [0x1030, 0x3ffc],
        [0x1080, 0x3ff8],
      ],
      undefined,
      {
        blobs: [
          { rva: RECORD, bytes: words(header(0x40, { version: 1, words: 1 })) },
          {
            rva: 0x3ff8,
            bytes: words(header(0x20, { epilogs: 3, words: 1 }), 0x40 / 4),
          },
        ],
        directorySize: 40,
      },
    );
    expect(value.coverage).toMatchObject({
      status: "partial",
      total_entries: 5,
      unknown_entries: 5,
      entries_with_issues: 5,
    });
    expect(
      value.entries.map(
        ({ issues, end_rva: end, unwind_version: version, arm64 }) => [
          issues,
          end,
          version,
          arm64!.form,
          arm64!.unwind_word,
        ],
      ),
    ).toEqual([
      [["unwind_form_unknown"], null, null, "undecoded", "0x2003"],
      [["unwind_unmapped"], null, null, "undecoded", "0x9000"],
      [["unwind_version_unknown"], null, 1, "undecoded", "0x2000"],
      [["unwind_codes_unmapped"], "0x1070", 0, "undecoded", "0x3ffc"],
      [["unwind_codes_unmapped"], "0x10a0", 0, "xdata", "0x3ff8"],
    ]);
  });

  it("does not read the DOS header for an entry without an unwind RVA", async () => {
    const { entries, coverage } = await report([[0, 0]]);
    expect(coverage).toMatchObject({ status: "partial", unknown_entries: 1 });
    expect(entries).toMatchObject([
      {
        kind: "unknown",
        end_rva: null,
        unwind_version: null,
        issues: ["unwind_unmapped"],
        arm64: { form: "undecoded", unwind_word: "0x0" },
      },
    ]);
  });

  it("flags a range that leaves the 32-bit address space", async () => {
    const value = await report(
      [
        [0xffffffc0, packed(1, 0x40)],
        [0xffffffd0, packed(2, 0x40)],
        [0xfffffff0, RECORD],
      ],
      words(header(0x40)),
      { kind: "issues" },
    );
    expect(
      value.entries.map(({ index, issues, end_rva: end }) => [
        index,
        issues.at(-1),
        end,
      ]),
    ).toEqual([
      [1, "range_overflow", "0x100000010"],
      [2, "range_overflow", "0x100000030"],
    ]);
  });

  it("flags empty, unsorted and overlapping ranges", async () => {
    const value = await report(
      [
        [0x1100, packed(1, 0x40)],
        [0x1080, packed(1, 0x100)],
        [0x1200, packed(1, 0)],
      ],
      undefined,
      { kind: "issues" },
    );
    expect(value.entries.map(({ index, issues }) => [index, issues])).toEqual([
      [1, ["unsorted", "overlaps_previous"]],
      [2, ["empty_range"]],
    ]);
  });

  it("reports the bytes after the last whole entry", async () => {
    const value = await report([[0x1000, packed(1, 0x40)]], undefined, {
      directorySize: 13,
    });
    expect(value.coverage).toMatchObject({
      status: "partial",
      total_entries: 1,
      trailing_bytes: 5,
    });
    expect(value.limitations).toContain(PE_UNWIND_LIMITATIONS.arm64Trailing);
  });
});
