import { cliFailureOutcome, cliOutcomeFromProjection } from "../cliLogging.js";
import type { Logger } from "pino";

import {
  artifactComparisonSourceEvidence,
  compareArtifactEvidence,
  resolveArtifactComparisonSources,
} from "../application/artifacts/ArtifactComparisonEvidence.js";
import { ArtifactResourceScope } from "../resources/index.js";
import {
  inventoryArtifactPath,
  retainedInArtifactScope,
} from "../application/artifacts/ArtifactPathInspection.js";
import { SESSION_TOOL_CONTRACTS } from "../contracts/sessionToolContracts.js";
import { ARTIFACT_COMPARISON_PROVIDER } from "../domain/comparisonEvidenceIdentity.js";
import type { Evidence } from "../domain/evidence.js";
import { artifactComparisonInputSchema } from "../contracts/artifactComparisonContracts.js";
import {
  analysisEvidenceDeliveryOptions,
  cliEvidenceDeliveryInputError,
} from "./analysisEvidenceDeliveryOptions.js";
import { publishCliEvidenceOutcome } from "./analysisEvidenceDelivery.js";
import { contractNamed } from "./contractCliDescription.js";
import { registerContractDocumentCommand } from "./contractDocumentCommand.js";
import { finishAnalysisCommand } from "./finishAnalysisCommand.js";
import type { CliInstance } from "./types.js";

export const registerArtifactComparisonCommand = (
  cli: CliInstance,
  logger: Logger,
  environment: Readonly<NodeJS.ProcessEnv>,
): void =>
  registerContractDocumentCommand(
    cli,
    logger,
    contractNamed(SESSION_TOOL_CONTRACTS, "compare_artifacts"),
    {
      description:
        'Compare two artifact inventories, including FIT and legacy uImage firmware components, named as {left, right}: complete Evidence, {kind:"evidence-file",path,evidence_id?}, or {kind:"path",path} to inventory a file or directory in place. Complete delivery is the default. Use --detail summary --evidence_output PATH for counts and a complete Evidence bundle. A one-shot command retains no session Evidence for retained-evidence references.',
      document: "Inline workflow JSON or JSON file path",
      callerPaths: [
        ["left", "path"],
        ["right", "path"],
      ],
      omit: { detail: "use --detail on the command line" },
      cliOptions: {
        detail: artifactComparisonInputSchema.shape.detail,
        evidence_output: analysisEvidenceDeliveryOptions.evidence_output,
      },
    },
    async (document, { signal, operation, cliOptions }) => {
      const detail = cliOptions.detail ?? "complete";
      const evidenceOutput = cliOptions.evidence_output;
      const invalidDelivery = cliEvidenceDeliveryInputError({
        detail,
        evidenceOutput,
        operation,
      });
      if (invalidDelivery !== undefined)
        return cliFailureOutcome(invalidDelivery);
      const resources = new ArtifactResourceScope();
      let sourceEvidence: readonly Evidence[] = [];
      const result = await finishAnalysisCommand(
        async () => {
          const sources = await resolveArtifactComparisonSources(
            document,
            undefined,
            {
              signal,
              resources,
              inventoryPath: async (source, sourceSignal) => {
                const { createArtifactPathInspection } =
                  await import("../composition/artifactSession.js");
                return inventoryArtifactPath(
                  createArtifactPathInspection(environment),
                  source,
                  sourceSignal,
                  retainedInArtifactScope(resources),
                );
              },
            },
          );
          if (!sources.ok) return sources;
          sourceEvidence = artifactComparisonSourceEvidence(sources.value);
          const compared = compareArtifactEvidence(sources.value);
          return compared.ok
            ? { ok: true as const, value: compared.value.evidence }
            : compared;
        },
        resources,
        ARTIFACT_COMPARISON_PROVIDER.id,
        operation,
        signal,
      );
      return publishCliEvidenceOutcome(cliOutcomeFromProjection(result), {
        operation,
        signal,
        detail,
        evidenceOutput,
        sourceEvidence,
      });
    },
  );
