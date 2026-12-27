import { describe, expect, it, vi } from "vitest";
import {
  estimateJsonStorage,
  estimateJsonArrayScalarEntry,
  requireAuthenticationHeadroom,
} from "./JsonAuthenticationHeadroom.js";
import { AnalysisResourceConstraintError } from "../domain/analysisErrorCore.js";
import { projectAnalysisError } from "../domain/analysisErrorProjection.js";
import * as jsonSerialization from "../domain/jsonSerialization.js";

it("stops a bounded representation scan before visiting an over-budget tail", () => {
  const value = {
    first: "x".repeat(1_024),
    get tail() {
      throw new Error("The rejected representation must not read its tail");
    },
  };
  const measured = estimateJsonStorage(value, {
    maximumValueBytes: 512,
    includeSerialized: false,
  });
  expect(measured.valueBytes).toBeGreaterThan(512);
});

it("measures escaped storage across surrogate and chunk boundaries", () => {
  const value = {
    text: "path\n" + "a".repeat(8190) + "😀" + "\t中".repeat(5000),
    dense: "\0".repeat(8192) + '"\\\ud800',
  };
  expect(estimateJsonStorage(value).serializedUtf16Bytes).toBe(
    JSON.stringify(value).length * 2,
  );
});

it("measures storage without sizing serialized text when disabled", () => {
  const value = [{ a: [1, 2] }, ['a"é\ud800', { "\t": true }], { c: [] }];
  expect(estimateJsonStorage(value)).toEqual({
    valueBytes: 1326,
    serializedUtf16Bytes: JSON.stringify(value).length * 2,
  });
  expect(estimateJsonStorage(value, { includeSerialized: false })).toEqual({
    valueBytes: 1326,
    serializedUtf16Bytes: 0,
  });
  expect(
    estimateJsonStorage(value, {
      maximumValueBytes: 562,
      includeSerialized: false,
    }),
  ).toEqual({ valueBytes: 722, serializedUtf16Bytes: 0 });
});

it("checks escaped complete JSON against serialization capacity independently of heap", () => {
  const value = {
    normalized_result: { wat: '\0"\\😀'.repeat(30), imports: ["\0"] },
    raw_result: null,
  };
  const encodedLength = JSON.stringify(value).length;
  const options = {
    operation: "inspect_wasm_artifact",
    path: "/module.wasm",
    description: "Complete WASM Evidence cannot be assembled",
    availableBytes: Number.MAX_SAFE_INTEGER,
  };
  const rejected = requireAuthenticationHeadroom(value, {
    ...options,
    serializedCodeUnitLimit: encodedLength - 1,
  });
  expect(rejected).toMatchObject({
    ok: false,
    error: {
      retryable: false,
      fixedAllowance: {
        name: "The single-string JSON serialization limit",
        kind: "report",
        limit: encodedLength - 1,
        unit: "code_units",
        narrowing: "Reduce the selected facts before serialization.",
      },
      reportedLimits: {
        serialized_json_code_units: encodedLength,
        maximum_serialized_json_code_units: encodedLength - 1,
      },
    },
  });
  expect(
    requireAuthenticationHeadroom(value, {
      ...options,
      serializedCodeUnitLimit: encodedLength,
    }),
  ).toEqual({ ok: true, value: undefined });
});

it.each(["inspect_analysis_view", "inspect_wasm_artifact"])(
  "projects REA process heap recovery during %s",
  (operation) => {
    const result = requireAuthenticationHeadroom(
      { result: "synthetic" },
      {
        operation,
        path: "/fixture.json",
        description: "Cannot authenticate",
        availableBytes: 0,
      },
    );
    if (result.ok) throw new Error("Expected authentication refusal");
    for (const caller of ["invocation", "continuing"] as const) {
      const error = projectAnalysisError(result.error, caller);
      expect(error).toMatchObject({
        code: "resource_constraint",
        retry_class: "change_first",
      });
      expect(error.remediation.action).toContain(
        "heap headroom in the REA process",
      );
      expect(error.remediation.action).toContain(
        "--max-old-space-size=<MiB> on the Node command",
      );
      expect(error.remediation.action).toContain(
        "If the command does not set a heap flag",
      );
    }
  },
);

describe("JSON authentication headroom", () => {
  it("skips escape counting with ample headroom and reports exact limits near capacity", () => {
    const value = {
      ["name\ud800"]: [null, 5e-324, '\0"\\😀\ud800'.repeat(24)],
    };
    const additional = { valueBytes: 1_024, serializedUtf16Bytes: 18 };
    const valueBytes =
      estimateJsonStorage(value).valueBytes + additional.valueBytes;
    const serializedCodeUnits =
      JSON.stringify(value).length + additional.serializedUtf16Bytes / 2;
    const requiredBytes = (valueBytes + serializedCodeUnits * 2) * 2;
    const request = {
      operation: "compare_bundles",
      path: "/fixtures/left.json",
      description: "Cannot authenticate",
      additional,
    };
    const countEscapes = vi.spyOn(jsonSerialization, "jsonStringCodeUnits");
    try {
      expect(
        requireAuthenticationHeadroom(value, {
          ...request,
          availableBytes: 1_000_000,
          serializedCodeUnitLimit: 100_000,
        }),
      ).toEqual({ ok: true, value: undefined });
      expect(countEscapes).not.toHaveBeenCalled();

      expect(
        requireAuthenticationHeadroom(value, {
          ...request,
          availableBytes: requiredBytes,
          serializedCodeUnitLimit: serializedCodeUnits,
        }),
      ).toEqual({ ok: true, value: undefined });
      expect(countEscapes).toHaveBeenCalled();
      expect(
        requireAuthenticationHeadroom(value, {
          ...request,
          availableBytes: requiredBytes - 1,
          serializedCodeUnitLimit: serializedCodeUnits,
        }),
      ).toMatchObject({
        ok: false,
        error: {
          reportedLimits: {
            projected_value_bytes: valueBytes,
            serialized_json_utf16_bytes: serializedCodeUnits * 2,
            authentication_bytes: requiredBytes,
            available_heap_bytes: requiredBytes - 1,
          },
        },
      });
    } finally {
      countEscapes.mockRestore();
    }
  });

  it("measures source IDs without first constructing their array", () => {
    const values = ["ev_123", null, 'escaped"\n😀'];
    const empty = estimateJsonStorage({ evidence_links: [] });
    const incremental = values.reduce((total, value, index) => {
      const entry = estimateJsonArrayScalarEntry(value, index > 0);
      return {
        valueBytes: total.valueBytes + entry.valueBytes,
        serializedUtf16Bytes:
          total.serializedUtf16Bytes + entry.serializedUtf16Bytes,
      };
    }, empty);
    expect(incremental.valueBytes).toBe(
      estimateJsonStorage({ evidence_links: values }).valueBytes,
    );
    expect(incremental.serializedUtf16Bytes).toBe(
      Buffer.byteLength(JSON.stringify({ evidence_links: values }), "utf16le"),
    );
  });

  it("accounts for parsed and escaped storage reserved by a caller", () => {
    const value = { result: "small" };
    const request = {
      operation: "address_name",
      path: "recovery",
      description: "Cannot authenticate",
      availableBytes: 18_000,
    };
    const additional = { valueBytes: 8192, serializedUtf16Bytes: 2048 };
    expect(requireAuthenticationHeadroom(value, request)).toEqual({
      ok: true,
      value: undefined,
    });
    const actual = requireAuthenticationHeadroom(value, {
      ...request,
      additional,
    });
    expect(actual).toMatchObject({
      ok: false,
      error: {
        resource: "memory",
        reportedLimits: {
          serialized_json_utf16_bytes:
            Buffer.byteLength(JSON.stringify(value), "utf16le") + 2048,
          available_heap_bytes: 18_000,
        },
      },
    });
    expect(
      requireAuthenticationHeadroom(value, {
        ...request,
        additional,
        availableBytes: 24_000,
      }),
    ).toEqual({ ok: true, value: undefined });
  });

  it("sizes repeated escaped property names and names beyond the key encoder window", () => {
    const key = 'quoted"\\\n😀\ud800';
    const longKey = key.repeat(4_096);
    const rows = [{ [key]: 1 }, { [longKey]: null }, { [key]: 3 }];

    expect(estimateJsonStorage(rows).serializedUtf16Bytes).toBe(
      JSON.stringify(rows).length * 2,
    );
  });

  it("does not queue every row while deciding whether a wide report can fit", () => {
    let pending = 0;
    const rows: { admission_probe: boolean }[] = [];
    for (let index = 0; index < 512; index++) {
      const row = {
        get admission_probe() {
          pending--;
          return true;
        },
      };
      Object.defineProperty(rows, index, {
        enumerable: true,
        get: () => {
          if (++pending > 32)
            throw new Error(
              "Admission queued report rows before refusing their allocation",
            );
          return row;
        },
      });
    }
    const value = { rows };
    const result = requireAuthenticationHeadroom(value, {
      operation: "inspect_managed_members",
      path: "/tmp/parent.json",
      description: "Cannot authenticate",
      availableBytes: 0,
    });
    expect(pending).toBe(0);
    expect(result).toMatchObject({
      ok: false,
      error: {
        _tag: "AnalysisResourceConstraintError",
        reportedLimits: {
          serialized_json_utf16_bytes: JSON.stringify(value).length * 2,
        },
      },
    });
  });
});

it.each([
  ["control characters", { text: "\u0000\u0001\b\t\n\f\r".repeat(2000) }],
  [
    "escaped keys",
    { ['\u0000\\"'.repeat(2000)]: [true, false, null, -0, 1e30] },
  ],
  ["surrogate boundaries", { text: "😀\ud800x\udfff".repeat(2000) }],
])("reserves actual escaped JSON storage for %s", (_label, value) => {
  const allowance = 64 * 1024;
  const result = requireAuthenticationHeadroom(value, {
    operation: "inspect_analysis_view",
    path: "/tmp/bundle.json",
    description: "Cannot authenticate bundle",
    availableBytes: allowance,
  });
  if (result.ok) throw new Error("Expected authentication refusal");
  expect(result.error).toBeInstanceOf(AnalysisResourceConstraintError);
  expect(result.error.reportedLimits?.projected_value_bytes).toBeLessThan(
    allowance / 2,
  );
  expect(result).toMatchObject({
    ok: false,
    error: {
      _tag: "AnalysisResourceConstraintError",
      reportedLimits: {
        available_heap_bytes: allowance,
        serialized_json_utf16_bytes: JSON.stringify(value).length * 2,
      },
    },
  });
});
