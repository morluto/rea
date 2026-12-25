import { z } from "zod";
import {
  browserScenarioCaptureSchema,
  retainedBrowserScenarioCaptureSchema,
} from "./browserScenarioCapture.js";
import { declareEvidenceReferenceAlternative } from "./evidenceInputContract.js";
import { retainedEvidenceReferenceSchema } from "./evidenceReference.js";
import { presentCompleteObservation } from "./schemaAnnotations.js";
import { webPageInspectionSchema } from "./browserObservationSchemas.js";
import { webMcpDiscoverySchema } from "./webMcpDiscovery.js";
import { compareBrowserScenarios } from "./browserScenarioDiff.js";
import { compareWebCaptures } from "./webCaptureDiff.js";

import {
  browserScenarioDiffSchema,
  compareBrowserScenariosInputSchema,
  type BrowserScenarioDiff,
} from "./browserScenarioDiffValues.js";
import {
  compareWebCapturesInputSchema,
  webCaptureDiffSchema,
  type WebCaptureDiff,
} from "./webCaptureDiffSchemas.js";

const comparisonUnionOptions = {
  error: (issue: z.core.$ZodRawIssue) =>
    issue.code === "invalid_union"
      ? z.prettifyError(new z.ZodError(issue.errors.flat()))
      : undefined,
};

export const browserCaptureComparisonInputSchema = z.union(
  [compareWebCapturesInputSchema, compareBrowserScenariosInputSchema],
  comparisonUnionOptions,
);

const observationOrRetained = <Schema extends z.ZodType>(
  observation: Schema,
  producer: string,
  summarized: boolean,
) =>
  declareEvidenceReferenceAlternative(
    z
      .union([retainedEvidenceReferenceSchema, observation])
      .describe(
        `Complete normalized_result from ${producer}, or {"kind":"retained-evidence","evidence_id":...} naming that retained ${producer} Evidence${summarized ? " or its inspect_analysis_view summary" : ""}.`,
      ),
  );

const captureSnapshotRequestSchema = z.object({
  inspection: observationOrRetained(
    presentCompleteObservation(webPageInspectionSchema),
    "inspect_web_page",
    true,
  ),
  webmcp: observationOrRetained(
    presentCompleteObservation(webMcpDiscoverySchema),
    "discover_webmcp_tools",
    false,
  )
    .nullable()
    .default(null),
});

export const browserCaptureComparisonRequestSchema = z.union(
  [
    compareWebCapturesInputSchema.extend({
      before: captureSnapshotRequestSchema,
      after: captureSnapshotRequestSchema,
    }),
    compareBrowserScenariosInputSchema.extend({
      before_scenario: observationOrRetained(
        presentCompleteObservation(retainedBrowserScenarioCaptureSchema),
        "capture_browser_scenario",
        true,
      ),
      after_scenario: observationOrRetained(
        presentCompleteObservation(retainedBrowserScenarioCaptureSchema),
        "capture_browser_scenario",
        true,
      ),
    }),
  ],
  comparisonUnionOptions,
);

export type BrowserCaptureComparisonRequest = z.output<
  typeof browserCaptureComparisonRequestSchema
>;

const scenarioOnlyFields = Object.keys(
  browserScenarioCaptureSchema.shape,
).filter((field) => !(field in webPageInspectionSchema.shape));

export const isScenarioCaptureDocument = (document: unknown): boolean =>
  typeof document === "object" &&
  document !== null &&
  !("inspection" in document) &&
  scenarioOnlyFields.some((field) => field in document);

export type BrowserCaptureComparisonInput = z.output<
  typeof browserCaptureComparisonInputSchema
>;

export const browserCaptureComparisonSchema = z.union([
  browserScenarioDiffSchema,
  webCaptureDiffSchema,
]);
export type BrowserCaptureComparison = BrowserScenarioDiff | WebCaptureDiff;

export const compareBrowserCaptures = (
  input: BrowserCaptureComparisonInput,
): BrowserCaptureComparison =>
  "before_scenario" in input
    ? compareBrowserScenarios(input)
    : compareWebCaptures(input);
