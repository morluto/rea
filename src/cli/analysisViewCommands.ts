import { logCliResult, cliOutcomeFromResult } from "../cliLogging.js";
import { z } from "zod";

import { ArtifactResourceScope } from "../resources/index.js";
import { ANALYSIS_VIEW_PROVIDER } from "../domain/investigationProviders.js";
import { inspectEvidenceBundleCommand } from "../application/EvidenceBundleCommands.js";
import { ANALYSIS_VIEW_TOOL_CONTRACTS } from "../contracts/analysisViewToolContracts.js";
import { SESSION_TOOL_CONTRACTS } from "../contracts/sessionToolContracts.js";
import {
  evidenceProcedureFilterGuidance,
  getEvidenceBundleInputSchema,
  importEvidenceBundleInputSchema,
} from "../contracts/sessionToolSchemas.js";
import { CLI_COMMANDS } from "../contracts/cliCommandNames.js";
import { parseCliJsonInput } from "./cliJsonInput.js";
import { err } from "../domain/result.js";
import { analysisInputErrorFromIssues } from "../domain/inputIssueProjection.js";
import type { Logger } from "pino";
import { registerCliCommand } from "./commandRegistry.js";
import type { CliInstance } from "./types.js";
import { localPathStringSchema } from "../domain/localPath.js";
import { withCommandCancellation } from "./commandCancellation.js";
import { cliPublicationInvocation } from "./cliEvidencePublication.js";
import { renewRetainedEvidence } from "./cliEvidenceRetention.js";

const renewReadRetainedEvidence = async (
  document: unknown,
  bundlePath: string | undefined,
): Promise<void> => {
  const { retention } = cliPublicationInvocation();
  const source =
    typeof document === "object" && document !== null
      ? (document as { readonly source?: unknown }).source
      : undefined;
  const sourcePath =
    typeof source === "object" &&
    source !== null &&
    (source as { readonly kind?: unknown }).kind === "evidence-file"
      ? (source as { readonly path?: unknown }).path
      : undefined;
  for (const path of [sourcePath, bundlePath])
    if (typeof path === "string") await renewRetainedEvidence(path, retention);
};
import { contractNamed } from "./contractCliDescription.js";
import { registerContractDocumentCommand } from "./contractDocumentCommand.js";
import { finishAnalysisCommand } from "./finishAnalysisCommand.js";
import { jsonInputArgument } from "./jsonInputArgument.js";

const inspectEvidenceBundleCliInputSchema =
  getEvidenceBundleInputSchema.safeExtend({
    path: importEvidenceBundleInputSchema.shape.path,
  });

export const registerAnalysisViewCommands = (
  cli: CliInstance,
  logger: Logger,
): void => {
  registerCliCommand(
    cli,
    CLI_COMMANDS.inspectEvidenceBundle,
    {
      description:
        "Inspect a local Evidence bundle completely, as optionally paged discovery metadata, as a page of selected complete records, or as direct-link and retained-closure membership and direct referrers.",
      args: z.object({
        inputJson: jsonInputArgument(
          `JSON or JSON file with absolute path, detail, optional source-record filters, summary/records/links offset/limit, optional compact for summary/links, and links traversal/linked_evidence_id/link_status (default all with a linked ID, otherwise missing). ${evidenceProcedureFilterGuidance}`,
          inspectEvidenceBundleCliInputSchema,
        ),
      }),
      run: ({ args }) =>
        withCommandCancellation((signal) =>
          logCliResult(
            logger,
            CLI_COMMANDS.inspectEvidenceBundle,
            "Evidence bundle inspection failed",
            async () => {
              const input = await parseCliJsonInput(
                args.inputJson,
                CLI_COMMANDS.inspectEvidenceBundle,
                signal,
              );
              if (!input.ok) return input;
              const parsed = inspectEvidenceBundleCliInputSchema.safeParse(
                input.value,
              );
              if (!parsed.success)
                return err(
                  analysisInputErrorFromIssues(
                    CLI_COMMANDS.inspectEvidenceBundle,
                    parsed.error.issues,
                    input.value,
                  ),
                );
              return inspectEvidenceBundleCommand(parsed.data, signal);
            },
          ),
        ),
    },
    {
      source: {
        kind: "host",
        outputContracts: [
          contractNamed(SESSION_TOOL_CONTRACTS, "get_evidence_bundle"),
        ],
      },
    },
  );
  registerContractDocumentCommand(
    cli,
    logger,
    contractNamed(ANALYSIS_VIEW_TOOL_CONTRACTS, "inspect_analysis_view"),
    {
      description:
        "Project a selected view of completed Evidence JSON for a supported analysis operation. For inventory rows, use --format csv or --format tsv with --filter-output normalized_result.items and --columns logical_path,artifact_id (if those fields are included in the view).",
      document: "Inline workflow JSON or JSON file path",
      callerPaths: [
        ["source", "path"],
        ["view", "artifact_path"],
      ],
      cliOptions: {
        evidenceBundle: localPathStringSchema
          .optional()
          .describe(
            "Read the exact retained-evidence source ID from this local Evidence bundle without reopening the target; omit for inline Evidence",
          ),
      },
    },
    async (document, { signal, operation, cliOptions }) => {
      const resources = new ArtifactResourceScope();
      const bundlePath = cliOptions.evidenceBundle;
      const result = await finishAnalysisCommand(
        async () => {
          const { inspectAnalysisView } =
            await import("../application/analysisView/AnalysisViewService.js");
          return inspectAnalysisView(document, undefined, {
            signal,
            resources,
            agentBudgetSeed: cliPublicationInvocation().agentBudgetSeed,
            ...(bundlePath === undefined
              ? {}
              : { evidenceBundlePath: bundlePath }),
          });
        },
        resources,
        ANALYSIS_VIEW_PROVIDER.id,
        operation,
        signal,
      );
      if (result.ok) await renewReadRetainedEvidence(document, bundlePath);
      return cliOutcomeFromResult(
        result,
        bundlePath === undefined ? "Application workflow failed" : undefined,
      );
    },
  );
};
