import { expect, it } from "vitest";
import { projectAnalysisView } from "../domain/analysisView/analysisView.js";
import { analysisViewRequestSchema } from "../domain/analysisView/analysisViewRequest.js";
import { ANALYSIS_VIEW_PAGE_BYTES } from "../domain/analysisView/analysisViewErrors.js";
import { pythonPycLimitsSchema } from "../domain/python/pythonPyc.js";
import { marshalCode, pythonPycWithCode } from "./PythonPyc.fixture.js";
import { parsePythonPyc } from "./PythonPycParser.js";
it("continues filtered pythonPyc rows within the retained view byte budget", () => {
  const count = 40;
  const name = "long" + "x".repeat(32 * 1024);
  const digest = "a".repeat(64);
  const bytes = pythonPycWithCode(3531, "py311", {
    consts: Array.from({ length: count }, () =>
      marshalCode("py311", { name: "nested" }),
    ),
  });
  const artifact = {
    path: "/fixture.pyc",
    sha256: digest,
    bytes: bytes.length,
  };
  const parsed = parsePythonPyc(
    bytes,
    artifact,
    pythonPycLimitsSchema.parse({}),
  );
  const rows = parsed.code_objects.map((row, index) => ({
    ...row,
    name: index === 0 ? "skip" : name,
  }));
  const report = { ...parsed, code_objects: rows };
  const read = (offset: number) => {
    const result = projectAnalysisView(
      {
        evidenceId: `ev_${digest}`,
        operation: "inspect_python_pyc",
        predicateType: "https://morluto.com/rea/analysis/v1",
        normalizedResult: report,
        limitations: [],
      },
      analysisViewRequestSchema.parse({
        ...{
          kind: "python-pyc",
          collection: "code_objects",
          fields: ["name"],
          names: [name],
        },
        offset,
        limit: count,
      }),
    );
    if (!result.ok) throw result.error;
    expect(Buffer.byteLength(JSON.stringify(result.value))).toBeLessThanOrEqual(
      ANALYSIS_VIEW_PAGE_BYTES,
    );
    return result.value as {
      items: { source_index: number }[];
      coverage: { next_offset: number | null; total: number };
    };
  };
  const first = read(0);
  expect(first.items.length).toBeGreaterThan(0);
  expect(first.items.length).toBeLessThan(count);
  expect(first.coverage).toMatchObject({
    total: count,
    next_offset: first.items.length,
  });
  const last = read(first.items.length);
  expect(
    [...first.items, ...last.items].map((item) => item.source_index),
  ).toEqual(Array.from({ length: count }, (_, index) => index + 1));
  expect(last.coverage).toMatchObject({ total: count, next_offset: null });
});
