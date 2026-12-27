import { resemblesAnalysisSnapshot } from "../domain/analysisSnapshot.js";
import { EvidenceFileError } from "../domain/evidenceErrors.js";
import { absoluteCallerPath } from "../filesystem/callerPath.js";
import { isRecord } from "../kernel/isRecord.js";

export const evidenceFileEnvelopeKind = (
  value: unknown,
): "evidence-bundle" | "analysis-snapshot" | "other" => {
  if (isRecord(value) && Object.hasOwn(value, "records"))
    return "evidence-bundle";
  return resemblesAnalysisSnapshot(value) ? "analysis-snapshot" : "other";
};

export const snapshotWrongEvidenceKind = (
  path: string,
  operation: string,
  expected: "bundle" | "record-or-bundle",
): EvidenceFileError => {
  const importing = operation === "import_evidence_bundle";
  const explanation =
    "This JSON appears to be an analysis snapshot. Its snapshot content has not been validated.";
  return new EvidenceFileError("read", "wrong-kind", {
    path: absoluteCallerPath(path),
    detectedKind: "analysis-snapshot",
    related: {
      operations: importing
        ? ["open_binary", "export_evidence_bundle"]
        : ["export_evidence_bundle"],
    },
    userMessage: importing
      ? `${explanation} To recover its historical Evidence, pass snapshot: true to import_evidence_bundle or run rea evidence-import <path> --snapshot. To replay analysis, call open_binary with snapshot_path and select the matching target, provider and analysis profile. Save updated state with close_binary and snapshot_path.`
      : expected === "bundle"
        ? `${explanation} Supply a standalone Evidence bundle from export_evidence_bundle for this input.`
        : `${explanation} Supply a standalone Evidence record or bundle for this input. Use export_evidence_bundle to export a bundle from a session.`,
  });
};
