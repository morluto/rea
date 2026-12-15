import { metadataReportSubjectFacts } from "../apple/machoTargetSelection.js";
import { evidenceFileTarget } from "../evidence.js";
import type { AnalysisError } from "../analysisErrorBase.js";
import type { Result } from "../result.js";
import { invalidAnalysisViewSubject } from "./analysisViewErrors.js";
import {
  createAnalysisViewResultReader,
  type AnalysisViewParent,
} from "./analysisViewParent.js";

/** Reuse parsed report facts while validating each parent's own subject. */
export const createMetadataReportReader = <
  Report extends Parameters<typeof metadataReportSubjectFacts>[0] & {
    readonly artifact: { readonly sha256: string };
  },
>(
  schema: Parameters<typeof createAnalysisViewResultReader<Report>>[0],
  message: string,
) => {
  const parse = createAnalysisViewResultReader(schema);
  return (parent: AnalysisViewParent): Result<Report, AnalysisError> => {
    const parsed = parse(parent);
    if (!parsed.ok) return parsed;
    const subject = evidenceFileTarget(parent);
    const { format, architecture } = metadataReportSubjectFacts(parsed.value);
    if (
      subject == null ||
      subject.sha256 !== parsed.value.artifact.sha256 ||
      subject.format !== format ||
      subject.architecture !== (architecture ?? null)
    )
      return invalidAnalysisViewSubject(message);
    return parsed;
  };
};
