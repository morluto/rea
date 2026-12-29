import { expect, it } from "vitest";

import type { AnalysisViewParent } from "./analysisViewParent.js";
import {
  procedureReferenceViewRequests,
  projectNativeProcedureReferencesView,
} from "./nativeProcedureReferencesView.js";

const PAGE_BYTES = 1024 * 1024;
const selected = {
  address: "0x1000",
  name: "selected",
  classification: null,
  body: { available: false as const, reason: "not reported" },
};
const parentFor = (
  references: readonly Record<string, unknown>[],
  procedure = selected,
): AnalysisViewParent => ({
  evidenceId: `ev_${"a".repeat(64)}`,
  operation: "procedure_references",
  predicateType: "rea.analysis",
  limitations: [],
  parameters: {},
  normalizedResult: {
    procedure,
    direction: "outgoing",
    reference_kinds_available: false,
    unresolved_calls: [],
    references,
  },
});
const edge = (
  sourceAddress: string,
  target: Record<string, unknown> | null,
  source: typeof selected | null = selected,
) => ({
  source_address: sourceAddress,
  target_address: "0x2000",
  source_procedure: source,
  target_procedure: target,
  kind: { available: false as const, reason: "not reported" },
});
const referencePage = (
  references: readonly Record<string, unknown>[],
  limit: number,
  procedure = selected,
) => {
  const projected = projectNativeProcedureReferencesView(
    parentFor(references, procedure),
    procedureReferenceViewRequests.references.parse({
      kind: "native-procedure-references",
      collection: "references",
      offset: 0,
      limit,
    }),
  );
  if (!projected.ok) throw projected.error;
  if (projected.value.kind !== "native-procedure-references")
    throw new Error("Expected a procedure-reference page");
  if (projected.value.items.collection !== "references")
    throw new Error("Expected reference rows");
  return { ...projected.value, items: projected.value.items };
};
const pageBytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value));

it("keeps the selected byte range in the summary", () => {
  const parent = parentFor([]);
  const range = { start: "0x1000", end: "0x103f" };
  const projected = projectNativeProcedureReferencesView(
    {
      ...parent,
      normalizedResult: {
        procedure: selected,
        direction: "incoming",
        reference_kinds_available: true,
        unresolved_calls: [],
        references: [],
        range,
      },
    },
    { kind: "summary" },
  );
  if (!projected.ok) throw projected.error;
  expect(projected.value.summary).toMatchObject({ range, reference_count: 0 });
});

it("omits an endpoint that no accepted row uses", () => {
  const page = referencePage(
    [
      edge("0x1001", null),
      edge("0x1002", {
        ...selected,
        address: "0x3000",
        name: "x".repeat(1_048_000),
      }),
    ],
    8,
  );
  expect(page.byte_limited).toBe(true);
  expect(page.items.rows).toHaveLength(1);
  expect(page.items.endpoints).toEqual([]);
  expect(pageBytes(page)).toBeLessThanOrEqual(PAGE_BYTES);
});

it("recognizes a multibyte selected procedure after the page is partly full", () => {
  const multibyte = {
    ...selected,
    name: "雪".repeat(200_000),
  };
  const filler = {
    ...selected,
    address: "0x3000",
    name: "y".repeat(150_000),
  };
  const page = referencePage(
    [edge("0x1001", filler, null), edge("0x1002", multibyte, null)],
    8,
    multibyte,
  );
  expect(page.items.rows).toHaveLength(2);
  expect(page.items.rows[1]?.target_procedure).toEqual({
    kind: "selected-procedure",
  });
  expect(page.items.endpoints).toHaveLength(1);
});

it("counts distinct shared endpoints inside the page allowance", () => {
  const page = referencePage(
    Array.from({ length: 40 }, (_, index) =>
      edge(`0x${(0x2000 + index).toString(16)}`, {
        ...selected,
        address: `0x${(0x8000 + index).toString(16)}`,
        name: "endpoint".repeat(4_000),
      }),
    ),
    40,
  );
  expect(page.byte_limited).toBe(true);
  expect(page.items.endpoints).toHaveLength(page.items.rows.length);
  expect(pageBytes(page)).toBeLessThanOrEqual(PAGE_BYTES);
});
