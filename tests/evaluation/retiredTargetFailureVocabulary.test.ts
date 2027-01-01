import { expect, it } from "vitest";
import { usesRetiredTargetFailureVocabulary } from "../../scripts/verify/retired-target-failure-vocabulary.mjs";

it.each([
  [
    "the unsupported-target error class",
    "throw new AnalysisUnsupportedTargetError(op, path);",
  ],
  [
    "the malformed-target error class",
    "instanceof AnalysisMalformedTargetError",
  ],
  ["the Mach-O issue struct", "type T = MachoReadIssue | null;"],
  ["the FAT range issue struct", "const r: FatSliceRangeIssue = x;"],
  [
    "a standalone name after a longer identifier",
    "type ExtendedMachoReadIssue = MachoReadIssue;",
  ],
  [
    "a retired error after an unrelated target error",
    "const later = OtherTargetError ?? AnalysisMalformedTargetError;",
  ],
  ["the retired detail field", "details.format_failure"],
  [
    "a quoted reason after a longer detail field",
    "details.format_failure_count; failure.reason === 'format'",
  ],
  ["a TypeScript format reason", '{ reason: "format", detail }'],
  ["a format reason comparison", 'if (failure.reason === "format") {}'],
  ["a format reason on a worker wire", '{"reason": "format", "detail": "x"}'],
  [
    "a Python bridge format failure",
    'raise LayoutFailure("format", "bad header")',
  ],
  [
    "the old ESP failure declaration",
    'readonly kind: "format" | "unsupported";',
  ],
  ["a single-quoted format reason", "details = { reason: 'format' }"],
  ["a format kind after a model kind", 'type K = "truncated" | "format";'],
  [
    "a Python format reason equality",
    'if failure.reason == "format": raise LayoutFailure()',
  ],
  [
    "a Python negated format reason comparison",
    'if failure.reason != "format": raise LayoutFailure()',
  ],
  [
    "a reversed format reason comparison",
    'if ("format" === failure.reason) {}',
  ],
  [
    "a reversed format reason comparison through an optional chain",
    'if ("format" !== failure?.reason) {}',
  ],
  [
    "a reversed format reason comparison through an indexed receiver",
    'if ("format" === failures[0].reason) {}',
  ],
  [
    "a reversed format reason comparison through a call",
    'if ("format" === getFailure().reason) {}',
  ],
  [
    "a reversed loose format reason comparison",
    "if ('format' == failure.reason) {}",
  ],
])("rejects %s", (_label, source) => {
  expect(usesRetiredTargetFailureVocabulary(source)).toBe(true);
});

it.each([
  ["a longer issue name", "type ExtendedMachoReadIssue = unknown;"],
  ["a longer detail field", "details.format_failure_count"],
  ["an unrelated reason prefix", "reason: 'formatting'"],
  ["a desktop draft change kind", 'return { kind: "format" };'],
  ["a field list", 'Pick<ArtifactNode, "format" | "architecture">'],
  ["a CLI option union", 'option: "format" | "filter-output"'],
  ["the model's own fields", '{ kind: "malformed", format: "esp-image" }'],
  [
    "a reversed comparison of another field",
    'if ("format" === failure.kind) {}',
  ],
  [
    "a reversed comparison of another field through a call",
    'if ("format" === getFailure().kind) {}',
  ],
  [
    "a comparison of another reason value",
    'if (failure.reason === "malformed") {}',
  ],
])("accepts %s", (_label, source) => {
  expect(usesRetiredTargetFailureVocabulary(source)).toBe(false);
});
