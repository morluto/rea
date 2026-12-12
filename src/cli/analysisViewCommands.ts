import { z } from "zod";

import { ArtifactResourceScope } from "../resources/index.js";
import { ANALYSIS_VIEW_PROVIDER } from "../domain/investigationProviders.js";
import { inspectEvidenceBundleCommand } from "../application/EvidenceBundleCommands.js";
import { ANALYSIS_VIEW_TOOL_CONTRACTS } from "../contracts/analysisViewToolContracts.js";
import {
  getEvidenceBundleInputSchema,
  importEvidenceBundleInputSchema,
} from "../contracts/sessionToolSchemas.js";
import { CLI_COMMANDS } from "../contracts/cliCommandNames.js";
import { parseCliJsonInput } from "./cliJsonInput.js";
import { logCliCommand } from "../cliLogging.js";
import { projectAnalysisError } from "../domain/analysisErrorProjection.js";
import { analysisInputErrorFromIssues } from "../domain/inputIssueProjection.js";
import type { Logger } from "pino";
import { registerCliCommand } from "./commandRegistry.js";
import type { CliInstance } from "./types.js";
import { localPathStringSchema } from "../domain/localPath.js";
import { withCommandCancellation } from "./commandCancellation.js";
import { cliPublicationInvocation } from "./cliEvidencePublication.js";
import type { Evidence } from "../domain/evidence.js";
import {
  renewRetainedEvidence,
  retainedCleanupError,
  type RetainedCleanupFailure,
} from "./cliEvidenceRetention.js";

/** The Evidence files a successful view read: its file source and bundle. */
const renewReadRetainedEvidence = async (
  document: unknown,
  bundlePath: string | undefined,
  signal: AbortSignal,
) => {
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
  const failures: RetainedCleanupFailure[] = [];
  for (const path of [sourcePath, bundlePath]) {
    if (typeof path !== "string") continue;
    const cleanupFailures = await renewRetainedEvidence(
      path,
      retention,
      Date.now(),
      signal,
    );
    if (cleanupFailures !== undefined) failures.push(...cleanupFailures);
  }
  return failures.length === 0 ? undefined : failures;
};
/**
 * Renewal is best-effort, except cleanup that could not be confirmed: its
 * owners are reported with the completed view preserved as the partial
 * observation, not discarded or replaced by the error alone.
 */
const renewalCleanupFailure = async (
  document: unknown,
  bundlePath: string | undefined,
  signal: AbortSignal,
  completed: Evidence,
) => {
  const cleanupFailures = await renewReadRetainedEvidence(
    document,
    bundlePath,
    signal,
  );
  return cleanupFailures === undefined
    ? undefined
    : {
        error: "Application workflow failed",
        ...projectAnalysisError(
          retainedCleanupError(cleanupFailures).retainPartialObservation(
            completed,
          ),
        ),
      };
};
import { contractNamed } from "./contractCliDescription.js";
import { registerContractDocumentCommand } from "./contractDocumentCommand.js";
import { finishAnalysisCommand } from "./finishAnalysisCommand.js";
import { jsonInputArgument } from "./jsonInputArgument.js";

const inspectEvidenceBundleCliInputSchema =
  getEvidenceBundleInputSchema.safeExtend({
    path: importEvidenceBundleInputSchema.shape.path,
  });

/** Project selected views of completed analysis Evidence through the CLI. */
export const registerAnalysisViewCommands = (
  cli: CliInstance,
  logger: Logger,
): void => {
  registerCliCommand(cli, CLI_COMMANDS.inspectEvidenceBundle, {
    description:
      "Inspect a local Evidence bundle completely, as optionally paged discovery metadata, as a page of selected complete records, or as direct-link and retained-closure membership and direct referrers.",
    args: z.object({
      inputJson: jsonInputArgument(
        "JSON or JSON file with absolute path, detail, optional source-record filters, summary/records/links offset/limit, and links traversal/linked_evidence_id/link_status (default all with a linked ID, otherwise missing)",
        inspectEvidenceBundleCliInputSchema,
      ),
    }),
    run: ({ args }) =>
      withCommandCancellation((signal) =>
        logCliCommand(logger, CLI_COMMANDS.inspectEvidenceBundle, async () => {
          const input = await parseCliJsonInput(
            args.inputJson,
            CLI_COMMANDS.inspectEvidenceBundle,
            signal,
          );
          if (!input.ok) return input.error;
          const parsed = inspectEvidenceBundleCliInputSchema.safeParse(
            input.value,
          );
          if (!parsed.success)
            return {
              error: "Evidence bundle inspection failed",
              ...projectAnalysisError(
                analysisInputErrorFromIssues(
                  CLI_COMMANDS.inspectEvidenceBundle,
                  parsed.error.issues,
                  input.value,
                ),
              ),
            };
          const result = await inspectEvidenceBundleCommand(
            parsed.data,
            signal,
          );
          return result.ok
            ? result.value
            : {
                error: "Evidence bundle inspection failed",
                ...projectAnalysisError(result.error),
              };
        }),
      ),
  });
  registerContractDocumentCommand(
    cli,
    logger,
    contractNamed(ANALYSIS_VIEW_TOOL_CONTRACTS, "inspect_analysis_view"),
    {
      description:
        "Project a selected view of completed Evidence JSON for a supported analysis operation. For inventory rows, use --format csv or --format tsv with --filter-output normalized_result.items and --columns logical_path,artifact_id (if those fields are included in the view).",
      document: "Inline workflow JSON or JSON file path",
      // An evidence-file path is resolved against the operator's working directory.
      // `view.artifact_path` exists only on format_record_headers pages, so
      // no other view's semantic `path` selector is resolved as a file.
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
      // Reading a retained record renews its age in the private cache.
      const renewalFailure = result.ok
        ? await renewalCleanupFailure(
            document,
            bundlePath,
            signal,
            result.value,
          )
        : undefined;
      if (renewalFailure !== undefined) return renewalFailure;
      // Preserve the inline command's existing error label without copying
      // the authenticated completed Evidence or its partial observation.
      return result.ok
        ? result.value
        : bundlePath === undefined
          ? { error: "Application workflow failed", ...result.error }
          : result.error;
    },
  );
};
