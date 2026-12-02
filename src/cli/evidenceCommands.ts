import { withCommandCancellation } from "./commandCancellation.js";
import { parseCliJsonInput } from "./cliJsonInput.js";
import { analysisInputErrorFromIssues } from "../domain/inputIssueProjection.js";
import { bundleComparisonInputSchema } from "../domain/bundleComparison.js";
import { cliCommandFor } from "../contracts/cliCommandNames.js";
import { registerCliCommand } from "./commandRegistry.js";
import type { CliInstance } from "./types.js";
import { z } from "zod";

import {
  auditEvidenceBundleCommand,
  compareEvidenceBundlesCommand,
  exportEvidenceBundleCommand,
  importEvidenceBundleCommand,
} from "../application/EvidenceBundleCommands.js";
import { logCliCommand } from "../cliLogging.js";
import type { Logger } from "pino";
import { CLI_COMMANDS } from "../contracts/cliCommandNames.js";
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
          flags: { record_pairs: "--record_pairs" },
        },
      ],
    },
  );
  registerCliCommand(
    cli,
    cliCommandFor("audit_evidence_bundle"),
    {
      description:
        "Audit one canonical Evidence bundle for leaked credentials, host identifiers, and local paths without printing matched values",
      args: z.object({
        path: localPathStringSchema.describe("Evidence bundle JSON path"),
      }),
      run: ({ args }) =>
        withCommandCancellation((signal) =>
          logCliCommand(logger, "evidence-audit", async () => {
            const audited = await auditEvidenceBundleCommand(
              args.path,
              signal,
            );
            return audited.ok ? audited.value : cliError(audited.error);
          }),
        ),
    },
    {
      operations: [{ name: "audit_evidence_bundle", flags: {} }],
    },
  );
};

const cliError = (error: AnalysisError): JsonValue => ({
  error: "Analysis failed",
  ...projectAnalysisError(error),
});
