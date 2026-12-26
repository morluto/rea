import { localPathStringSchema } from "../domain/localPath.js";
import type { Evidence } from "../domain/evidence.js";
import type { AnalysisError } from "../domain/analysisErrorBase.js";
import type { Result } from "../domain/result.js";
import { cliFailureOutcome, cliOutcomeFromResult } from "../cliLogging.js";
import { ArtifactResourceScope } from "../resources/index.js";
import { absoluteCallerPath } from "../filesystem/callerPath.js";
import type { EvidenceLookup } from "../application/EvidenceInputResolver.js";
import { parseAnalysisInput } from "../application/AnalysisInput.js";
import { finishAnalysisCommand } from "./finishAnalysisCommand.js";
import type { ContractDocumentContext } from "./contractDocumentCommand.js";

export const evidenceBundleOption = localPathStringSchema
  .optional()
  .describe(
    "Resolve exact retained Evidence IDs from this local Evidence bundle without reopening an analysis target",
  );

export const runEvidenceInputCommand = async (
  document: unknown,
  context: Pick<ContractDocumentContext, "operation" | "signal" | "frame"> & {
    readonly cliOptions: { readonly evidenceBundle?: string | undefined };
  },
  execute: (
    lookup: EvidenceLookup | undefined,
    resources: ArtifactResourceScope,
  ) => Promise<Result<Evidence, AnalysisError>>,
  errorLabel?: string,
) => {
  const { operation, signal, frame } = context;
  const bundlePath = context.cliOptions.evidenceBundle;
  const framed = parseAnalysisInput(operation, document, frame, signal);
  if (!framed.ok) return cliFailureOutcome(framed.error, errorLabel);
  const resources = new ArtifactResourceScope();
  const result = await finishAnalysisCommand(
    async () => {
      let lookup: EvidenceLookup | undefined;
      if (bundlePath !== undefined) {
        const { readImmutableEvidenceBundle } =
          await import("../application/EvidenceBundleFiles.js");
        const bundle = await readImmutableEvidenceBundle(
          absoluteCallerPath(bundlePath),
          signal,
          resources,
          operation,
        );
        if (!bundle.ok) return bundle;
        const records = new Map(
          bundle.value.records.map((record) => [record.evidence_id, record]),
        );
        lookup = (id) => records.get(id);
      }
      return execute(lookup, resources);
    },
    resources,
    "rea",
    operation,
    signal,
  );
  return cliOutcomeFromResult(result, errorLabel);
};
