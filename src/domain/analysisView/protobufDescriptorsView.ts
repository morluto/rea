import { artifactSummaryViewFields } from "./analysisViewBase.js";
import { viewParentIdentity } from "./viewParentIdentity.js";
import { z } from "zod";
import { protobufDescriptorsSchema } from "../managed/protobufDescriptors.js";
import { ok } from "../result.js";
import type { AnalysisViewParent } from "./analysisViewParent.js";
import {
  ownedView,
  type AdmittedView,
  type SummaryAnalysisView,
} from "./analysisViewShape.js";
import { invalidAnalysisView } from "./analysisViewErrors.js";
import { createAnalysisViewResultReader } from "./analysisViewParent.js";
import { boundedViewLimitations } from "./analysisViewCoverage.js";
import { boundedList } from "../boundedList.js";

/** Files listed in the summary; the rest stay in the complete parent. */
const SUMMARY_FILES = 32;
/** Missing imports listed in the summary; the count covers all of them. */
const SUMMARY_MISSING = 16;
/** UTF-16 code-unit cap for summary names so summaries stay within the agent budget. */
const SUMMARY_TEXT_UNITS = 200;

const count = z.int().nonnegative();

/** Per-file counts and the set's identity; the set's bytes stay in the complete parent. */
export const protobufDescriptorsSummarySchema = protobufDescriptorsSchema
  .pick({ artifact: true, coverage: true })
  .extend({
    /** A sample of the imports neither recovered nor bundled; the count is complete. */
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

const readReport = createAnalysisViewResultReader(protobufDescriptorsSchema);

/** Summarize retained descriptor recovery without reading the assembly again. */
export const projectProtobufDescriptorsView = (
  parent: AnalysisViewParent,
  admitted: AdmittedView,
) => {
  const view = ownedView<SummaryAnalysisView>(admitted, "summary");
  if (view === undefined)
    return invalidAnalysisView(
      "Protobuf descriptor Evidence supports the summary view.",
    );
  const parsed = readReport(parent);
  if (!parsed.ok) return parsed;
  const report = parsed.value;
  let textTruncated = false;
  const bound = (value: string): string => {
    if (value.length <= SUMMARY_TEXT_UNITS) return value;
    textTruncated = true;
    const last = value.charCodeAt(SUMMARY_TEXT_UNITS - 1);
    return value.slice(
      0,
      last >= 0xd800 && last <= 0xdbff
        ? SUMMARY_TEXT_UNITS - 1
        : SUMMARY_TEXT_UNITS,
    );
  };
  const listed = boundedList(report.descriptors, SUMMARY_FILES);
  const missing = boundedList(report.missing_dependencies, SUMMARY_MISSING);
  const summary = {
    artifact: report.artifact,
    coverage: report.coverage,
    missing_dependencies: missing.items.map(bound),
    missing_dependency_count: report.missing_dependencies.length,
    files: listed.items.map((descriptor) => ({
      file: bound(descriptor.file),
      package: bound(descriptor.package),
      source: descriptor.source,
      message_count: descriptor.message_types.length,
      service_count: descriptor.services.length,
      method_count: descriptor.services.reduce(
        (total, { methods }) => total + methods.length,
        0,
      ),
    })),
    file_count: report.descriptors.length,
    descriptor_set:
      report.descriptor_set === null
        ? null
        : {
            bytes: report.descriptor_set.bytes,
            sha256: report.descriptor_set.sha256,
          },
    rejected_count: report.rejected.length,
    text_truncated: textTruncated,
    limitation_count: report.limitations.length,
  };
  const { artifact, ...fields } = artifactSummaryViewFields(
    view,
    summary,
    summary.file_count,
  );
  const required = [
    ...(listed.omitted > 0
      ? [
          `The summary omits ${String(listed.omitted)} of ${String(report.descriptors.length)} files; inspect parent Evidence ${parent.evidenceId} for the rest.`,
        ]
      : []),
    ...(missing.omitted > 0
      ? [
          `The summary lists ${String(SUMMARY_MISSING)} of ${String(report.missing_dependencies.length)} missing imports; inspect parent Evidence ${parent.evidenceId} for the rest.`,
        ]
      : []),
    ...(textTruncated
      ? [
          `A name was truncated to fit the summary view; inspect parent Evidence ${parent.evidenceId} for the complete value.`,
        ]
      : []),
  ];
  return ok({
    ...viewParentIdentity(parent, "recover_protobuf_descriptors"),
    artifact,
    limitations: boundedViewLimitations(parent, report.limitations, required),
    unknowns: [],
    ...fields,
  });
};
