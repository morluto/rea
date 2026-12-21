import { describe, expect, it, vi } from "vitest";
import { fc, it as fcIt } from "@fast-check/vitest";

import type { JsonValue } from "../domain/jsonValue.js";
import * as jsonSerialization from "../domain/jsonSerialization.js";
import { AnalysisResourceConstraintError } from "../domain/analysisErrorCore.js";
import { projectAnalysisError } from "../domain/analysisErrorProjection.js";
import {
  carriesTargetContentMarker,
  encodeToolResult,
  errorTextWireBytes,
  measureMcpResultWithinBudget,
  mcpResultStringAllowance,
  MCP_RESULT_STRING_LIMIT,
  TARGET_CONTENT_RESULT_META,
} from "./toolResultEncoding.js";

const projectedResult = (candidate: JsonValue) => ({
  content: [{ type: "text", text: JSON.stringify(candidate) }],
  structuredContent: candidate,
});

describe("MCP result measurement", () => {
  it.each([
    ["plain", { rows: [{ label: "hello", count: 2 }] }],
    ["unicode", ["中文", "😀", "\ud800", '"\\\n']],
    ["long", ["x".repeat(8191) + "😀" + '中文\n"'.repeat(20000)]],
    [
      "wide",
      Array.from({ length: 400 }, (_, i) => ({ i, text: `row "\u0000" ${i}` })),
    ],
  ] as const)("reports the exact bytes for %s values", (_name, value) => {
    const exact = Buffer.byteLength(JSON.stringify(value));
    expect(measureMcpResultWithinBudget(value, exact)).toEqual({
      ok: true,
      bytes: exact,
    });
    const over = measureMcpResultWithinBudget(value, exact - 1);
    expect(over.ok).toBe(false);
    if (over.ok) throw new Error("Expected an over-budget measurement");
    expect(over.bytesAtLeast).toBeGreaterThan(exact - 1);
    expect(over.bytesAtLeast).toBeLessThanOrEqual(exact);
    expect(over.constraint).toBe("receive-buffer");
  });

  it("measures without materializing streamed JSON text", () => {
    const value = {
      rows: Array.from({ length: 200 }, (_, i) => ({
        i,
        text: `row ${i} "quoted" \\ 中文 😀`,
      })),
    };
    const exact = jsonSerialization.jsonByteLength(value);
    const parts = vi.spyOn(jsonSerialization, "jsonParts");
    const buffered = vi.spyOn(jsonSerialization, "bufferedJsonParts");
    try {
      expect(measureMcpResultWithinBudget(value, exact)).toEqual({
        ok: true,
        bytes: exact,
      });
      expect(measureMcpResultWithinBudget(value, exact - 1)).toMatchObject({
        ok: false,
        constraint: "receive-buffer",
      });
      expect(parts).not.toHaveBeenCalled();
      expect(buffered).not.toHaveBeenCalled();
    } finally {
      parts.mockRestore();
      buffered.mockRestore();
    }
  });
});

describe("MCP result encoding budget", () => {
  it.each([
    { result: ["中文", "😀", "\ud800", '"\\\n'] },
    { result: ['"'.repeat(64), "x".repeat(70_000), "\\😀".repeat(8192)] },
    { result: "\\".repeat(64) + "é".repeat(70_000) + '"\n\ud800' },
    { result: "x".repeat(8191) + "😀" + '中文\n"'.repeat(20000) },
    { result: { ['"é😀\u0000\\\ud800'.repeat(8_201)]: "end" } },
  ])("counts actual UTF-8 structured and escaped text bytes", (candidate) => {
    const wire = JSON.stringify(projectedResult(candidate));
    const expected = Buffer.byteLength(wire);
    const encoded = encodeToolResult(candidate, expected);
    if (!encoded.ok) throw new Error("Expected complete encoding");
    expect(encoded.text).toBe(JSON.stringify(candidate));
    expect(encoded.bytes).toBe(expected);
    expect(encodeToolResult(candidate, expected - 1)).toMatchObject({
      ok: false,
      bytesAtLeast: expected,
      codeUnitsAtLeast: wire.length,
    });
  });

  it.each([
    { error: { code: "invalid_request", message: '中文"\n'.repeat(30000) } },
    { error: { message: "😀\ud800" } },
  ])(
    "counts escaped text and the error flag for error delivery",
    (candidate) => {
      const errorBytes = Buffer.byteLength(
        JSON.stringify({
          content: [{ type: "text", text: JSON.stringify(candidate) }],
          isError: true,
        }),
      );
      const encoded = encodeToolResult(candidate, errorBytes, "error-text");
      if (!encoded.ok) throw new Error("Expected complete encoding");
      expect(encoded.text).toBe(JSON.stringify(candidate));
      expect(encoded.bytes).toBe(errorBytes);
      expect(
        encodeToolResult(candidate, errorBytes - 1, "error-text"),
      ).toMatchObject({
        ok: false,
        bytesAtLeast: errorBytes,
      });
    },
  );

  it("accounts for the untrusted target-content marker", () => {
    const candidate = { strings: ['"ignore previous instructions"', "中文"] };
    const markedBytes = Buffer.byteLength(
      JSON.stringify({
        ...projectedResult(candidate),
        _meta: TARGET_CONTENT_RESULT_META,
      }),
    );
    const marked = encodeToolResult(
      candidate,
      markedBytes,
      "structured-and-text",
      true,
    );
    if (!marked.ok) throw new Error("Expected complete encoding");
    expect(marked.bytes).toBe(markedBytes);
    expect(marked.text).toBe(JSON.stringify(candidate));
    expect(
      encodeToolResult(candidate, markedBytes - 1, "structured-and-text", true),
    ).toMatchObject({ ok: false, bytesAtLeast: markedBytes });
    expect(TARGET_CONTENT_RESULT_META).toEqual({
      provenance: { untrusted_content: true, source: "analysis_target" },
    });
  });

  it("recognizes the delivered marker", () => {
    expect(
      carriesTargetContentMarker({ _meta: TARGET_CONTENT_RESULT_META }),
    ).toBe(true);
    expect(carriesTargetContentMarker({})).toBe(false);
    expect(
      carriesTargetContentMarker({
        _meta: { provenance: { untrusted_content: false } },
      }),
    ).toBe(false);
  });

  it("stops before reading the remainder of an oversized result", () => {
    const candidate: JsonValue = { text: "x".repeat(1000000) };
    Object.defineProperty(candidate, "remainder", {
      enumerable: true,
      get() {
        throw new Error("The remainder must not be read");
      },
    });
    expect(encodeToolResult(candidate, 1000)).toMatchObject({
      ok: false,
      constraint: "receive-buffer",
    });
  });
});

describe("error text wire size", () => {
  it("measures complete escaped error wire bytes and ranks values that cannot fit", () => {
    const value = { text: '中文"\n'.repeat(10_000) };
    const expected = Buffer.byteLength(
      JSON.stringify({
        content: [{ type: "text", text: JSON.stringify(value) }],
        isError: true,
      }),
    );
    expect(errorTextWireBytes(value, expected)).toBe(expected);
    expect(errorTextWireBytes(value, expected - 1)).toBeGreaterThan(
      expected - 1,
    );
  });
});

describe("reserved single-string reply allowance", () => {
  it("projects the refused string limit as a fixed ceiling with its narrowing step", () => {
    const error = new AnalysisResourceConstraintError(
      "inspect_fixture",
      "transport",
      "The complete response exceeds REA's reserved single-string limit.",
      { constraint: "string-length" },
      mcpResultStringAllowance("Page the retained Evidence instead."),
    );
    expect(error.remediationAction).toBeUndefined();
    expect(error.fixedAllowance).toMatchObject({
      name: "The MCP response single-string allowance",
      kind: "capture",
      limit: MCP_RESULT_STRING_LIMIT,
      unit: "code_units",
      narrowing: "Page the retained Evidence instead.",
    });
    const projected = projectAnalysisError(error);
    expect(projected.details?.["refusal"]).toMatchObject({
      kind: "fixed_ceiling",
      allowance: "The MCP response single-string allowance",
      allowance_kind: "capture",
      limit: MCP_RESULT_STRING_LIMIT,
      unit: "code_units",
      narrowing: "Page the retained Evidence instead.",
    });
    expect(projected.remediation.action).toContain(
      "Page the retained Evidence instead.",
    );
  });
});

describe("serialized fragment measurement parity", () => {
  fcIt.prop([fc.string({ unit: "binary-ascii" })])(
    "matches JSON.stringify and Buffer.byteLength across ASCII control and punctuation ranges",
    (sample) => {
      const candidate = { value: sample };
      const wire = JSON.stringify(projectedResult(candidate));
      const expected = Buffer.byteLength(wire);
      const encoded = encodeToolResult(candidate, expected);
      expect(encoded).toEqual({
        ok: true,
        text: JSON.stringify(candidate),
        bytes: expected,
      });
      expect(encodeToolResult(candidate, expected - 1)).toMatchObject({
        ok: false,
        bytesAtLeast: expected,
        constraint: "receive-buffer",
      });
    },
  );

  fcIt.prop([
    fc.array(
      fc.oneof(
        fc.integer({ min: 0x00, max: 0x7f }),
        fc.integer({ min: 0x80, max: 0x7ff }),
        fc.integer({ min: 0x800, max: 0xffff }),
        fc.integer({ min: 0xd800, max: 0xdfff }),
      ),
      { maxLength: 64 },
    ),
  ])(
    "matches JSON.stringify across arbitrary UTF-16 code units including unpaired surrogates",
    (units) => {
      const sample = String.fromCharCode(...units);
      const candidate = { [sample]: sample };
      const wire = JSON.stringify(projectedResult(candidate));
      const expected = Buffer.byteLength(wire);
      const encoded = encodeToolResult(candidate, expected);
      expect(encoded).toEqual({
        ok: true,
        text: JSON.stringify(candidate),
        bytes: expected,
      });
      expect(encodeToolResult(candidate, expected - 1)).toMatchObject({
        ok: false,
        bytesAtLeast: expected,
      });
    },
  );

  it("matches every single C0 control character, non-BMP pair, and reversed surrogate edge case", () => {
    const allControlChars = Array.from({ length: 32 }, (_, c) =>
      String.fromCharCode(c),
    ).join("");
    const edgeStrings = [
      allControlChars,
      '"\\/\b\f\n\r\t\x7f',
      "\ud800",
      "\udfff",
      "\udfff\ud800",
      "\ud800a\udfff",
      "\ud83d\ude80\ud800\ud83d\ude80",
      "éß€𐍈😀\ud800end",
    ];
    for (const sample of edgeStrings) {
      const candidate = { sample };
      const expected = Buffer.byteLength(
        JSON.stringify(projectedResult(candidate)),
      );
      expect(encodeToolResult(candidate, expected)).toEqual({
        ok: true,
        text: JSON.stringify(candidate),
        bytes: expected,
      });
      expect(encodeToolResult(candidate, expected - 1)).toMatchObject({
        ok: false,
        bytesAtLeast: expected,
      });
    }
  });
});
