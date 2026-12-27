import { z } from "zod";
import {
  devicetreeConsistencyIssueSteps,
  devicetreeNodeSchema,
  devicetreePropertySchema,
  devicetreeSchema,
  type Devicetree,
} from "../firmware/devicetree.js";
import {
  checkRowsSteps,
  checkValueAtPath,
  createCollectionCheckpoint,
} from "../zodCollectionSteps.js";
import { createReportStepsReader } from "./analysisViewParent.js";

const rowsInput = z.transform((value, context): unknown[] => {
  if (Array.isArray(value)) return value;
  context.addIssue({ code: "invalid_type", expected: "array", input: value });
  return z.NEVER;
});
const fields = devicetreeSchema.shape;
const summaryInput = fields.summary.extend({
  compatible: rowsInput.nullable(),
  aliases: rowsInput,
});
const reportInput = z.strictObject({
  ...fields,
  summary: summaryInput,
  nodes: rowsInput,
  reservations: rowsInput,
  references: rowsInput,
  limitations: rowsInput,
});
const nodeInput = devicetreeNodeSchema.extend({ properties: rowsInput });
const derivedSchema = devicetreePropertySchema.shape.derived;
const propertyInput = devicetreePropertySchema.extend({
  derived: derivedSchema.extend({
    strings: rowsInput.nullable(),
    cells: rowsInput.nullable(),
    reg: rowsInput.nullable(),
  }),
});

type Path = readonly PropertyKey[];
type SummaryFacts = Pick<
  Devicetree,
  "artifact" | "header" | "summary" | "coverage"
> & {
  reservation_count: number;
  reference_count: number;
  unresolved_reference_count: number;
};

export const readDevicetreeSummary = createReportStepsReader<{
  summary: SummaryFacts;
  limitations: string[];
}>(function* (source) {
  const report = reportInput.safeParse(source);
  if (!report.success) return report;
  const issues: z.core.$ZodIssue[] = [];
  const checkpoint = createCollectionCheckpoint();
  const input = report.data;

  function* readRows<Value>(
    schema: z.ZodArray<z.ZodType<Value>>,
    values: unknown[],
    path: Path,
    read?: (value: unknown, path: Path) => Generator<void, Value | undefined>,
  ): Generator<void, Value[]> {
    const rows: Value[] = [];
    yield* checkRowsSteps(
      schema,
      values,
      path,
      issues,
      function* (value, rowPath) {
        const row =
          read === undefined
            ? checkValueAtPath(schema.element, value, rowPath, issues)
            : yield* read(value, rowPath);
        if (row !== undefined) rows.push(row);
      },
      checkpoint,
    );
    return rows;
  }

  function* readNullableRows<Value>(
    schema: z.ZodArray<z.ZodType<Value>>,
    values: unknown[] | null,
    path: Path,
  ): Generator<void, Value[] | null> {
    return values === null ? null : yield* readRows(schema, values, path);
  }

  function* readProperty(
    value: unknown,
    path: Path,
  ): Generator<void, z.output<typeof devicetreePropertySchema> | undefined> {
    const property = checkValueAtPath(propertyInput, value, path, issues);
    if (property === undefined) return undefined;
    const { derived } = property;
    return {
      ...property,
      derived: {
        confidence: derived.confidence,
        strings: yield* readNullableRows(
          derivedSchema.shape.strings.unwrap(),
          derived.strings,
          [...path, "derived", "strings"],
        ),
        cells: yield* readNullableRows(
          derivedSchema.shape.cells.unwrap(),
          derived.cells,
          [...path, "derived", "cells"],
        ),
        reg: yield* readNullableRows(
          derivedSchema.shape.reg.unwrap(),
          derived.reg,
          [...path, "derived", "reg"],
        ),
      },
    };
  }

  const reservations = yield* readRows(
    fields.reservations,
    input.reservations,
    ["reservations"],
  );
  const nodes = yield* readRows(
    fields.nodes,
    input.nodes,
    ["nodes"],
    function* (value, path) {
      const node = checkValueAtPath(nodeInput, value, path, issues);
      if (node === undefined) return undefined;
      return {
        ...node,
        properties: yield* readRows(
          devicetreeNodeSchema.shape.properties,
          node.properties,
          [...path, "properties"],
          readProperty,
        ),
      };
    },
  );
  let unresolvedReferenceCount = 0;
  const referenceCount = yield* checkRowsSteps(
    fields.references,
    input.references,
    ["references"],
    issues,
    (value, path) => {
      const reference = checkValueAtPath(
        fields.references.element,
        value,
        path,
        issues,
      );
      if (reference?.target === null) unresolvedReferenceCount += 1;
    },
    checkpoint,
  );
  const { artifact, header, coverage } = input;
  const summary = {
    ...input.summary,
    compatible: yield* readNullableRows(
      fields.summary.shape.compatible.unwrap(),
      input.summary.compatible,
      ["summary", "compatible"],
    ),
    aliases: yield* readRows(
      fields.summary.shape.aliases,
      input.summary.aliases,
      ["summary", "aliases"],
    ),
  };
  const limitations = yield* readRows(fields.limitations, input.limitations, [
    "limitations",
  ]);
  if (issues.length > 0)
    return { success: false, error: new z.ZodError(issues) };
  const coverageIssue = yield* devicetreeConsistencyIssueSteps(
    { artifact, header, coverage, nodes, reservations },
    checkpoint,
  );
  if (coverageIssue !== undefined)
    return { success: false, error: new z.ZodError([coverageIssue]) };
  return {
    success: true,
    data: {
      summary: {
        artifact,
        header,
        coverage,
        summary,
        reservation_count: reservations.length,
        reference_count: referenceCount,
        unresolved_reference_count: unresolvedReferenceCount,
      },
      limitations,
    },
  };
});
