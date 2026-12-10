import { ArtifactResourceScope } from "../resources/index.js";
import { finishAnalysisCommand } from "./finishAnalysisCommand.js";
import { ARTIFACT_COMPARISON_PROVIDER } from "../domain/comparisonEvidenceIdentity.js";
import type { Evidence } from "../domain/evidence.js";
import { withCommandCancellation } from "./commandCancellation.js";
import { parseCliJsonInput } from "./cliJsonInput.js";
import { analysisInputErrorFromIssues } from "../domain/inputIssueProjection.js";
import { bundleComparisonInputSchema } from "../domain/bundleComparison.js";
import { registerCliCommand } from "./commandRegistry.js";
import type { CliInstance } from "./types.js";
import { z } from "zod";

import {
  compareEvidenceBundlesCommand,
  exportEvidenceBundleCommand,
  importEvidenceBundleCommand,
} from "../application/EvidenceBundleCommands.js";
import { clusterArtifactEvidenceCommand } from "../application/artifacts/ArtifactFamilyClusteringCommand.js";
import { artifactFamilyClusteringInputSchema } from "../contracts/artifactFamilyClusteringContracts.js";
import { publishCliAnalysisEvidence } from "./analysisEvidenceDelivery.js";
import { ok } from "../domain/result.js";
import { logCliCommand } from "../cliLogging.js";
import type { Logger } from "pino";
import { CLI_COMMANDS, cliCommandFor } from "../contracts/cliCommandNames.js";
import type { JsonValue } from "../domain/jsonValue.js";
import { projectAnalysisError } from "../domain/analysisErrorProjection.js";
import type { AnalysisError } from "../domain/analysisErrorBase.js";
import { localPathStringSchema } from "../domain/localPath.js";

/** Register caller-path Evidence commands. */
export const registerEvidenceCommands = (
  cli: CliInstance,
  logger: Logger,
): void => {
  registerCliCommand(cli, CLI_COMMANDS.evidenceImport, {
    description:
      "Validate a standalone Evidence bundle and count records and Unknown revisions; does not retain them in an MCP session",
    args: z.object({
      path: localPathStringSchema.describe("Evidence bundle JSON path"),
    }),
    run: ({ args }) =>
      withCommandCancellation((signal) =>
        logCliCommand(logger, "evidence-import", async () => {
          const imported = await importEvidenceBundleCommand(args.path, signal);
          return imported.ok ? imported.value : cliError(imported.error);
        }),
      ),
  });
  registerCliCommand(cli, CLI_COMMANDS.evidenceExport, {
    description: "Validate and atomically export canonical Evidence JSON",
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
        logCliCommand(logger, "evidence-export", async () => {
          const exported = await exportEvidenceBundleCommand(
            args.source,
            args.output,
            options.overwrite,
            signal,
          );
          return exported.ok ? exported.value : cliError(exported.error);
        }),
      ),
  });
  registerCliCommand(
    cli,
    cliCommandFor("cluster_artifacts"),
    {
      description:
        "Cluster artifact inventory Evidence files and retain complete results",
      options: z.object({
        member: z
          .array(localPathStringSchema)
          .min(2)
          .describe("Evidence JSON file; repeat for each member"),
        "shared-member-minimum":
          artifactFamilyClusteringInputSchema.shape.shared_member_minimum,
        offset: artifactFamilyClusteringInputSchema.shape.offset
          .removeDefault()
          .optional()
          .describe("First family row (zero-based)."),
        limit: artifactFamilyClusteringInputSchema.shape.limit
          .removeDefault()
          .optional()
          .describe(
            "Maximum family rows; unplaced members and the member index stay complete.",
          ),
        "max-members": artifactFamilyClusteringInputSchema.shape.max_members,
        "max-index-nodes":
          artifactFamilyClusteringInputSchema.shape.max_index_nodes,
        "max-working-bytes":
          artifactFamilyClusteringInputSchema.shape.max_working_bytes,
        detail: artifactFamilyClusteringInputSchema.shape.detail,
        evidence_output: localPathStringSchema
          .optional()
          .describe(
            "Write the complete result and source Evidence bundle; never overwrites",
          ),
      }),
      run: ({ options }) =>
        withCommandCancellation((signal) =>
          logCliCommand(logger, "cluster-artifacts", async () => {
            const resources = new ArtifactResourceScope();
            let sourceEvidence: readonly Evidence[] = [];
            const clustered = await finishAnalysisCommand(
              async () => {
                const execution = await clusterArtifactEvidenceCommand({
                  memberPaths: options.member,
                  ...(options["shared-member-minimum"] === undefined
                    ? {}
                    : {
                        sharedMemberMinimum: options["shared-member-minimum"],
                      }),
                  ...(options.offset === undefined
                    ? {}
                    : { offset: options.offset }),
                  ...(options.limit === undefined
                    ? {}
                    : { limit: options.limit }),
                  budgets: {
                    ...(options["max-members"] === undefined
                      ? {}
                      : { max_members: options["max-members"] }),
                    ...(options["max-index-nodes"] === undefined
                      ? {}
                      : { max_index_nodes: options["max-index-nodes"] }),
                    ...(options["max-working-bytes"] === undefined
                      ? {}
                      : { max_working_bytes: options["max-working-bytes"] }),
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
              "cluster_artifacts",
              signal,
            );
            return publishCliAnalysisEvidence(clustered, {
              operation: "cluster_artifacts",
              signal,
              detail: options.detail,
              evidenceOutput: options.evidence_output,
              sourceEvidence,
            });
          }),
        ),
    },
    {
      operations: [
        {
          name: "cluster_artifacts",
          flags: {
            members: "--member",
            shared_member_minimum: "--shared-member-minimum",
            offset: "--offset",
            limit: "--limit",
            max_members: "--max-members",
            max_index_nodes: "--max-index-nodes",
            max_working_bytes: "--max-working-bytes",
          },
        },
      ],
    },
  );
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
          logCliCommand(logger, "compare", async () => {
            const decoded =
              options.record_pairs === undefined
                ? { ok: true as const, value: [] }
                : await parseCliJsonInput(
                    options.record_pairs,
                    "compare_bundles",
                    signal,
                  );
            if (!decoded.ok) return decoded.error;
            const input = { record_pairs: decoded.value };
            const selected = bundleComparisonInputSchema
              .pick({ record_pairs: true })
              .safeParse(input);
            if (!selected.success)
              return cliError(
                analysisInputErrorFromIssues(
                  "compare_bundles",
                  selected.error.issues,
                  input,
                ),
              );
            const compared = await compareEvidenceBundlesCommand({
              leftPath: args.left,
              rightPath: args.right,
              recordPairs: selected.data.record_pairs,
              signal,
            });
            return compared.ok ? compared.value : cliError(compared.error);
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

const cliError = (error: AnalysisError): JsonValue => ({
  error: "Analysis failed",
  ...projectAnalysisError(error),
});
