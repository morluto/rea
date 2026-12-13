import { evidenceSubjectTarget } from "../evidence.js";
import { invalidAnalysisViewSubject } from "./analysisViewErrors.js";
import { z } from "zod";
import { ok } from "../result.js";
import { digestSchema, prefixedDigestSchema } from "../digests.js";
import {
  analysisViewCoverageSchema,
  boundedViewLimitations,
  completeWithinViewCoverage,
  selectedViewPage,
} from "./analysisViewCoverage.js";
import { summaryViewSchema } from "./analysisViewShape.js";
import type { AnalysisViewParent } from "./analysisViewParent.js";
import type { RetainedViewOperationName } from "./retainedViewOperations.js";
import { viewParentIdentity } from "./viewParentIdentity.js";

export const artifactSchema = z.strictObject({
  path: z
    .string()
    .describe(
      "Selected artifact path, or the canonical resource root when resource-only Evidence has no executable subject.",
    ),
  sha256: digestSchema.nullable(),
});

/** Domain-neutral fields shared by every projected view result. */
export const viewResultBaseFields = {
  parent_evidence_id: prefixedDigestSchema("ev"),
  parent_digest: digestSchema,
  view_digest: digestSchema,
  artifact: artifactSchema,
  coverage: analysisViewCoverageSchema,
  limitations: z.array(z.string()),
  unknowns: z.array(z.string()),
} as const;

export const summaryViewResultBase = {
  kind: z.literal("summary"),
  view: summaryViewSchema,
  ...viewResultBaseFields,
} as const;

/** Bind a producer's retained summary to its operation and the shared Evidence fields. */
export const producerSummarySchema = <
  Operation extends RetainedViewOperationName,
  Summary extends z.ZodType,
>(
  operation: Operation,
  summary: Summary,
) =>
  z.strictObject({
    ...summaryViewResultBase,
    parent_operation: z.literal(operation),
    summary,
  });

/** Keep common kind dispatch and validate the ordered page variants. */
export const viewPageVariants = <
  Kind extends string,
  const Pages extends readonly z.ZodType<unknown, { kind: Kind }>[],
>(
  kind: z.ZodLiteral<Kind>,
  ...pages: Pages
) => z.object({ kind }).passthrough().pipe(z.union(pages));

/** Require the recorded local subject and retain its artifact identity. */
export const subjectContext = <Operation extends RetainedViewOperationName>(
  parent: AnalysisViewParent,
  operation: Operation,
  missingSubject: string,
) => {
  const subject = evidenceSubjectTarget(parent.subject);
  if (subject === undefined) return invalidAnalysisViewSubject(missingSubject);
  return ok({
    ...viewParentIdentity(parent, operation),
    artifact: { path: subject.path, sha256: subject.sha256 },
    limitations: boundedViewLimitations(parent),
  });
};

/** Publish one complete report summary with its retained view context. */
export const completeSummaryView = <Context extends object, Summary>(
  context: Context,
  view: z.output<typeof summaryViewSchema>,
  summary: Summary,
  examined = 1,
) =>
  ok({
    ...context,
    kind: "summary" as const,
    view,
    summary,
    coverage: completeWithinViewCoverage(examined),
  });

/** Publish a selected report page with its retained context and matching coverage. */
export const selectedReportView = <
  Context extends object,
  View extends { readonly kind: string; readonly offset: number },
  Details extends object,
  Page extends { readonly rows: readonly unknown[]; readonly total: number },
>(
  context: Context,
  view: View,
  details: Details,
  page: Page,
) => {
  const kind: View["kind"] = view.kind;
  return ok({
    ...context,
    kind,
    view,
    ...details,
    ...selectedViewPage(view.offset, page),
  });
};

/** Project artifact identity, summary context, and coverage of retained members. */
export const artifactSummaryViewFields = <
  Context extends { readonly artifact: z.output<typeof artifactSchema> },
>(
  view: z.output<typeof summaryViewSchema>,
  context: Context,
  examined = 1,
) => ({
  kind: "summary" as const,
  view,
  artifact: { path: context.artifact.path, sha256: context.artifact.sha256 },
  summary: context,
  coverage: completeWithinViewCoverage(examined),
});

/** Publish a retained artifact summary with the producer's bounded limitations. */
export const artifactSummaryView = <
  Operation extends RetainedViewOperationName,
  Summary extends { readonly artifact: z.output<typeof artifactSchema> },
>(
  parent: AnalysisViewParent,
  view: z.output<typeof summaryViewSchema>,
  options: {
    readonly operation: Operation;
    readonly summary: Summary;
    readonly examined: number;
    readonly reportLimitations: readonly string[];
    readonly requiredLimitations?: readonly string[];
  },
) => {
  const { artifact, ...fields } = artifactSummaryViewFields(
    view,
    options.summary,
    options.examined,
  );
  return ok({
    ...viewParentIdentity(parent, options.operation),
    artifact,
    limitations: boundedViewLimitations(
      parent,
      options.reportLimitations,
      options.requiredLimitations,
    ),
    unknowns: [],
    ...fields,
  });
};
