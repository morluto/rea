import { uint32LE } from "../native/BinaryInteger.fixture.js";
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

it("preserves an oversized parsed code object and continues in source order", () => {
  const large = "q".repeat(ANALYSIS_VIEW_PAGE_BYTES);
  const qualname = Buffer.from(large, "utf8");
  const bytes = pythonPycWithCode(3531, "py311", {
    consts: [
      marshalCode("py311", { name: "selected", qualname: "before" }),
      marshalCode("py311", { name: "excluded" }),
      marshalCode("py311", {
        name: "selected",
        qualnameObject: Buffer.concat([
          Buffer.from([0x75]),
          uint32LE(qualname.length),
          qualname,
        ]),
      }),
      marshalCode("py311", { name: "selected", qualname: "after" }),
    ],
  });
  const digest = "a".repeat(64);
  const report = parsePythonPyc(
    bytes,
    { path: "/fixtures/oversized.pyc", sha256: digest, bytes: bytes.length },
    pythonPycLimitsSchema.parse({}),
  );
  expect(report.code_objects[3]?.qualname).toBe(large);
  const parent = {
    evidenceId: `ev_${digest}`,
    operation: "inspect_python_pyc",
    predicateType: "https://morluto.com/rea/analysis/v1",
    normalizedResult: report,
    limitations: [],
  };
  const read = (
    offset: number,
    selection: { fields?: string[]; names?: string[] } = {},
  ) => {
    const result = projectAnalysisView(
      parent,
      analysisViewRequestSchema.parse({
        kind: "python-pyc",
        collection: "code_objects",
        names: ["selected"],
        indices: [4, 1, 3, 0, 3, 9999],
        offset,
        limit: 20,
        ...selection,
      }),
    );
    if (!result.ok) throw result.error;
    if (result.value.kind !== "python-pyc")
      throw new Error("Expected a Python pyc page");
    return result.value;
  };
  const first = read(0);
  expect(first.items.map((row) => row.source_index)).toEqual([1]);
  expect(first.coverage).toMatchObject({ total: 3, next_offset: 1 });
  const middle = read(1);
  expect(middle.items).toEqual([
    { ...report.code_objects[3], source_index: 3 },
  ]);
  expect(middle.coverage).toMatchObject({ total: 3, next_offset: 2 });
  const last = read(2);
  expect(last.items.map((row) => row.source_index)).toEqual([4]);
  expect(last.coverage).toMatchObject({ total: 3, next_offset: null });
  const projected = read(0, { fields: ["name"] });
  expect(projected.items).toEqual(
    [1, 3, 4].map((source_index) => ({ name: "selected", source_index })),
  );
  expect(projected.coverage).toMatchObject({ total: 3, next_offset: null });
  expect(Buffer.byteLength(JSON.stringify(projected))).toBeLessThanOrEqual(
    ANALYSIS_VIEW_PAGE_BYTES,
  );
  expect(read(0, { names: [] })).toMatchObject({
    items: [],
    coverage: { total: 0, next_offset: null },
  });
  expect(read(99)).toMatchObject({
    items: [],
    coverage: { total: 3, next_offset: null },
  });
});
