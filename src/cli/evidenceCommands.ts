import { ArtifactResourceScope } from "../resources/index.js";
import { finishAnalysisCommand } from "./finishAnalysisCommand.js";
import { ARTIFACT_COMPARISON_PROVIDER } from "../domain/comparisonEvidenceIdentity.js";
import type { Evidence } from "../domain/evidence.js";
import { withCommandCancellation } from "./commandCancellation.js";
import { parseCliJsonInput } from "./cliJsonInput.js";
import { analysisInputErrorFromIssues } from "../domain/inputIssueProjection.js";
import { bundleComparisonInputSchema } from "../domain/bundleComparison.js";
import { CLI_SINGLE_REPORT_FORMATS } from "./cliOutput.js";
import { registerCliCommand } from "./commandRegistry.js";
import type { CliInstance } from "./types.js";
import { z } from "zod";

import {
  compareEvidenceBundlesCommand,
  exportEvidenceBundleCommand,
  importEvidenceBundleCommand,
  writeEvidenceReportCommand,
} from "../application/EvidenceBundleCommands.js";
import { clusterArtifactEvidenceCommand } from "../application/artifacts/ArtifactFamilyClusteringCommand.js";
import { SESSION_TOOL_CONTRACTS } from "../contracts/sessionToolContracts.js";
import { contractNamed } from "./contractCliDescription.js";
import { registerContractCommand } from "./contractCommand.js";
import { publishCliEvidenceOutcome } from "./analysisEvidenceDelivery.js";
import { err, ok } from "../domain/result.js";
import { logCliResult, cliOutcomeFromResult } from "../cliLogging.js";
import type { Logger } from "pino";
import { CLI_COMMANDS } from "../contracts/cliCommandNames.js";
import { localPathStringSchema } from "../domain/localPath.js";
import { shellQuote } from "../domain/desktop/shellQuote.js";

export const registerEvidenceCommands = (
  cli: CliInstance,
  logger: Logger,
): void => {
  registerCliCommand(cli, CLI_COMMANDS.evidenceImport, {
    description:
      "Validate an Evidence bundle or analysis snapshot and count records and Unknown revisions. This CLI command does not retain them in an MCP session.",
    args: z.object({
      path: localPathStringSchema.describe(
        "Evidence bundle or snapshot JSON path",
      ),
    }),
    options: z.object({
      snapshot: z
        .boolean()
        .default(false)
        .describe(
          "Read historical Evidence from a validated analysis snapshot",
        ),
    }),
    run: ({ args, options }) =>
      withCommandCancellation((signal) =>
        logCliResult(logger, "evidence-import", "Analysis failed", () =>
          importEvidenceBundleCommand(args.path, options.snapshot, signal),
        ),
      ),
  });
  registerCliCommand(
    cli,
    CLI_COMMANDS.evidenceExport,
    {
      description:
        "Validate and atomically export the whole bundle as canonical Evidence JSON. Export cannot split a bundle or convert it for older readers.",
      reportFormats: CLI_SINGLE_REPORT_FORMATS,
      args: z.object({
        source: localPathStringSchema.describe(
          "Existing evidence bundle JSON path",
        ),
        output: localPathStringSchema.describe("Canonical output JSON path"),
      }),
      options: z.object({
        overwrite: z.boolean().default(false).describe("Replace output file"),
      }),
      run: ({ args, options }) =>
        withCommandCancellation((signal) =>
          logCliResult(logger, "evidence-export", "Analysis failed", () =>
            exportEvidenceBundleCommand(
              args.source,
              args.output,
              options.overwrite,
              signal,
            ),
          ),
        ),
    },
    {
      operations: [
        {
          name: "export_evidence_bundle",
          flags: { overwrite: "--overwrite" },
        },
      ],
    },
  );
  registerContractCommand(
    cli,
    logger,
    contractNamed(SESSION_TOOL_CONTRACTS, "cluster_artifacts"),
    {
      description:
        "Cluster artifact inventory Evidence files and retain complete results",
      handlerFields: ["members"],
      evidenceDelivery: true,
      cliOptions: {
        member: z
          .array(localPathStringSchema)
          .min(2)
          .describe("Evidence JSON file; repeat for each member"),
      },
    },
    async (input, { signal, operation, cliOptions, delivery }) => {
      const resources = new ArtifactResourceScope();
      let sourceEvidence: readonly Evidence[] = [];
      const clustered = await finishAnalysisCommand(
        async () => {
          const execution = await clusterArtifactEvidenceCommand({
            memberPaths: cliOptions.member,
            ...(input.shared_member_minimum === undefined
              ? {}
              : { sharedMemberMinimum: input.shared_member_minimum }),
            ...(input.offset === undefined ? {} : { offset: input.offset }),
            ...(input.limit === undefined ? {} : { limit: input.limit }),
            budgets: {
              ...(input.max_members === undefined
                ? {}
                : { max_members: input.max_members }),
              ...(input.max_index_nodes === undefined
                ? {}
                : { max_index_nodes: input.max_index_nodes }),
              ...(input.max_working_bytes === undefined
                ? {}
                : { max_working_bytes: input.max_working_bytes }),
            },
            signal,
            resources,
          });
          if (!execution.ok) return execution;
          sourceEvidence = execution.value.sources;
          return ok(execution.value.evidence);
        },
        resources,
        ARTIFACT_COMPARISON_PROVIDER.id,
        operation,
        signal,
      );
      return publishCliEvidenceOutcome(cliOutcomeFromResult(clustered), {
        operation,
        signal,
        detail: delivery?.detail,
        evidenceOutput: delivery?.evidenceOutput,
        sourceEvidence,
      });
    },
  );
  registerCliCommand(cli, CLI_COMMANDS.evidenceReport, {
    description:
      "Write a Markdown report of an Evidence bundle for people to read: targets, findings by confidence, open questions and record summaries",
    reportFormats: CLI_SINGLE_REPORT_FORMATS,
    args: z.object({
      source: localPathStringSchema.describe(
        "Existing evidence bundle JSON path",
      ),
      output: localPathStringSchema.describe("Markdown report output path"),
    }),
    options: z.object({
      overwrite: z.boolean().default(false).describe("Replace output file"),
    }),
    run: ({ args, options }) =>
      withCommandCancellation((signal) =>
        logCliResult(logger, "evidence-report", "Analysis failed", () =>
          writeEvidenceReportCommand({
            sourcePath: args.source,
            outputPath: args.output,
            overwrite: options.overwrite,
            presentation: evidenceReportPresentation,
            signal,
          }),
        ),
      ),
  });
  registerCliCommand(
    cli,
    CLI_COMMANDS.compare,
    {
      description:
        "Compare two canonical Evidence bundles by record identity; use compare-artifacts for artifact inventory contents",
      args: z.object({
        left: localPathStringSchema.describe("Left Evidence bundle JSON path"),
        right: localPathStringSchema.describe(
          "Right Evidence bundle JSON path",
        ),
      }),
      options: z.object({
        record_pairs: z
          .string()
          .optional()
          .describe(
            "Inline JSON array or local JSON file of left_evidence_id/right_evidence_id pairs",
          ),
      }),
      run: ({ args, options }) =>
        withCommandCancellation((signal) =>
          logCliResult(logger, "compare", "Analysis failed", async () => {
            const decoded =
              options.record_pairs === undefined
                ? { ok: true as const, value: [] }
                : await parseCliJsonInput(
                    options.record_pairs,
                    "compare_bundles",
                    signal,
                  );
            if (!decoded.ok) return decoded;
            const input = { record_pairs: decoded.value };
            const selected = bundleComparisonInputSchema
              .pick({ record_pairs: true })
              .safeParse(input);
            if (!selected.success)
              return err(
                analysisInputErrorFromIssues(
                  "compare_bundles",
                  selected.error.issues,
                  input,
                ),
              );
            return compareEvidenceBundlesCommand({
              leftPath: args.left,
              rightPath: args.right,
              recordPairs: selected.data.record_pairs,
              signal,
            });
          }),
        ),
    },
    {
      operations: [
        {
          name: "compare_bundles",
          flags: { record_pairs: "--record-pairs" },
        },
      ],
    },
  );
};

const evidenceReportPresentation = (bundlePath: string) => ({
  generatedBy: `rea ${CLI_COMMANDS.evidenceReport}`,
  recordCommand: `rea ${CLI_COMMANDS.inspectEvidenceBundle} ${shellQuote(
    JSON.stringify({
      path: bundlePath,
      detail: "records",
      filters: { evidence_id: "<evidence ID>" },
    }),
  )} --json`,
});
