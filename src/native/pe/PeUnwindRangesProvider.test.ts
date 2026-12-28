import { createHash } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { closedAfterTest } from "../../../tests/support/closedAfterTest.js";

import { createTestTempDirectory } from "../../../tests/fixtures/temporaryDirectory.js";
import { AnalysisTargetFailureError } from "../../domain/analysisErrorCore.js";
import {
  inspectPeUnwindRangesInputSchema,
  PE_UNWIND_LIMITATIONS,
  type PeUnwindRanges,
} from "../../domain/native/peUnwindRanges.js";
import { PeUnwindRangesService } from "../../application/binaryDiagnostics/PeUnwindRangesService.js";
import { PE_UNWIND_RANGES_PROVIDER } from "../../domain/investigationProviders.js";
import { ok } from "../../domain/result.js";
import {
  fileOffsetOf,
  PE_UNWIND_FIXTURE,
  peUnwindImage,
  runtimeFunction,
  unwindInfo,
  type PeUnwindFixtureOptions,
} from "./PeUnwindRanges.fixture.js";
import { parsePeUnwindRangesFromHandle } from "./PeUnwindRangesParser.js";
import { PeUnwindRangesProvider } from "./PeUnwindRangesProvider.js";
import { createPeUnwindRangesService } from "../../composition/binaryDiagnostics/peUnwindRanges.js";

const inspect = async (
  options: PeUnwindFixtureOptions,
  input: Record<string, unknown> = {},
) => {
  const path = join(
    await createTestTempDirectory("rea-pe-unwind-"),
    "image.exe",
  );
  await writeFile(path, peUnwindImage(options));
  const provider = new PeUnwindRangesProvider();
  try {
    return await provider.inspect(
      inspectPeUnwindRangesInputSchema.parse({ path, limit: 64, ...input }),
    );
  } finally {
    await provider.close();
  }
};

const report = async (
  options: PeUnwindFixtureOptions,
  input: Record<string, unknown> = {},
): Promise<PeUnwindRanges> => {
  const result = await inspect(options, input);
  if (!result.ok) throw result.error;
  return result.value;
};

const primary = { begin: 0x1000, end: 0x1100, unwind: 0x2000 };
const coldSplit = { begin: 0x1100, end: 0x1180, unwind: 0x2100 };
const CHAINED_IMAGE: PeUnwindFixtureOptions = {
  entries: [
    primary,
    coldSplit,
    { begin: 0x1200, end: 0x1280, unwind: 0x2200 | 1 },
    { begin: 0x1300, end: 0x1310, unwind: 0x2300 },
    { begin: 0x1400, end: 0x1400, unwind: 0x2400 },
    { begin: 0x1500, end: 0x1520, unwind: 0x9000 },
  ],
  blobs: [
    { rva: 0x2000, bytes: unwindInfo(0x1, 3) },
    { rva: 0x2100, bytes: unwindInfo(0x4, 1, primary) },
    { rva: 0x2200, bytes: runtimeFunction(primary) },
    { rva: 0x2300, bytes: unwindInfo(0x4, 0, coldSplit) },
    { rva: 0x2400, bytes: unwindInfo(0, 0) },
  ],
};

describe("x64 PE exception directory", () => {
  it.each([
    { region: "directory", rva: PE_UNWIND_FIXTURE.pdataRva, received: 11 },
    { region: "unwind data", rva: primary.unwind, received: 4 },
  ])(
    "rejects a short $region read before reporting coverage",
    async ({ rva, received }) => {
      const bytes = peUnwindImage({
        entries: [primary],
        blobs: [{ rva: primary.unwind, bytes: unwindInfo(0, 0) }],
      });
      const input = inspectPeUnwindRangesInputSchema.parse({
        path: "/artifacts/app.exe",
      });
      const sha256 = createHash("sha256").update(bytes).digest("hex");
      await expect(
        parsePeUnwindRangesFromHandle(
          {
            sha256,
            size: bytes.length,
            prefix: bytes.subarray(0, fileOffsetOf(primary.begin)),
            readRange: async (offset, length) =>
              bytes.subarray(
                offset,
                offset + (offset === fileOffsetOf(rva) ? received : length),
              ),
          },
          { path: input.path, bytes: bytes.length, sha256 },
          input,
        ),
      ).rejects.toMatchObject({
        reason: "integrity",
        integrityCheck: "read-coverage",
      });
    },
  );

  it("names max_entries with the declared entry count", async () => {
    const refused = await inspect(CHAINED_IMAGE, { max_entries: 2 });
    if (refused.ok) throw new Error("Expected a max_entries refusal");
    expect(refused.error).toMatchObject({
      _tag: "AnalysisResourceConstraintError",
      limit: {
        control_kind: "parameter",
        parameter: "max_entries",
        effective_value: 2,
        default_value: 2_097_152,
        required_value: 6,
      },
    });
    expect(
      (await report(CHAINED_IMAGE, { max_entries: 6 })).coverage,
    ).toMatchObject({
      total_entries: 6,
    });
  });

  it("separates primary function entries from chained fragments", async () => {
    const value = await report(CHAINED_IMAGE);
    expect(value.exception_directory).toEqual({
      status: "present",
      rva: "0x3000",
      size: 72,
      file_offset: 0x2400,
      section: ".pdata",
    });
    expect(value.image_base).toBe("0x140000000");
    expect(value.coverage).toEqual({
      status: "partial",
      total_entries: 6,
      primary_entries: 2,
      chained_entries: 3,
      unknown_entries: 1,
      entries_with_issues: 2,
      trailing_bytes: 0,
      undefined_flag_entries: 0,
    });
    const [hot, cold, indirect, nested, empty, unmapped] = value.entries;
    expect(hot).toMatchObject({
      kind: "primary",
      unwind_version: 1,
      unwind_flags: ["ehandler"],
      unwind_code_count: 3,
      parent: null,
      primary_index: 0,
      issues: [],
    });
    expect(cold).toMatchObject({
      kind: "chained",
      unwind_flags: ["chaininfo"],
      parent: {
        begin_rva: "0x1000",
        end_rva: "0x1100",
        unwind_rva: "0x2000",
        index: 0,
      },
      primary_index: 0,
    });
    expect(indirect).toMatchObject({
      kind: "chained",
      unwind_rva: "0x2201",
      unwind_version: null,
      parent: { begin_rva: "0x1000", index: 0 },
      primary_index: 0,
    });
    expect(nested).toMatchObject({
      kind: "chained",
      parent: { begin_rva: "0x1100", index: 1 },
      primary_index: 0,
    });
    expect(empty).toMatchObject({ kind: "primary", issues: ["empty_range"] });
    expect(unmapped).toMatchObject({
      kind: "unknown",
      primary_index: null,
      issues: ["unwind_unmapped"],
    });
  });

  it("marks undefined x64 unwind flag bits as uninterpreted coverage", async () => {
    const clean = await report({
      entries: [primary],
      blobs: [{ rva: primary.unwind, bytes: unwindInfo(0x1, 0) }],
    });
    expect(clean.coverage.status).toBe("complete");
    expect(clean.limitations.join("\n")).not.toContain("UNWIND_INFO header");

    const unknown = await report({
      entries: [primary],
      blobs: [{ rva: primary.unwind, bytes: unwindInfo(0x18, 0) }],
    });
    expect(unknown.coverage).toMatchObject({
      status: "partial",
      entries_with_issues: 0,
      unknown_entries: 0,
    });
    expect(unknown.entries[0]).toMatchObject({
      kind: "primary",
      unwind_flags: [],
    });
    expect(unknown.limitations.at(-1)).toContain("carries 0x18");
  });

  it("pages one kind while counting every entry", async () => {
    const value = await report(CHAINED_IMAGE, { kind: "chained", limit: 2 });
    expect(value.entries.map(({ index }) => index)).toEqual([1, 2]);
    expect(value.page).toEqual({
      kind: "chained",
      offset: 0,
      limit: 2,
      returned: 2,
      total: 3,
      next_offset: 2,
    });
    expect(value.coverage.total_entries).toBe(6);
    const counts = await report(CHAINED_IMAGE, { limit: 0 });
    expect(counts.entries).toEqual([]);
    expect(counts.page).toMatchObject({
      returned: 0,
      total: 6,
      next_offset: 0,
    });
  });

  it("keeps an unsorted table, a missing chain parent and trailing bytes explicit", async () => {
    const value = await report({
      entries: [
        { begin: 0x1100, end: 0x1200, unwind: 0x2000 },
        { begin: 0x1000, end: 0x1080, unwind: 0x2100 },
      ],
      blobs: [
        { rva: 0x2000, bytes: unwindInfo(0, 0) },
        {
          rva: 0x2100,
          bytes: unwindInfo(0x4, 0, {
            begin: 0x1800,
            end: 0x1900,
            unwind: 0x2000,
          }),
        },
      ],
      directorySize: 2 * 12 + 5,
    });
    expect(value.coverage).toMatchObject({
      status: "partial",
      total_entries: 2,
      chained_entries: 1,
      unknown_entries: 0,
      trailing_bytes: 5,
    });
    expect(value.limitations).toContain(PE_UNWIND_LIMITATIONS.trailing);
    expect(value.entries[1]).toMatchObject({
      kind: "chained",
      parent: { begin_rva: "0x1800", index: null },
      primary_index: null,
      issues: ["unsorted", "chain_parent_missing"],
    });
  });

  it("accepts undefined x64 unwind flag bits through the service boundary", async () => {
    const path = join(
      await createTestTempDirectory("rea-pe-unwind-flags-"),
      "image.exe",
    );
    await writeFile(
      path,
      peUnwindImage({
        entries: [primary],
        blobs: [{ rva: primary.unwind, bytes: unwindInfo(0x18, 0) }],
      }),
    );
    const service = closedAfterTest(createPeUnwindRangesService());
    const evidence = await service.inspect({ path });
    if (!evidence.ok) throw evidence.error;
    const normalized = evidence.value.normalized_result as PeUnwindRanges;
    expect(normalized.coverage).toMatchObject({
      status: "partial",
      entries_with_issues: 0,
      unknown_entries: 0,
    });
    expect(normalized.limitations.at(-1)).toContain("carries 0x18");
  });

  it("marks coverage partial when trailing bytes remain undecoded, through the service boundary", async () => {
    const dir = await createTestTempDirectory("rea-pe-unwind-trailing-");
    const service = closedAfterTest(createPeUnwindRangesService());
    for (const [
      name,
      options,
      expectedStatus,
      expectedUnknown,
      expectedTrailing,
    ] of [
      [
        "aligned.exe",
        {
          entries: [primary],
          blobs: [{ rva: 0x2000, bytes: unwindInfo(0, 0) }],
          directorySize: 12,
        },
        "complete",
        0,
        0,
      ],
      ["trailing-only.exe", { entries: [], directorySize: 5 }, "partial", 0, 5],
      [
        "one-plus-trailing.exe",
        {
          entries: [primary],
          blobs: [{ rva: 0x2000, bytes: unwindInfo(0, 0) }],
          directorySize: 17,
        },
        "partial",
        0,
        5,
      ],
      [
        "unknown-plus-trailing.exe",
        {
          entries: [{ begin: 0x1000, end: 0x1100, unwind: 0x9000 }],
          blobs: [],
          directorySize: 17,
        },
        "partial",
        1,
        5,
      ],
    ] as const) {
      const path = join(dir, name);
      await writeFile(path, peUnwindImage(options));
      const evidence = await service.inspect({ path });
      if (!evidence.ok) throw evidence.error;
      const normalized = evidence.value.normalized_result as PeUnwindRanges;
      expect(normalized.coverage).toMatchObject({
        status: expectedStatus,
        unknown_entries: expectedUnknown,
        trailing_bytes: expectedTrailing,
      });
      expect(
        normalized.limitations.includes(PE_UNWIND_LIMITATIONS.trailing),
      ).toBe(expectedTrailing > 0);
      expect(evidence.value.limitations).toEqual(normalized.limitations);
    }

    const stubPath = join(dir, "aligned.exe");
    const aligned = await service.inspect({ path: stubPath });
    if (!aligned.ok) throw aligned.error;
    const baseReport = aligned.value.normalized_result as PeUnwindRanges;
    for (const inconsistent of [
      {
        ...baseReport,
        coverage: {
          ...baseReport.coverage,
          status: "complete" as const,
          unknown_entries: 0,
          trailing_bytes: 5,
        },
      },
      {
        ...baseReport,
        coverage: {
          ...baseReport.coverage,
          status: "partial" as const,
          unknown_entries: 0,
          trailing_bytes: 0,
        },
      },
      {
        ...baseReport,
        exception_directory: {
          status: "absent" as const,
          rva: null,
          size: null,
          file_offset: null,
          section: null,
        },
        coverage: {
          status: "complete" as const,
          total_entries: 0,
          primary_entries: 0,
          chained_entries: 0,
          unknown_entries: 0,
          entries_with_issues: 0,
          trailing_bytes: 5,
          undefined_flag_entries: 0,
        },
        page: {
          ...baseReport.page,
          returned: 0,
          total: 0,
          next_offset: null,
        },
        entries: [],
      },
    ]) {
      const validatingService = new PeUnwindRangesService({
        identity: PE_UNWIND_RANGES_PROVIDER,
        inspect: async () => ok(inconsistent),
      });
      const result = await validatingService.inspect({ path: stubPath });
      expect(result.ok).toBe(false);
    }
    const undefinedCoverage = {
      ...baseReport,
      coverage: {
        ...baseReport.coverage,
        status: "partial" as const,
        undefined_flag_entries: 1,
      },
      limitations: ["unrelated wording"],
    };
    const accepted = await new PeUnwindRangesService({
      identity: PE_UNWIND_RANGES_PROVIDER,
      inspect: async () => ok(undefinedCoverage),
    }).inspect({ path: stubPath });
    expect(accepted.ok).toBe(true);
    const rejected = await new PeUnwindRangesService({
      identity: PE_UNWIND_RANGES_PROVIDER,
      inspect: async () =>
        ok({
          ...undefinedCoverage,
          coverage: {
            ...undefinedCoverage.coverage,
            status: "partial" as const,
            undefined_flag_entries: 0,
          },
          limitations: ["x64 UNWIND_INFO header wording only"],
        }),
    }).inspect({ path: stubPath });
    expect(rejected.ok).toBe(false);
  });
});

describe("x64 PE exception directory service failures", () => {
  it("returns typed resource failures", async () => {
    const path = join(
      await createTestTempDirectory("rea-pe-unwind-budget-"),
      "app.exe",
    );
    await writeFile(path, peUnwindImage(CHAINED_IMAGE));
    const service = closedAfterTest(createPeUnwindRangesService());
    const tooSmall = await service.inspect({ path, max_file_bytes: 64 });
    if (tooSmall.ok) throw new Error("Expected resource budget failure");
    expect(tooSmall.error._tag).toBe("AnalysisResourceConstraintError");
    expect(tooSmall.error).toMatchObject({
      resource: "capacity",
      limit: { parameter: "max_file_bytes" },
    });
    const paddedPath = join(
      await createTestTempDirectory("rea-pe-unwind-padded-"),
      "padded.exe",
    );
    const padded = Buffer.concat([
      peUnwindImage(CHAINED_IMAGE),
      Buffer.alloc(131_072),
    ]);
    await writeFile(paddedPath, padded);
    const fitsReadBudget = await service.inspect({
      path: paddedPath,
      max_file_bytes: 80_000,
    });
    expect(fitsReadBudget.ok).toBe(true);
  });
});

describe("x64 PE exception directory refusals and absence", () => {
  it("finds a chain parent listed after its fragment in an unsorted table", async () => {
    const value = await report({
      entries: [
        { begin: 0x1100, end: 0x1180, unwind: 0x2100 },
        { begin: 0x1000, end: 0x1080, unwind: 0x2000 },
      ],
      blobs: [
        { rva: 0x2000, bytes: unwindInfo(0, 0) },
        {
          rva: 0x2100,
          bytes: unwindInfo(0x4, 0, {
            begin: 0x1000,
            end: 0x1080,
            unwind: 0x2000,
          }),
        },
      ],
    });
    expect(value.entries[0]).toMatchObject({
      kind: "chained",
      parent: { begin_rva: "0x1000", index: 1 },
      primary_index: 1,
      issues: [],
    });
    expect(value.entries[1]!.issues).toEqual(["unsorted"]);
  });

  it("keeps unreadable codes, mismatched parents and unsorted overlaps explicit", async () => {
    const value = await report({
      entries: [
        primary,
        { begin: 0x1200, end: 0x1280, unwind: 0x3ffc },
        { begin: 0x1300, end: 0x1380, unwind: 0x2100 },
        { begin: 0x1340, end: 0x1390, unwind: 0x2200 },
      ],
      blobs: [
        { rva: 0x2000, bytes: unwindInfo(0, 0) },
        {
          rva: 0x2100,
          bytes: unwindInfo(0x4, 0, { ...primary, end: 0x1050 }),
        },
        { rva: 0x2200, bytes: unwindInfo(0, 0) },
        { rva: 0x3ffc, bytes: unwindInfo(0, 10).subarray(0, 4) },
      ],
    });
    const [, codes, mismatched, overlapping] = value.entries;
    expect(codes).toMatchObject({
      kind: "unknown",
      unwind_version: 1,
      unwind_code_count: 10,
      issues: ["unwind_codes_unmapped"],
    });
    expect(mismatched).toMatchObject({
      kind: "chained",
      parent: { begin_rva: "0x1000", end_rva: "0x1050", index: null },
      primary_index: null,
      issues: ["chain_parent_mismatch"],
    });
    expect(overlapping!.issues).toEqual(["overlaps_previous"]);
    expect(value.coverage.status).toBe("partial");
  });

  it("resolves the exact parent among entries that share a begin RVA", async () => {
    const second = { begin: 0x1000, end: 0x1100, unwind: 0x2200 };
    const value = await report({
      entries: [
        { begin: 0x1000, end: 0x1080, unwind: 0x2000 },
        second,
        { begin: 0x1200, end: 0x1280, unwind: 0x2100 },
      ],
      blobs: [
        { rva: 0x2000, bytes: unwindInfo(0, 0) },
        { rva: 0x2100, bytes: unwindInfo(0x4, 0, second) },
        { rva: 0x2200, bytes: unwindInfo(0, 0) },
      ],
    });
    expect(value.entries[2]).toMatchObject({
      kind: "chained",
      parent: { end_rva: "0x1100", index: 1 },
      primary_index: 1,
    });
  });

  it("reports both order and overlap for an out-of-order range", async () => {
    const value = await report({
      entries: [
        { begin: 0x1100, end: 0x1200, unwind: 0x2000 },
        { begin: 0x1080, end: 0x1180, unwind: 0x2000 },
      ],
      blobs: [{ rva: 0x2000, bytes: unwindInfo(0, 0) }],
    });
    expect(value.entries[1]!.issues).toEqual(["unsorted", "overlaps_previous"]);
  });

  it("reports an absent directory and an unsupported entry format", async () => {
    const absent = await report({ entries: [], directoryRva: 0 });
    expect(absent.exception_directory.status).toBe("absent");
    expect(absent.coverage).toMatchObject({
      status: "complete",
      total_entries: 0,
    });
    const other = await report({
      entries: [primary],
      machine: 0x8664 ^ 0x7b79,
    });
    expect(other.exception_directory.status).toBe("unsupported_machine");
    expect(other.coverage).toMatchObject({
      status: "partial",
      total_entries: 0,
    });
  });

  it.each([
    [
      "a directory outside every file-backed section",
      { entries: [primary], directoryRva: 0x9000 },
    ],
    [
      "a declared size with a zero RVA",
      { entries: [primary], directoryRva: 0 },
    ],
    [
      "an oversized entry count whose directory leaves the file",
      { entries: [], directorySize: (2_097_152 + 1) * 12 },
    ],
    [
      "a directory whose trailing bytes leave the last section",
      { entries: [], directoryRva: 0x3ff4, directorySize: 13 },
    ],
    [
      "a file cut inside the directory",
      { entries: [primary], truncateTo: 0x2400 + 6 },
    ],
  ] satisfies [string, PeUnwindFixtureOptions][])(
    "refuses %s as a damaged target",
    async (_name, options) => {
      const result = await inspect(options);
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error).toBeInstanceOf(AnalysisTargetFailureError);
      if (!(result.error instanceof AnalysisTargetFailureError))
        throw result.error;
      expect(result.error.failure.kind).toBe(
        "truncateTo" in options ? "truncated" : "malformed",
      );
    },
  );
});
