import { z } from "zod";
import { isRecord } from "../../kernel/isRecord.js";
import {
  wasmComponentSchema,
  type WasmComponent,
} from "../wasm/wasmComponent.js";
import {
  checkRowsSteps,
  checkValueAtPath,
  createCollectionCheckpoint,
} from "../zodCollectionSteps.js";
import {
  artifactSummaryView,
  producerSummarySchema,
} from "./analysisViewBase.js";
import { boundedViewLimitationsSteps } from "./analysisViewCoverage.js";
import { invalidAnalysisView } from "./analysisViewErrors.js";
import {
  createReportStepsReader,
  type AnalysisViewParent,
} from "./analysisViewParent.js";
import {
  ownedView,
  type AdmittedView,
  type SummaryAnalysisView,
} from "./analysisViewShape.js";

const operation = "inspect_wasm_component";
const count = z.int().nonnegative();
const wasmComponentSummarySchema = wasmComponentSchema
  .pick({ artifact: true, decoder: true, validation: true })
  .extend({
    coverage_status: wasmComponentSchema.shape.coverage.shape.status,
    component_count: count,
    type_scope_count: count,
    not_decoded_count: count,
  });

export const wasmComponentSummaryViewResultSchema = producerSummarySchema(
  operation,
  wasmComponentSummarySchema,
);

interface CollectionScan {
  readonly issues: z.core.$ZodIssue[];
  readonly checkpoint: () => boolean;
}

type CollectionCheck = (
  value: unknown,
  path: readonly PropertyKey[],
  scan: CollectionScan,
) => Generator<void, void>;

const isCollection = (
  schema: z.core.$ZodType,
): schema is z.ZodArray<z.ZodType> =>
  schema instanceof z.ZodArray && schema.element instanceof z.ZodType;

const prepareCollectionCheck = (
  schema: z.core.$ZodType,
): CollectionCheck | undefined => {
  if (isCollection(schema)) {
    const item = prepareCollectionCheck(schema.element);
    return function* (value, path, scan) {
      if (!Array.isArray(value) || value.length === 0) {
        checkValueAtPath(schema, value, path, scan.issues);
        return;
      }
      yield* checkRowsSteps(
        schema,
        value,
        path,
        scan.issues,
        item === undefined ? undefined : (row, at) => item(row, at, scan),
        scan.checkpoint,
      );
    };
  }
  if (schema instanceof z.ZodObject) {
    const children = Object.entries(schema.shape).flatMap(([key, child]) => {
      const check = prepareCollectionCheck(child);
      return check === undefined ? [] : [[key, check] as const];
    });
    if (children.length === 0) return undefined;
    const header = schema.extend(
      Object.fromEntries(
        children.map(([key]) => [key, z.unknown().optional()]),
      ),
    );
    return function* (value, path, scan) {
      checkValueAtPath(header, value, path, scan.issues);
      if (!isRecord(value)) return;
      for (const [key, check] of children)
        yield* check(value[key], [...path, key], scan);
    };
  }
  if (schema instanceof z.ZodDiscriminatedUnion) {
    const key = schema.def.discriminator;
    const variants = new Map<unknown, CollectionCheck>();
    for (const variant of schema.options) {
      if (!(variant instanceof z.ZodObject)) continue;
      const tag = variant.shape[key];
      const check = prepareCollectionCheck(variant);
      if (tag instanceof z.ZodLiteral && check !== undefined)
        variants.set(tag.value, check);
    }
    if (variants.size === 0) return undefined;
    return function* (value, path, scan) {
      const check = isRecord(value) ? variants.get(value[key]) : undefined;
      if (check === undefined)
        checkValueAtPath(schema, value, path, scan.issues);
      else yield* check(value, path, scan);
    };
  }
  if (schema instanceof z.ZodNullable || schema instanceof z.ZodOptional) {
    const check = prepareCollectionCheck(schema.unwrap());
    if (check === undefined) return undefined;
    const absent = schema instanceof z.ZodNullable ? null : undefined;
    return function* (value, path, scan) {
      if (value !== absent) yield* check(value, path, scan);
    };
  }
  return undefined;
};

let checkReport: CollectionCheck | undefined;
const readSummary = createReportStepsReader<{
  summary: z.output<typeof wasmComponentSummarySchema>;
  limitations: string[];
}>(function* (input) {
  const issues: z.core.$ZodIssue[] = [];
  checkReport ??= prepareCollectionCheck(wasmComponentSchema);
  if (checkReport === undefined)
    checkValueAtPath(wasmComponentSchema, input, [], issues);
  else
    yield* checkReport(input, [], {
      issues,
      checkpoint: createCollectionCheckpoint(),
    });
  if (issues.length > 0)
    return { success: false, error: new z.ZodError(issues) };
  const report = input as WasmComponent;
  return {
    success: true,
    data: {
      summary: {
        artifact: report.artifact,
        decoder: report.decoder,
        validation: report.validation,
        coverage_status: report.coverage.status,
        component_count: report.components.length,
        type_scope_count: report.type_scopes.length,
        not_decoded_count: report.coverage.not_decoded.length,
      },
      limitations: report.limitations,
    },
  };
});

function* projectWasmComponentViewSteps(
  parent: AnalysisViewParent,
  admitted: AdmittedView,
) {
  const view = ownedView<SummaryAnalysisView>(admitted, "summary");
  if (view === undefined)
    return invalidAnalysisView(
      "WebAssembly component Evidence supports the summary view.",
    );
  const report = yield* readSummary(parent);
  if (!report.ok) return report;
  const { summary, limitations } = report.value;
  return artifactSummaryView(parent, view, {
    operation,
    summary,
    examined: summary.component_count,
    limitations: yield* boundedViewLimitationsSteps(parent, limitations),
  });
}

export const projectWasmComponentView = Object.assign(
  (parent: AnalysisViewParent, admitted: AdmittedView) => {
    const steps = projectWasmComponentViewSteps(parent, admitted);
    let step = steps.next();
    while (!step.done) step = steps.next();
    return step.value;
  },
  { steps: projectWasmComponentViewSteps },
);
