import { describe, expect, it } from "vitest";
import type { NativeAotParserLimits } from "./nativeAotPe.js";
import {
  AnalysisResourceConstraintError,
  AnalysisInputError,
} from "../analysisErrorCore.js";
import { projectAnalysisError } from "../analysisErrorProjection.js";
import {
  DEFAULT_NATIVE_AOT_PARSER_LIMITS,
  NATIVE_AOT_BASE_WORK_UNITS,
  NATIVE_AOT_MAX_REPORT_BYTES,
  NATIVE_AOT_MAX_SOURCE_BYTES,
  nativeAotParserLimitsFor,
  nativeAotSnapshotOverCapacity,
  parseNativeAotPe,
} from "./nativeAotPe.js";
import {
  nativeAotPeDigest,
  nativeAotPeFixture,
} from "../../../tests/fixtures/nativeaotPe.js";

const REPORT_BUDGET = NATIVE_AOT_MAX_REPORT_BYTES;

describe("NativeAOT work budget scaling", () => {
  it("grows with the admitted image and stops at the source-byte ceiling", () => {
    const small = nativeAotParserLimitsFor(1024);
    const large = nativeAotParserLimitsFor(26_180_096);
    expect(small.workUnits).toBeGreaterThan(NATIVE_AOT_BASE_WORK_UNITS);
    expect(large.workUnits).toBeGreaterThan(71_645_819);
    expect(nativeAotParserLimitsFor(Number.MAX_SAFE_INTEGER)).toEqual(
      DEFAULT_NATIVE_AOT_PARSER_LIMITS,
    );
    expect(DEFAULT_NATIVE_AOT_PARSER_LIMITS.sourceBytes).toBe(
      NATIVE_AOT_MAX_SOURCE_BYTES,
    );
  });

  it("charges an image against the budget for its own size by default", () => {
    const bytes = nativeAotPeFixture();
    const report = parseNativeAotPe(
      bytes,
      nativeAotPeDigest(bytes),
      REPORT_BUDGET,
    ).summary;
    expect(report.coverage.work_budget_units).toBe(
      nativeAotParserLimitsFor(bytes.length).workUnits,
    );
  });
});

describe("NativeAOT parser resource budgets", () => {
  it("reports source-cap rejection without hashing or inventing omitted-byte coverage", () => {
    const bytes = nativeAotPeFixture();
    const sha = nativeAotPeDigest(bytes);
    const limits: NativeAotParserLimits = {
      sourceBytes: bytes.length - 1,
      workUnits: 1024,
      workingMemoryBytes: 1024,
    };
    const report = parseNativeAotPe(
      bytes,
      sha,
      REPORT_BUDGET,
      undefined,
      limits,
    ).summary;
    expect(report).toMatchObject({
      status: "partial",
      reason: {
        code: "source_byte_budget",
        limit_bytes: bytes.length - 1,
        observed_bytes: bytes.length,
        runtime_override: false,
      },
      analysis_artifact_sha256: sha,
      header_address: null,
      diagnostics: ["source_byte_budget"],
      coverage: {
        source_bytes_examined: 0,
        source_byte_budget_bytes: bytes.length - 1,
        truncation_reason: "source-byte-budget",
      },
    });
    expect(report.coverage.source_bytes_omitted).toBeUndefined();
  });
});

it.each([8, 1024, 1272])(
  "retains every eligible section in RTR omission coverage after %s work units",
  (workUnits) => {
    const bytes = Buffer.alloc(0xc00);
    nativeAotPeFixture().copy(bytes);
    bytes.writeUInt16LE(4, 0x86);
    bytes.writeUInt32LE(0x5000, 0x98 + 56);
    bytes.writeUInt32LE(0, 0x600);
    for (let index = 0; index < 2; index += 1) {
      const row = 0x98 + 0xf0 + (index + 2) * 40;
      bytes.writeUInt32LE(0x100, row + 8);
      bytes.writeUInt32LE(0x3000 + index * 0x1000, row + 12);
      bytes.writeUInt32LE(0x100, row + 16);
      bytes.writeUInt32LE(0xa00 + index * 0x100, row + 20);
      bytes.writeUInt32LE(0x40000040, row + 36);
    }
    const summary = parseNativeAotPe(
      bytes,
      nativeAotPeDigest(bytes),
      REPORT_BUDGET,
      undefined,
      { sourceBytes: bytes.length, workingMemoryBytes: 64 * 1024, workUnits },
    ).summary;
    expect(summary.coverage.rtr_signature_scan_bytes_examined).toBe(workUnits);
    expect(summary.coverage.rtr_signature_scan_bytes_omitted).toBe(
      1512 - workUnits,
    );
  },
);

describe("NativeAOT parser report admission", () => {
  it("distinguishes a fixed report refusal from temporary capacity", () => {
    const bytes = nativeAotPeFixture();
    const sha = nativeAotPeDigest(bytes);
    const nonPe = Buffer.from("not a PE image");
    const expectReportBudget = (
      run: () => unknown,
      maximum: number,
      code: string,
    ) => {
      let caught: unknown;
      try {
        run();
      } catch (cause: unknown) {
        caught = cause;
      }
      if (!(caught instanceof AnalysisResourceConstraintError))
        throw new Error("Expected report allowance refusal", { cause: caught });
      expect(projectAnalysisError(caught)).toMatchObject({
        code: "resource_constraint",
        retryable: false,
        retry_class: "never",
        details: {
          resource: "capacity",
          reason: code,
          diagnostics: { code },
          reported_limits: { maximum_summary_bytes: maximum },
          refusal: {
            kind: "fixed_ceiling",
            operation: "parse_native_aot_pe",
            allowance_kind: "report",
            limit: maximum,
            unit: "bytes",
          },
        },
        remediation: {
          action: expect.stringContaining("fixed report allowance"),
        },
      });
    };
    expectReportBudget(
      () =>
        parseNativeAotPe(bytes, sha, 0, undefined, {
          sourceBytes: bytes.length - 1,
          workUnits: 1024,
          workingMemoryBytes: 1024,
        }),
      0,
      "report_budget_too_small",
    );
    expectReportBudget(
      () => parseNativeAotPe(nonPe, nativeAotPeDigest(nonPe), 0),
      0,
      "report_budget_too_small",
    );
    expectReportBudget(
      () => parseNativeAotPe(bytes, sha, 1),
      1,
      "summary_exceeds_budget",
    );
  });

  it("applies the same report admission to a snapshot without captured bytes", () => {
    const bytes = nativeAotPeFixture();
    const sha = nativeAotPeDigest(bytes);
    const limits = {
      ...DEFAULT_NATIVE_AOT_PARSER_LIMITS,
      sourceBytes: bytes.length - 1,
    };
    const snapshot = (limit: number) =>
      nativeAotSnapshotOverCapacity(sha, bytes.length, limit, limits);
    const parsed = (limit: number) =>
      parseNativeAotPe(bytes, sha, limit, undefined, limits);
    for (const read of [snapshot, parsed]) {
      for (const invalid of [-1, 1.5, Number.NaN, Number.MAX_SAFE_INTEGER + 1])
        expect(() => read(invalid)).toThrow(AnalysisInputError);
      expect(() => read(0)).toThrow(AnalysisResourceConstraintError);
    }
    const fallback = snapshot(REPORT_BUDGET);
    expect(fallback.summary).toEqual(parsed(REPORT_BUDGET).summary);
    expect(fallback.readTypeDetail("0x1", REPORT_BUDGET)).toBeUndefined();
  });

  it("does not claim a missing RTR header when signature coverage hits the work limit", () => {
    const bytes = nativeAotPeFixture();
    const limits: NativeAotParserLimits = {
      sourceBytes: bytes.length,
      workUnits: 8,
      workingMemoryBytes: 1024,
    };
    const report = parseNativeAotPe(
      bytes,
      nativeAotPeDigest(bytes),
      REPORT_BUDGET,
      undefined,
      limits,
    ).summary;
    expect(report).toMatchObject({
      status: "partial",
      header_address: null,
      truncated: true,
      coverage: {
        rtr_signature_scan_bytes_examined: 8,
        rtr_signature_scan_bytes_omitted: expect.any(Number),
        truncation_reason: "work-unit-budget",
      },
    });
    expect(report.reason).toEqual({
      code: "rtr_scan_budget",
      runtime_override: false,
    });
  });

  it("does not claim a missing root when table discovery is incomplete", () => {
    const bytes = nativeAotPeFixture();
    const report = parseNativeAotPe(
      bytes,
      nativeAotPeDigest(bytes),
      REPORT_BUDGET,
      undefined,
      {
        sourceBytes: bytes.length,
        workUnits: 10_000,
        workingMemoryBytes: 1024,
      },
    ).summary;
    expect(report.truncated).toBe(true);
    expect(report.reason).toMatchObject({
      code: "system_object_root_unproven",
      runtime_override: false,
    });
  });
});

describe("NativeAOT hydration resource budgets", () => {
  it("explains a hydration work budget on the partial report", () => {
    const bytes = nativeAotPeFixture();
    bytes.writeBigUInt64LE(0x140002106n, 0x620);
    bytes[0x704] = 0xe9;
    bytes[0x705] = 72;
    const sha = nativeAotPeDigest(bytes);
    const control = parseNativeAotPe(bytes, sha, REPORT_BUDGET).summary;
    expect(control.status).toBe("complete");
    expect(control.derived_overlay).toEqual({
      address: "0x140002380",
      size_bytes: 100,
      sha256: nativeAotPeDigest(Buffer.alloc(100)),
    });
    const summary = parseNativeAotPe(bytes, sha, REPORT_BUDGET, undefined, {
      sourceBytes: bytes.length,
      workUnits: 1150,
      workingMemoryBytes: 1024 * 1024,
    }).summary;
    expect(summary.status).toBe("partial");
    expect(summary.reason).toEqual({
      code: "system_object_root_unproven",
      runtime_override: false,
      hydration: { detail: "work_budget", runtime_override: false },
    });
    expect(summary.diagnostics).toEqual(["work_budget"]);
    expect(summary.derived_overlay).toBeNull();
  });

  it("does not describe unexamined hydration source bytes as missing", () => {
    const bytes = nativeAotPeFixture();
    const summary = parseNativeAotPe(
      bytes,
      nativeAotPeDigest(bytes),
      REPORT_BUDGET,
      undefined,
      {
        sourceBytes: bytes.length,
        workUnits: 1082,
        workingMemoryBytes: 64 * 1024,
      },
    ).summary;
    expect(summary.reason).toMatchObject({
      code: "system_object_root_unproven",
      hydration: { detail: "work_budget", runtime_override: false },
    });
    expect(summary.diagnostics).toEqual(["work_budget"]);
    expect(summary.coverage.truncation_reason).toBe("work-unit-budget");
  });

  it.each([0, 64])(
    "reports hydration memory exhaustion independently of valid section capacity (%i bytes)",
    (workingMemoryBytes) => {
      const bytes = nativeAotPeFixture();
      bytes.writeBigUInt64LE(0x140002106n, 0x620);
      bytes[0x704] = 0xe9;
      bytes[0x705] = 72;
      const summary = parseNativeAotPe(
        bytes,
        nativeAotPeDigest(bytes),
        REPORT_BUDGET,
        undefined,
        { sourceBytes: bytes.length, workUnits: 65536, workingMemoryBytes },
      ).summary;
      expect(summary.status).toBe("partial");
      expect(summary.diagnostics).toEqual(["working_memory_budget"]);
      expect(summary.coverage.truncation_reason).toBe("working-memory-budget");
      expect(summary.reason).toMatchObject({
        hydration: { detail: "working_memory_budget", runtime_override: false },
      });
    },
  );
});

describe("NativeAOT detail and summary byte accounting", () => {
  it("gives each detail request its own work budget without consuming the cached summary", () => {
    const bytes = nativeAotPeFixture();
    const source = Buffer.from(bytes);
    const parsed = parseNativeAotPe(
      bytes,
      nativeAotPeDigest(bytes),
      REPORT_BUDGET,
      undefined,
      {
        sourceBytes: bytes.length,
        workUnits: 4096,
        workingMemoryBytes: 64 * 1024,
      },
    );
    expect(parsed.summary.status).toBe("complete");
    const expectedMemory = {
      size_bytes: 32,
      sha256: nativeAotPeDigest(bytes.subarray(0x880, 0x8a0)),
    };
    const summary = JSON.stringify(parsed.summary);
    for (let request = 0; request < 512; request++) {
      expect(
        parsed.readTypeDetail("0x140002280", REPORT_BUDGET),
        `request ${String(request)}`,
      ).toMatchObject({
        status: "complete",
        truncated: false,
        virtual_slots: [{ slot: 0, target_address: "0x140001040" }],
        derived_memory: expectedMemory,
      });
    }
    expect(JSON.stringify(parsed.summary)).toBe(summary);
    expect(bytes.equals(source)).toBe(true);
  });

  it("admits serialized MethodTable memory descriptors before emitting them", () => {
    const bytes = nativeAotPeFixture();
    const sha = nativeAotPeDigest(bytes);
    const detail = (budget: number) =>
      parseNativeAotPe(bytes, sha, REPORT_BUDGET).readTypeDetail(
        "0x140002280",
        budget,
      );
    const complete = detail(REPORT_BUDGET);
    expect(complete?.derived_memory).toEqual(expect.any(Object));
    let low = 0;
    let high = Buffer.byteLength(JSON.stringify(complete));
    while (low < high) {
      const middle = Math.floor((low + high) / 2);
      if (detail(middle)?.derived_memory != null) high = middle;
      else low = middle + 1;
    }
    const atBoundary = detail(low);
    const belowBoundary = detail(low - 1);
    expect(atBoundary?.derived_memory).toEqual(expect.any(Object));
    expect(Buffer.byteLength(JSON.stringify(atBoundary))).toBeLessThanOrEqual(
      low,
    );
    expect(belowBoundary?.derived_memory ?? null).toBeNull();
    expect(belowBoundary?.diagnostics).toContain("detail_rows_omitted");
    expect(
      belowBoundary === undefined
        ? 0
        : Buffer.byteLength(JSON.stringify(belowBoundary)),
    ).toBeLessThanOrEqual(low - 1);
  });

  it("truncates report rows before exceeding its JSON byte budget", () => {
    const bytes = nativeAotPeFixture();
    const sha = nativeAotPeDigest(bytes);
    const complete = parseNativeAotPe(bytes, sha, REPORT_BUDGET);
    const fullBytes = Buffer.byteLength(JSON.stringify(complete.summary));
    let budget = fullBytes - 1;
    let summary: ReturnType<typeof parseNativeAotPe>["summary"] | undefined;
    while (budget > 0) {
      try {
        const candidate = parseNativeAotPe(bytes, sha, budget);
        if (candidate.summary.truncated) {
          summary = candidate.summary;
          break;
        }
      } catch (cause: unknown) {
        expect(cause).toBeInstanceOf(AnalysisResourceConstraintError);
        expect(cause).toMatchObject({
          diagnostics: { code: "summary_exceeds_budget" },
          retryable: false,
        });
      }
      budget--;
    }
    if (summary === undefined)
      throw new Error("No partial summary budget found");
    expect(summary.truncated).toBe(true);
    expect(
      (summary.types_omitted ?? 0) +
        (summary.frozen_strings_omitted ?? 0) +
        (summary.coverage.scan_bytes_omitted ?? 0) +
        (summary.coverage.frozen_scan_bytes_omitted ?? 0),
    ).toBeGreaterThan(0);
    expect(Buffer.byteLength(JSON.stringify(summary))).toBeLessThanOrEqual(
      budget,
    );
  });
});

it("retains the index memory refusal after successful hydration", () => {
  const bytes = nativeAotPeFixture();
  const report = parseNativeAotPe(
    bytes,
    nativeAotPeDigest(bytes),
    REPORT_BUDGET,
    undefined,
    {
      sourceBytes: bytes.length,
      workUnits: 65536,
      workingMemoryBytes: 16,
    },
  ).summary;
  expect(report.derived_overlay).toMatchObject({
    address: "0x140002380",
    size_bytes: 1,
    sha256: nativeAotPeDigest(Buffer.alloc(1)),
  });
  expect(report.diagnostics).toEqual([]);
  expect(report.reason).toMatchObject({ code: "system_object_root_unproven" });
  expect(report.coverage.truncation_reason).toBe("working-memory-budget");
});

it("reports a frozen-string scan stopped during a budgeted image read", () => {
  const bytes = nativeAotPeFixture();
  const sha = nativeAotPeDigest(bytes);
  const limits = {
    sourceBytes: bytes.length,
    workUnits: 3260,
    workingMemoryBytes: 64 * 1024,
  };
  const complete = parseNativeAotPe(bytes, sha, REPORT_BUDGET).summary;
  expect(complete.status).toBe("complete");
  expect(complete.frozen_strings).not.toHaveLength(0);
  const partial = parseNativeAotPe(
    bytes,
    sha,
    REPORT_BUDGET,
    undefined,
    limits,
  ).summary;
  expect(partial).toMatchObject({
    status: "partial",
    truncated: true,
    reason: { code: "truncated", truncation_reason: "work-unit-budget" },
    coverage: { truncation_reason: "work-unit-budget" },
  });
  expect(partial.frozen_strings).toEqual(complete.frozen_strings);
});

it.each([
  { kind: "a surrogate pair", value: "😀", equivalent: "éé", prefixUnit: 0 },
  {
    kind: "an unpaired high surrogate",
    value: "\ud83dA",
    equivalent: "\u0001A",
    prefixUnit: 0xdc00,
  },
  {
    kind: "an unpaired low surrogate",
    value: "A\ude00",
    equivalent: "A\u0001",
    prefixUnit: 0,
  },
])(
  "charges the exact JSON bytes for frozen UTF-16 with $kind",
  ({ value, equivalent, prefixUnit }) => {
    const parse = (text: string) => {
      const bytes = nativeAotPeFixture();
      bytes.writeUInt16LE(prefixUnit, 2);
      const frozenObject = 0x900;
      const data = Buffer.from(text, "utf16le");
      bytes.writeUInt32LE(text.length, frozenObject + 8);
      data.copy(bytes, frozenObject + 12);
      bytes.writeUInt16LE(0, frozenObject + 12 + data.length);
      const sha = nativeAotPeDigest(bytes);
      return (budget: number) => parseNativeAotPe(bytes, sha, budget).summary;
    };
    expect(Buffer.byteLength(JSON.stringify(value))).toBe(
      Buffer.byteLength(JSON.stringify(equivalent)),
    );
    const control = parse(equivalent);
    let low = 0;
    let high = REPORT_BUDGET;
    while (low < high) {
      const middle = Math.floor((low + high) / 2);
      try {
        if (control(middle).frozen_strings.length > 0) high = middle;
        else low = middle + 1;
      } catch (cause) {
        expect(cause).toMatchObject({
          diagnostics: { code: "summary_exceeds_budget" },
        });
        low = middle + 1;
      }
    }
    expect(control(low).frozen_strings).toEqual([
      { address: "0x140002300", value: equivalent },
    ]);
    const subject = parse(value);
    const atBoundary = subject(low);
    expect(atBoundary.frozen_strings).toEqual([
      { address: "0x140002300", value },
    ]);
    expect(Buffer.byteLength(JSON.stringify(atBoundary))).toBeLessThanOrEqual(
      low,
    );
    expect(subject(low - 1).frozen_strings).toEqual([]);
  },
);
