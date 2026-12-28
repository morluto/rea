import { z } from "zod";
import { CLI_COMMANDS } from "../contracts/cliCommandNames.js";
import {
  artifactBatchConcurrencySchema,
  artifactBatchManifestSchema,
} from "../domain/artifactBatchManifest.js";
import { analysisInputErrorFromIssues } from "../domain/inputIssueProjection.js";
import { localPathStringSchema } from "../domain/localPath.js";
import { err } from "../domain/result.js";
import { CliOutcome, cliFailureOutcome, logCliOutcome } from "../cliLogging.js";
import { registerCliCommand } from "./commandRegistry.js";
import { withCommandCancellation } from "./commandCancellation.js";
import { parseCliJsonInput } from "./cliJsonInput.js";
import { jsonInputArgument } from "./jsonInputArgument.js";
import { registerCliScopeCleanup } from "./cliResources.js";
import { directFailureProjection } from "./directAnalysisFailure.js";
import { cliDecimalField } from "./options.js";
import { runArtifactBatch } from "../application/artifacts/ArtifactBatch.js";
import { ARTIFACT_TOOL_CONTRACTS } from "../contracts/artifactToolContracts.js";
import { OPEN_BINARY_TOOL_CONTRACT } from "../contracts/openBinaryToolContract.js";
import { contractNamed } from "./contractCliDescription.js";
import type { CliSessionTarget } from "./contractCliDescriptionTypes.js";
import { registerContractCommand } from "./contractCommand.js";
import { PRODUCER_LIMITS_HELP } from "./producerLimitsOption.js";
import { runOnSessionTarget } from "./contractCommandRunners.js";

import { ARTIFACT_FORMAT_HINTS } from "../domain/targetFormats.js";
import type { DirectAnalysis } from "../composition/directAnalysis.js";
import { createArtifactExtractionDestination } from "../application/artifacts/ArtifactExtractionDestination.js";
import type { Logger } from "pino";
import type { CliInstance } from "./types.js";

const artifactTarget = {
  description: "Application or package path",
  open: {
    contract: OPEN_BINARY_TOOL_CONTRACT,
    fields: {
      format: {
        name: "targetFormat",
        values: ARTIFACT_FORMAT_HINTS,
        description:
          "Read the target as an ESP flash dump (esp-flash-image; required with --flash-offset or --partition-table-offset) or as an ESP8266 firmware image (esp8266-image, never detected because it shares the ESP32 image magic)",
      },
      flash_offset: {
        description: "Flash address (0xhex) of the dump's first byte",
      },
      partition_table_offset: {
        description:
          "Flash address (0xhex, a multiple of 0x1000) of the partition table; disables the table scan",
      },
    },
  },
} as const satisfies CliSessionTarget;

const artifactFields = {
  integrity_policy: {
    description: "Behavior when declared artifact integrity does not match",
  },
} as const;

const retainArtifactBatch = registerCliScopeCleanup(
  CLI_COMMANDS.batchArtifacts,
  "Artifact report cleanup remains incomplete",
);

const registerArtifactBatchCommand = (
  cli: CliInstance,
  logger: Logger,
  runProviderAnalysis: DirectAnalysis["runProviderAnalysis"],
): void => {
  const command = CLI_COMMANDS.batchArtifacts;
  registerCliCommand(cli, command, {
    description:
      "Inspect local artifacts independently and report results in manifest order",
    args: z.object({
      manifest: jsonInputArgument(
        "JSON manifest file, or - for stdin",
        artifactBatchManifestSchema,
        localPathStringSchema,
      ),
    }),
    options: z.object({
      concurrency: cliDecimalField(artifactBatchConcurrencySchema).describe(
        "Maximum simultaneous inspections (1 to 8, default 4)",
      ),
    }),
    run: ({ args, options }) =>
      withCommandCancellation((signal) =>
        logCliOutcome(logger, command, async () => {
          const input = await parseCliJsonInput(
            args.manifest,
            command,
            signal,
            { source: "file-or-stdin" },
          );
          if (!input.ok) return cliFailureOutcome(input.error);
          const parsed = artifactBatchManifestSchema.safeParse(input.value);
          if (!parsed.success)
            return cliFailureOutcome(
              analysisInputErrorFromIssues(
                command,
                parsed.error.issues,
                input.value,
                { schema: artifactBatchManifestSchema },
              ),
            );
          const report = await runArtifactBatch(parsed.data, {
            concurrency: options.concurrency,
            signal,
            retainCleanup: retainArtifactBatch,
            inspect: async (path, parameters, itemSignal, selection) => {
              const result = await runProviderAnalysis(
                path,
                "inspect_artifact",
                parameters,
                logger,
                itemSignal,
                selection,
              );
              return result.ok ? result : err(directFailureProjection(result));
            },
          });
          if (!report.ok) return cliFailureOutcome(report.error);
          return new CliOutcome(
            report.value,
            report.value.summary.failed > 0
              ? { kind: "completedReport" }
              : undefined,
          );
        }),
      ),
  });
};

export const registerInventoryCommands = (
  cli: CliInstance,
  logger: Logger,
  runProviderAnalysis: DirectAnalysis["runProviderAnalysis"],
): void => {
  registerArtifactBatchCommand(cli, logger, runProviderAnalysis);
  const run = runOnSessionTarget(runProviderAnalysis, logger);
  registerContractCommand(
    cli,
    logger,
    contractNamed(ARTIFACT_TOOL_CONTRACTS, "inspect_artifact"),
    {
      description:
        "Inspect one artifact and return all available observations and next probes",
      sessionTarget: artifactTarget,
      jsonText: ["artifact_limits"],
      fields: artifactFields,
      omit: { path: "The positional target is the selected file or directory" },
      evidenceDelivery: true,
    },
    run,
  );
  registerContractCommand(
    cli,
    logger,
    contractNamed(ARTIFACT_TOOL_CONTRACTS, "inspect_jvm_members"),
    {
      description:
        "Read declarations, interfaces, class constants or member references from a JVM class",
      sessionTarget: { description: "JVM class file" },
      fields: {
        table: {
          description:
            "Read fields, methods, interfaces, class_constants or references",
        },
        owner: {
          description:
            "Exact symbolic owner for references, such as java/lang/StringBuilder",
        },
        name: {
          description:
            "Exact member or class name, including array descriptors for class constants",
        },
        include_bytecode: {
          description:
            "Include the original Code bytes and SHA-256 for selected methods",
        },
        descriptor: {
          description: "Exact field or method descriptor, such as (I)V",
        },
        offset: {
          description: "Zero-based offset within matching JVM rows",
        },
        limit: { description: "Maximum matching rows to return" },
      },
    },
    run,
  );
  registerContractCommand(
    cli,
    logger,
    contractNamed(ARTIFACT_TOOL_CONTRACTS, "extract_artifact"),
    {
      description:
        "Extract all or selected regular artifact contents safely; DMG extraction is unavailable",
      sessionTarget: artifactTarget,
      jsonText: ["artifact_limits", "jar_class"],
      fields: {
        ...artifactFields,
        occurrence_ids: {
          name: "occurrenceId",
          description:
            "Inventory occurrence ID to extract (repeatable); omit to extract all regular entries",
        },
      },
      evidenceDelivery: true,
    },
    (input, context) =>
      run(
        {
          ...input,
          output_root: createArtifactExtractionDestination(input.output_root),
        },
        context,
      ),
  );
};

export const registerAppleBundleCommands = (
  cli: CliInstance,
  logger: Logger,
  runProviderAnalysis: DirectAnalysis["runProviderAnalysis"],
): void => {
  const run = runOnSessionTarget(runProviderAnalysis, logger);
  const contract = <
    Name extends (typeof ARTIFACT_TOOL_CONTRACTS)[number]["name"],
  >(
    name: Name,
  ) => contractNamed(ARTIFACT_TOOL_CONTRACTS, name);
  registerContractCommand(
    cli,
    logger,
    contract("inspect_keyed_archive"),
    {
      description:
        "Inspect a Foundation keyed archive as an object-reference graph",
      sessionTarget: {
        description: "Foundation plist archive or Apple app bundle",
      },
      positionals: ["path"],
      fields: {
        path: {
          name: "archive",
          description:
            "Relative archive path (required for bundles; omit for a standalone archive)",
        },
        root: { description: "Named $top archive root" },
        offset: { description: "First original object-table index" },
        limit: { description: "Maximum object-table entries to return" },
      },
    },
    run,
  );
  registerContractCommand(
    cli,
    logger,
    contract("trace_dylib_resolution"),
    {
      description:
        "Trace dyld load-path resolution for a Mach-O or every executable in an app bundle",
      sessionTarget: { description: "Mach-O file or Apple .app bundle path" },
      fields: {
        roots: {
          name: "root",
          description:
            "Process root relative to the bundle or the Mach-O's directory (repeatable)",
        },
        architecture: { description: "Trace only this slice of each root" },
      },
    },
    run,
  );
  registerContractCommand(
    cli,
    logger,
    contract("inspect_asset_catalog"),
    {
      description: "Inspect compiled Apple asset catalog metadata",
      sessionTarget: { description: "Apple .app bundle path" },
      jsonText: ["producer_limits"],
      fields: {
        offset: { description: "First metadata record" },
        limit: { description: "Maximum records to return" },
        producer_limits: { description: PRODUCER_LIMITS_HELP },
      },
    },
    run,
  );
  registerContractCommand(
    cli,
    logger,
    contract("decode_interface_builder"),
    {
      description:
        "Decode compiled storyboard and nib archives from an app bundle",
      sessionTarget: { description: "Apple .app bundle path" },
      fields: {
        max_documents: { description: "Maximum archives to decode" },
        max_objects: { description: "Maximum graph objects" },
        max_connections: { description: "Maximum decoded connections" },
      },
      omit: {
        detail:
          "One-shot output is complete Evidence; this command has no summary delivery",
      },
    },
    run,
  );
};
