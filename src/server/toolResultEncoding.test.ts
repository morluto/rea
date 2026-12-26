import { describe, expect, it } from "vitest";
import { fc, it as fcIt } from "@fast-check/vitest";

import type { JsonValue } from "../domain/jsonValue.js";
import { AnalysisResourceConstraintError } from "../domain/analysisErrorCore.js";
import { projectAnalysisError } from "../domain/analysisErrorProjection.js";
import {
  carriesTargetContentMarker,
  encodeToolResult,
  errorTextWireBytes,
  measureMcpResultWithinBudget,
  measureMcpResultWithinBudgetCooperatively,
  mcpResultStringAllowance,
  MCP_RESULT_STRING_LIMIT,
  TARGET_CONTENT_RESULT_META,
} from "./toolResultEncoding.js";

const projectedResult = (candidate: JsonValue) => ({
  content: [{ type: "text", text: JSON.stringify(candidate) }],
  structuredContent: candidate,
});

const expectStructuredEncoding = (
  candidate: JsonValue,
  wire = JSON.stringify(projectedResult(candidate)),
) => {
  const bytes = Buffer.byteLength(wire);
  expect(encodeToolResult(candidate, bytes)).toEqual({
    ok: true,
    text: JSON.stringify(candidate),
    bytes,
  });
  expect(encodeToolResult(candidate, bytes - 1)).toMatchObject({
    ok: false,
    bytesAtLeast: bytes,
    codeUnitsAtLeast: wire.length,
    constraint: "receive-buffer",
  });
};

describe("MCP result encoding budget", () => {
  it.each([
    { result: ["中文", "😀", "\ud800", '"\\\n'] },
    { result: ['"'.repeat(64), "x".repeat(70_000), "\\😀".repeat(8192)] },
    { result: "\\".repeat(64) + "é".repeat(70_000) + '"\n\ud800' },
    { result: "x".repeat(8191) + "😀" + '中文\n"'.repeat(20000) },
    { result: { ['"é😀\u0000\\\ud800'.repeat(8_201)]: "end" } },
  ])(
    "counts actual UTF-8 structured and escaped text bytes",
    async (candidate) => {
      const result = projectedResult(candidate);
      const wire = JSON.stringify(result);
      const expected = Buffer.byteLength(wire);
      expect(measureMcpResultWithinBudget(result, expected)).toEqual({
        ok: true,
        bytes: expected,
      });
      expect(measureMcpResultWithinBudget(result, expected - 1)).toEqual({
        ok: false,
        bytesAtLeast: expected,
        constraint: "receive-buffer",
      });
      const signal = new AbortController().signal;
      await expect(
        measureMcpResultWithinBudgetCooperatively(result, expected, signal),
      ).resolves.toEqual({ ok: true, bytes: expected });
      await expect(
        measureMcpResultWithinBudgetCooperatively(result, expected - 1, signal),
      ).resolves.toEqual({
        ok: false,
        bytesAtLeast: expected,
        constraint: "receive-buffer",
      });
      expectStructuredEncoding(candidate, wire);
    },
  );

  it.each([
    { error: { code: "invalid_request", message: '中文"\n'.repeat(30000) } },
    { error: { message: "😀\ud800" } },
  ])(
    "counts escaped text and the error flag for error delivery",
    async (candidate) => {
      const errorBytes = Buffer.byteLength(
        JSON.stringify({
          content: [{ type: "text", text: JSON.stringify(candidate) }],
          isError: true,
        }),
      );
      const { signal } = new AbortController();
      await expect(
        errorTextWireBytes(candidate, errorBytes, signal),
      ).resolves.toBe(errorBytes);
      await expect(
        errorTextWireBytes(candidate, errorBytes - 1, signal),
      ).resolves.toBeGreaterThan(errorBytes - 1);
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

  it("stops measuring an over-budget message before reading later tools", () => {
    const result = {
      tools: [
        { name: "first", description: "x".repeat(512) },
        {
          get name(): string {
            throw new Error("read beyond the page budget");
          },
        },
      ],
    };
    const measured = measureMcpResultWithinBudget(result, 128);
    expect(measured.ok).toBe(false);
    if (!measured.ok) expect(measured.bytesAtLeast).toBeGreaterThan(128);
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
      expectStructuredEncoding({ value: sample });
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
      expectStructuredEncoding({ [sample]: sample });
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
    for (const sample of edgeStrings) expectStructuredEncoding({ sample });
  });
});
