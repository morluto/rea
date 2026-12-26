import { z } from "zod";
import { canBorrowParsedJsonSnapshotSteps } from "../immutableJson.js";
import {
  sourceToBundleComparisonResultSchema,
  type SourceToBundleCandidate,
  type SourceToBundleComparisonItem,
  type SourceToBundleComparisonResult,
  type SourceToBundleSignal,
} from "../javascript/sourceToBundleComparisonSchemas.js";
import {
  arrayContainerSchema,
  parseElementSteps,
  type SafeParseOutcome,
  type SafeParseSteps,
} from "../zodCollectionSteps.js";
import { createReportStepsReader } from "./analysisViewParent.js";

const reportSchema = sourceToBundleComparisonResultSchema;
const mappingSchema = reportSchema.shape.items.element;
const candidateSchema = mappingSchema.shape.candidates.element;
const signalSchema = candidateSchema.shape.signals.element;
const representationIds =
  candidateSchema.shape.representation_node_ids.unwrap();
const scoringSchema = reportSchema.shape.scoring;

const reportContainer = reportSchema.extend({
  items: arrayContainerSchema(reportSchema.shape.items),
  unmapped_current_node_ids: arrayContainerSchema(
    reportSchema.shape.unmapped_current_node_ids,
  ),
  limitations: arrayContainerSchema(reportSchema.shape.limitations),
  scoring: scoringSchema.extend({
    weights: arrayContainerSchema(scoringSchema.shape.weights),
  }),
});
const mappingContainer = mappingSchema.extend({
  candidates: arrayContainerSchema(mappingSchema.shape.candidates),
  current_node_ids: arrayContainerSchema(mappingSchema.shape.current_node_ids),
  limitations: arrayContainerSchema(mappingSchema.shape.limitations),
});
const candidateContainer = candidateSchema.extend({
  representation_node_ids:
    arrayContainerSchema(representationIds).exactOptional(),
  signals: arrayContainerSchema(candidateSchema.shape.signals),
});
const signalContainer = signalSchema.extend({
  current_values: arrayContainerSchema(signalSchema.shape.current_values),
});

const parseArray = <Value>(
  element: z.ZodType<Value> | SafeParseSteps<Value>,
  values: readonly unknown[],
  path: readonly PropertyKey[],
  issues: z.core.$ZodIssue[],
) => parseElementSteps(element, values, path, issues, undefined, false);

const parsedReport = <Value>(
  data: Value,
  issues: z.core.$ZodIssue[],
): SafeParseOutcome<Value> =>
  issues.length === 0
    ? { success: true, data }
    : { success: false, error: new z.ZodError(issues) };

function* parseSignal(
  input: unknown,
): ReturnType<SafeParseSteps<SourceToBundleSignal>> {
  const signal = signalContainer.safeParse(input);
  if (!signal.success) return signal;
  const issues: z.core.$ZodIssue[] = [];
  const current_values = yield* parseArray(
    signalSchema.shape.current_values.element,
    signal.data.current_values,
    ["current_values"],
    issues,
  );
  return parsedReport({ ...signal.data, current_values }, issues);
}

function* parseCandidate(
  input: unknown,
): ReturnType<SafeParseSteps<SourceToBundleCandidate>> {
  const candidate = candidateContainer.safeParse(input);
  if (!candidate.success) return candidate;
  const { representation_node_ids, signals, ...header } = candidate.data;
  const issues: z.core.$ZodIssue[] = [];
  return parsedReport(
    {
      ...header,
      ...(representation_node_ids === undefined
        ? {}
        : {
            representation_node_ids: yield* parseArray(
              representationIds.element,
              representation_node_ids,
              ["representation_node_ids"],
              issues,
            ),
          }),
      signals: yield* parseArray(parseSignal, signals, ["signals"], issues),
    },
    issues,
  );
}

function* parseMapping(
  input: unknown,
): ReturnType<SafeParseSteps<SourceToBundleComparisonItem>> {
  const mapping = mappingContainer.safeParse(input);
  if (!mapping.success) return mapping;
  const issues: z.core.$ZodIssue[] = [];
  return parsedReport(
    {
      ...mapping.data,
      current_node_ids: yield* parseArray(
        mappingSchema.shape.current_node_ids.element,
        mapping.data.current_node_ids,
        ["current_node_ids"],
        issues,
      ),
      candidates: yield* parseArray(
        parseCandidate,
        mapping.data.candidates,
        ["candidates"],
        issues,
      ),
      limitations: yield* parseArray(
        mappingSchema.shape.limitations.element,
        mapping.data.limitations,
        ["limitations"],
        issues,
      ),
    },
    issues,
  );
}

export const readSourceToBundleReport =
  createReportStepsReader<SourceToBundleComparisonResult>(
    function* (input, cacheKey) {
      const report = reportContainer.safeParse(input);
      if (!report.success) return report;
      const issues: z.core.$ZodIssue[] = [];
      const parsed = parsedReport(
        {
          ...report.data,
          scoring: {
            ...report.data.scoring,
            weights: yield* parseArray(
              scoringSchema.shape.weights.element,
              report.data.scoring.weights,
              ["scoring", "weights"],
              issues,
            ),
          },
          items: yield* parseArray(
            parseMapping,
            report.data.items,
            ["items"],
            issues,
          ),
          unmapped_current_node_ids: yield* parseArray(
            reportSchema.shape.unmapped_current_node_ids.element,
            report.data.unmapped_current_node_ids,
            ["unmapped_current_node_ids"],
            issues,
          ),
          limitations: yield* parseArray(
            reportSchema.shape.limitations.element,
            report.data.limitations,
            ["limitations"],
            issues,
          ),
        },
        issues,
      );
      if (
        cacheKey !== undefined &&
        parsed.success &&
        (yield* canBorrowParsedJsonSnapshotSteps(cacheKey, parsed.data))
      )
        return {
          success: true,
          data: cacheKey as SourceToBundleComparisonResult,
        };
      return parsed;
    },
  );
