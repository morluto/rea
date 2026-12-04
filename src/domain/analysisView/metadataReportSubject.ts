import { metadataReportSubjectFacts } from "../apple/machoTargetSelection.js";
import { evidenceFileTarget } from "../evidence.js";
import type { AnalysisError } from "../analysisErrorBase.js";
import { ok, type Result } from "../result.js";
import { invalidAnalysisViewSubject } from "./analysisViewErrors.js";
import type { AnalysisViewParent } from "./analysisViewParent.js";

/**
 * One owner for the metadata-report subject check. The parent subject must
 * name the report artifact's digest, container format and CPU family.
 */
export const requireMetadataReportSubject = (
  parent: AnalysisViewParent,
  report: Parameters<typeof metadataReportSubjectFacts>[0] & {
    readonly artifact: { readonly sha256: string };
  },
  message: string,
): Result<void, AnalysisError> => {
  const subject = evidenceFileTarget(parent);
  const { format, architecture } = metadataReportSubjectFacts(report);
  if (
    subject == null ||
    subject.sha256 !== report.artifact.sha256 ||
    subject.format !== format ||
    subject.architecture !== (architecture ?? null)
  )
    return invalidAnalysisViewSubject(message);
  return ok(undefined);
};
