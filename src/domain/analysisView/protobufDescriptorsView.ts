import { artifactSummaryView } from "./analysisViewBase.js";
import { z } from "zod";
import { protobufDescriptorsSchema } from "../managed/protobufDescriptors.js";
import { isRecord } from "../../kernel/isRecord.js";
import {
  createReportStepsReader,
  type AnalysisViewParent,
} from "./analysisViewParent.js";
import { boundedViewLimitationsSteps } from "./analysisViewCoverage.js";
import { invalidAnalysisView } from "./analysisViewErrors.js";
import {
  ownedView,
  type AdmittedView,
  type SummaryAnalysisView,
} from "./analysisViewShape.js";
import {
  createCollectionCheckpoint,
  checkRowsSteps,
  checkValueAtPath,
} from "../zodCollectionSteps.js";
import {
  createSummaryTextBound,
  omissionNotice,
  summaryTextTruncationNotice,
} from "./analysisViewText.js";

const SUMMARY_FILES = 32;
const SUMMARY_MISSING = 16;
const SUMMARY_TEXT_UNITS = 200;

const count = z.int().nonnegative();

export const protobufDescriptorsSummarySchema = protobufDescriptorsSchema
  .pick({ artifact: true, coverage: true })
  .extend({
    missing_dependencies: z.array(z.string()),
    missing_dependency_count: count,
    files: z.array(
      z.strictObject({
        file: z.string(),
        package: z.string(),
        source: z.enum(["assembly", "well-known"]),
        message_count: count,
        service_count: count,
        method_count: count,
      }),
    ),
    file_count: count,
    descriptor_set: z
      .strictObject({ bytes: count, sha256: z.string() })
      .nullable(),
    rejected_count: count,
    text_truncated: z.boolean(),
    limitation_count: count,
  });

type Summary = z.output<typeof protobufDescriptorsSummarySchema>;
type CheckRow = Parameters<typeof checkRowsSteps>[4];

const reportShape = protobufDescriptorsSchema.shape;
const descriptorShape = reportShape.descriptors.element.shape;
const serviceShape = descriptorShape.services.element.shape;
const unparsed = z.unknown().optional();
const reportHeader = protobufDescriptorsSchema.extend({
  descriptors: unparsed,
  missing_dependencies: unparsed,
  rejected: unparsed,
  limitations: unparsed,
});
const descriptorHeader = reportShape.descriptors.element.extend({
  dependencies: unparsed,
  message_types: unparsed,
  enum_types: unparsed,
  services: unparsed,
});
const serviceHeader = descriptorShape.services.element.extend({
  methods: unparsed,
});

const readProtobufSummary = createReportStepsReader<{
  summary: Summary;
  limitations: string[];
}>(function* (input) {
  const issues: z.core.$ZodIssue[] = [];
  const report = checkValueAtPath(reportHeader, input, [], issues);
  if (!isRecord(input))
    return { success: false, error: new z.ZodError(issues) };
  const checkpoint = createCollectionCheckpoint();
  const scan = (
    schema: z.ZodArray<z.ZodType>,
    value: unknown,
    path: readonly PropertyKey[],
    checkRow?: CheckRow,
  ) => checkRowsSteps(schema, value, path, issues, checkRow, checkpoint);

  const text = createSummaryTextBound(SUMMARY_TEXT_UNITS);
  const missing_dependencies: string[] = [];
  const missing_dependency_count = yield* scan(
    reportShape.missing_dependencies,
    input.missing_dependencies,
    ["missing_dependencies"],
    (value, path) => {
      const name = checkValueAtPath(
        reportShape.missing_dependencies.element,
        value,
        path,
        issues,
      );
      if (name !== undefined && missing_dependencies.length < SUMMARY_MISSING)
        missing_dependencies.push(text.clip(name));
    },
  );
  const files: Summary["files"] = [];
  const file_count = yield* scan(
    reportShape.descriptors,
    input.descriptors,
    ["descriptors"],
    function* (value, path) {
      const descriptor = checkValueAtPath(
        descriptorHeader,
        value,
        path,
        issues,
      );
      if (!isRecord(value)) return;
      yield* scan(descriptorShape.dependencies, value.dependencies, [
        ...path,
        "dependencies",
      ]);
      const message_count = yield* scan(
        descriptorShape.message_types,
        value.message_types,
        [...path, "message_types"],
      );
      yield* scan(descriptorShape.enum_types, value.enum_types, [
        ...path,
        "enum_types",
      ]);
      let method_count = 0;
      const service_count = yield* scan(
        descriptorShape.services,
        value.services,
        [...path, "services"],
        function* (service, servicePath) {
          checkValueAtPath(serviceHeader, service, servicePath, issues);
          if (isRecord(service))
            method_count += yield* scan(serviceShape.methods, service.methods, [
              ...servicePath,
              "methods",
            ]);
        },
      );
      if (descriptor !== undefined && files.length < SUMMARY_FILES)
        files.push({
          file: text.clip(descriptor.file),
          package: text.clip(descriptor.package),
          source: descriptor.source,
          message_count,
          service_count,
          method_count,
        });
    },
  );
  const rejected_count = yield* scan(reportShape.rejected, input.rejected, [
    "rejected",
  ]);
  const limitations: string[] = [];
  const limitation_count = yield* scan(
    reportShape.limitations,
    input.limitations,
    ["limitations"],
    (value, path) => {
      const message = checkValueAtPath(
        reportShape.limitations.element,
        value,
        path,
        issues,
      );
      if (message !== undefined) limitations.push(message);
    },
  );
  if (report === undefined || issues.length > 0)
    return { success: false, error: new z.ZodError(issues) };
  return {
    success: true,
    data: {
      summary: {
        artifact: report.artifact,
        coverage: report.coverage,
        missing_dependencies,
        missing_dependency_count,
        files,
        file_count,
        descriptor_set:
          report.descriptor_set === null
            ? null
            : {
                bytes: report.descriptor_set.bytes,
                sha256: report.descriptor_set.sha256,
              },
        rejected_count,
        text_truncated: text.truncated,
        limitation_count,
      },
      limitations,
    },
  };
});

function* projectProtobufDescriptorsViewSteps(
  parent: AnalysisViewParent,
  admitted: AdmittedView,
) {
  const view = ownedView<SummaryAnalysisView>(admitted, "summary");
  if (view === undefined)
    return invalidAnalysisView(
      "Protobuf descriptor Evidence supports the summary view.",
    );
  const result = yield* readProtobufSummary(parent);
  if (!result.ok) return result;
  const { summary, limitations } = result.value;
  const { evidenceId } = parent;
  const required = [
    ...omissionNotice(
      {
        items: summary.files,
        omitted: summary.file_count - summary.files.length,
      },
      "files",
      evidenceId,
      "omits",
    ),
    ...omissionNotice(
      {
        items: summary.missing_dependencies,
        omitted:
          summary.missing_dependency_count -
          summary.missing_dependencies.length,
      },
      "missing imports",
      evidenceId,
    ),
    ...summaryTextTruncationNotice(summary.text_truncated, evidenceId),
  ];
  return artifactSummaryView(parent, view, {
    operation: "recover_protobuf_descriptors",
    summary,
    examined: summary.file_count,
    limitations: yield* boundedViewLimitationsSteps(
      parent,
      limitations,
      required,
    ),
  });
}

export const projectProtobufDescriptorsView = Object.assign(
  (parent: AnalysisViewParent, admitted: AdmittedView) => {
    const steps = projectProtobufDescriptorsViewSteps(parent, admitted);
    let step = steps.next();
    while (!step.done) step = steps.next();
    return step.value;
  },
  { steps: projectProtobufDescriptorsViewSteps },
);
