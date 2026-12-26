import { z } from "zod";
import type { Logger } from "pino";
import type { CliInstance } from "./types.js";
import { CLI_COMMANDS } from "../contracts/cliCommandNames.js";
import { timerDurationMsSchema } from "../domain/analysisResourceLimits.js";
import { localPathStringSchema } from "../domain/localPath.js";
import { analysisProviderSelectorSchema } from "../domain/providerSelection.js";
import { logCliOutcome } from "../cliLogging.js";
import { registerCliCommand } from "./commandRegistry.js";
import { cliDecimalField } from "./options.js";
import { withCommandCancellation } from "./commandCancellation.js";
import {
  AnalysisInputError,
  cancelledBy,
} from "../domain/analysisErrorCore.js";

const batchOptionsSchema = z.object({
  target: localPathStringSchema
    .optional()
    .describe("Open this local target before the call list"),
  provider: analysisProviderSelectorSchema
    .optional()
    .describe("Choose an analysis provider for this session"),
  out: localPathStringSchema
    .optional()
    .describe("Directory for exclusively created <id>.json results"),
  jsonl: z
    .boolean()
    .default(false)
    .describe("Explicitly select the default JSONL output"),
  continue: z
    .boolean()
    .default(false)
    .describe("Continue after a failed call and return a failing exit status"),
  stopOnError: z
    .boolean()
    .default(false)
    .describe("Stop on first error (default)"),
  snapshot: localPathStringSchema
    .optional()
    .describe("Save an analysis snapshot before closing"),
  timeoutMs: cliDecimalField(timerDurationMsSchema)
    .optional()
    .describe("Per-call MCP timeout in milliseconds"),
});
export type BatchOptions = z.output<typeof batchOptionsSchema>;

export const registerBatchCommands = (
  cli: CliInstance,
  logger: Logger,
  environment: Readonly<NodeJS.ProcessEnv>,
): void => {
  registerCliCommand(cli, CLI_COMMANDS.batch, {
    description:
      "Run ordered tool calls in one local session and stream JSONL results",
    args: z.object({
      calls: localPathStringSchema.describe(
        "JSON call-list file, or - for stdin",
      ),
    }),
    options: batchOptionsSchema,
    reportFormats: ["jsonl"],
    outputPolicy: "jsonl-stream",
    run: ({ args, options, records, structuredOutput }) =>
      withCommandCancellation(async (signal) => {
        if (records === undefined)
          throw new Error("Batch requires a record stream");
        const outcome = await logCliOutcome(
          logger,
          CLI_COMMANDS.batch,
          async () => {
            if (options.continue && options.stopOnError)
              throw new AnalysisInputError("batch", {
                userMessage: "Choose either --continue or --stop-on-error.",
              });
            if (
              options.out !== undefined &&
              (options.jsonl || structuredOutput)
            )
              throw new AnalysisInputError("batch", {
                userMessage:
                  "Remove --out to write JSONL to stdout, or remove --jsonl and --format to write files.",
              });
            const { runBatchCommand } = await import("./runBatchCommand.js");
            return runBatchCommand({
              path: args.calls,
              options,
              logger,
              environment,
              signal,
              emit: async (record) => {
                try {
                  await records.write(record, signal);
                } catch (cause: unknown) {
                  if (signal.aborted && cause === signal.reason)
                    throw cancelledBy("batch", signal);
                  throw cause;
                }
              },
            });
          },
        );
        if (outcome.failure?.kind === "analysis") {
          const record = {
            id: null,
            tool: "batch",
            status: "error",
            error: outcome.failure.projection,
          };
          if (!records.interrupted) {
            try {
              await records.write(record, signal);
            } catch (cause: unknown) {
              if (!signal.aborted || cause !== signal.reason) throw cause;
            }
          }
          if (records.interrupted)
            process.stderr.write(JSON.stringify(record) + "\n");
        }
        return outcome;
      }),
  });
};
