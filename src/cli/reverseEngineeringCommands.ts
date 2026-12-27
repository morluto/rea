import { z } from "zod";
import { localPathStringSchema } from "../domain/localPath.js";
import type { Logger } from "pino";
import { OBJDUMP_PROVIDER_IDENTITY } from "../objdump/ObjdumpProviderIdentity.js";
import { RIZIN_PROVIDER_IDENTITY } from "../rizin/RizinProviderIdentity.js";

import { createReverseEngineeringService } from "../composition/reverseEngineering.js";
import { AnalysisError } from "../domain/analysisErrorBase.js";
import {
  AnalysisInputError,
  AnalysisOutputError,
} from "../domain/analysisErrorCore.js";
import type { Evidence } from "../domain/evidence.js";
import { recognizeEvidence } from "../domain/evidenceValidation.js";
import type { JsonValue } from "../domain/jsonValue.js";
import type { Result } from "../domain/result.js";
import { ok } from "../domain/result.js";
import { projectAnalysisError } from "../domain/analysisErrorProjection.js";
import { OBJDUMP_ARTIFACT_OPERATIONS } from "../domain/reverseEngineering.js";
import {
  cliFailureOutcome,
  cliOutcomeFromResult,
  logCliOutcome,
} from "../cliLogging.js";
import { registerCliCommand } from "./commandRegistry.js";
import type { CliInstance } from "./types.js";
import { withCommandCancellation } from "./commandCancellation.js";
import { CLI_COMMANDS } from "../contracts/cliCommandNames.js";
import { GDB_TOOL_CONTRACTS } from "../contracts/gdbToolContracts.js";
import { REVERSE_ENGINEERING_TOOL_CONTRACTS } from "../contracts/reverseEngineeringToolContracts.js";
import { RIZIN_DEBUG_TOOL_CONTRACTS } from "../contracts/rizinDebugToolContracts.js";
import { RIZIN_SUITE_TOOL_CONTRACTS } from "../contracts/rizinSuiteToolContracts.js";
import { contractNamed } from "./contractCliDescription.js";
import {
  registerContractCommand,
  type ContractCommandContext,
} from "./contractCommand.js";
import type {
  ReverseEngineeringOperation,
  ReverseEngineeringService,
} from "../application/reverse/ReverseEngineeringService.js";
import {
  createGdbSessionManager,
  createRizinDebugSessionManager,
} from "../composition/debuggerSessions.js";
import { gdbOneShotCommandMayInvalidateDetachProof } from "../gdb/GdbCommandClassification.js";
import { ProviderCleanupError } from "../domain/providerCleanupError.js";
import {
  retainedDebuggerDiagnostics,
  retainedDebuggerProcessIds,
  retainedDebuggerRemediation,
} from "../process/ownedDebuggerCleanupError.js";
import {
  analysisEvidenceDeliveryOptions,
  cliEvidenceDeliveryInputError,
} from "./analysisEvidenceDeliveryOptions.js";
import {
  deliverCliAnalysisEvidence,
  publishCliAnalysisEvidence,
} from "./analysisEvidenceDelivery.js";
import { finishAnalysisCommand } from "./finishAnalysisCommand.js";
import { errorMessage } from "../kernel/errorMessage.js";
import { isRecord } from "../kernel/isRecord.js";

const executeWithCleanup = async (
  service: ReverseEngineeringService,
  signal: AbortSignal,
  execute: () => Promise<Result<Evidence, AnalysisError>>,
  operation: ReverseEngineeringOperation,
) =>
  finishAnalysisCommand(
    execute,
    service,
    operation === "inspect_with_objdump"
      ? OBJDUMP_PROVIDER_IDENTITY.id
      : RIZIN_PROVIDER_IDENTITY.id,
    operation,
    signal,
    undefined,
    { recoverResolvedCleanup: cleanupOnlyCompleteEvidence },
  );

const cleanupOnlyCompleteEvidence = (
  error: AnalysisError,
): Evidence | undefined => {
  if (
    !(error instanceof AnalysisOutputError) ||
    !error.cleanupOnly ||
    error.partialObservation === undefined
  )
    return undefined;
  const parsed = recognizeEvidence(error.partialObservation);
  if (!parsed.ok || parsed.value === undefined) return undefined;
  const normalized = parsed.value.normalized_result;
  return isRecord(normalized) && normalized.completion_status !== "unknown"
    ? parsed.value
    : undefined;
};

const closeDebuggerCommandSession = async (
  manager: {
    close(sessionId: string): Promise<Result<unknown, AnalysisError>>;
    closeAll(): Promise<void>;
  },
  sessionId: string | undefined,
  providerId: string,
  operation: string,
  log: (cleanup: JsonValue | string) => void,
): Promise<void> => {
  if (sessionId !== undefined) {
    try {
      const closed = await manager.close(sessionId);
      if (!closed.ok) log(projectAnalysisError(closed.error));
    } catch (cause) {
      log(cause instanceof Error ? cause.message : "Unknown cleanup failure");
    }
  }
  try {
    await manager.closeAll();
  } catch (cause) {
    const retainedPids = retainedDebuggerProcessIds(cause);
    throw new ProviderCleanupError(
      providerId,
      sessionId === undefined ? [] : [sessionId],
      {
        reason:
          cause instanceof AggregateError
            ? cause.errors
                .map((error: unknown) => errorMessage(error))
                .join("; ")
            : errorMessage(cause),
        ...retainedDebuggerDiagnostics(cause),
      },
      {
        cause,
        operation,
        ...(retainedPids.length === 0
          ? {}
          : { remediationAction: retainedDebuggerRemediation(retainedPids) }),
      },
    );
  }
};

export const registerReverseEngineeringCommands = (
  cli: CliInstance,
  logger: Logger,
  environment: Readonly<NodeJS.ProcessEnv>,
  createGdbManager: (
    environment: Readonly<NodeJS.ProcessEnv>,
  ) => ReturnType<typeof createGdbSessionManager> = createGdbSessionManager,
  createService: typeof createReverseEngineeringService = createReverseEngineeringService,
): void => {
  const service = createService(environment);
  const objdump = contractNamed(
    REVERSE_ENGINEERING_TOOL_CONTRACTS,
    "inspect_with_objdump",
  );
  const inspectWithObjdump = async (
    input: unknown,
    { signal, delivery }: ContractCommandContext,
  ) => {
    if (delivery === undefined)
      throw new Error("inspect_with_objdump delivers Evidence");
    const result = await executeWithCleanup(
      service,
      signal,
      () => service.inspectWithObjdump(input, { signal }),
      "inspect_with_objdump",
    );
    return result.ok
      ? publishCliAnalysisEvidence(result, {
          operation: "inspect_with_objdump",
          signal,
          detail: delivery.detail,
          evidenceOutput: delivery.evidenceOutput,
          rerunRecoversResult: delivery.rerunRecoversResult,
        })
      : cliOutcomeFromResult(result);
  };
  registerContractCommand(
    cli,
    logger,
    objdump,
    {
      description:
        "Inspect a local artifact using GNU-style objdump arguments and retain the selected command output as Evidence",
      inputBranches: {
        field: "operation",
        values: OBJDUMP_ARTIFACT_OPERATIONS,
      },
      positionals: ["path", "operation"],
      evidenceDelivery: true,
      fields: {
        path: { description: "Path to the local artifact to inspect." },
        operation: { description: "GNU-style objdump operation to run." },
        symbol: {
          description:
            "Native symbol to select with the disassemble operation; the selected executable controls matching and boundaries.",
        },
        follow_debug_links: {
          description:
            "Follow local DWARF debug links. External debug-file identity is not bound to Evidence.",
        },
      },
    },
    inspectWithObjdump,
  );
  registerContractCommand(
    cli,
    logger,
    objdump,
    {
      command: CLI_COMMANDS.listObjdumpArchitectures,
      description: "Capture the selected objdump command response to -i",
      inputBranches: { field: "operation", values: ["architectures"] },
      evidenceDelivery: true,
    },
    inspectWithObjdump,
  );
  registerContractCommand(
    cli,
    logger,
    contractNamed(REVERSE_ENGINEERING_TOOL_CONTRACTS, "execute_rizin_command"),
    {
      description: "Execute one Rizin command against a local artifact",
      positionals: ["path", "command"],
      fields: {
        path: { description: "Path to the local artifact to analyze." },
        command: { description: "One caller-selected Rizin command." },
      },
    },
    async (input, { signal }) =>
      cliOutcomeFromResult(
        await executeWithCleanup(
          service,
          signal,
          () => service.executeRizinCommand(input, { signal }),
          "execute_rizin_command",
        ),
      ),
  );
  const suiteOperations = {
    inspect_with_rz_bin: {
      operation: "inspect_with_rz_bin",
      run: (input: unknown, options: { readonly signal?: AbortSignal }) =>
        service.inspectWithRzBin(input, options),
    },
    execute_rz_asm: {
      operation: "execute_rz_asm",
      run: (input: unknown, options: { readonly signal?: AbortSignal }) =>
        service.executeRzAsm(input, options),
    },
    execute_rz_hash: {
      operation: "execute_rz_hash",
      run: (input: unknown, options: { readonly signal?: AbortSignal }) =>
        service.executeRzHash(input, options),
    },
    inspect_with_rz_find: {
      operation: "inspect_with_rz_find",
      run: (input: unknown, options: { readonly signal?: AbortSignal }) =>
        service.inspectWithRzFind(input, options),
    },
    compare_with_rz_diff: {
      operation: "compare_with_rz_diff",
      run: (input: unknown, options: { readonly signal?: AbortSignal }) =>
        service.compareWithRzDiff(input, options),
    },
    inspect_with_rz_sign: {
      operation: "inspect_with_rz_sign",
      run: (input: unknown, options: { readonly signal?: AbortSignal }) =>
        service.inspectWithRzSign(input, options),
    },
    convert_with_rz_ax: {
      operation: "convert_with_rz_ax",
      run: (input: unknown, options: { readonly signal?: AbortSignal }) =>
        service.convertWithRzAx(input, options),
    },
    generate_with_rz_gg: {
      operation: "generate_with_rz_gg",
      run: (input: unknown, options: { readonly signal?: AbortSignal }) =>
        service.generateWithRzGg(input, options),
    },
    run_with_rz_run: {
      operation: "run_with_rz_run",
      run: (input: unknown, options: { readonly signal?: AbortSignal }) =>
        service.runWithRzRun(input, options),
    },
    archive_with_rz_ar: {
      operation: "archive_with_rz_ar",
      run: (input: unknown, options: { readonly signal?: AbortSignal }) =>
        service.archiveWithRzAr(input, options),
    },
    inspect_with_rizin: {
      operation: "inspect_with_rizin",
      run: (input: unknown, options: { readonly signal?: AbortSignal }) =>
        service.inspectWithRizin(input, options),
    },
    analyze_function_with_rizin: {
      operation: "analyze_function_with_rizin",
      run: (input: unknown, options: { readonly signal?: AbortSignal }) =>
        service.analyzeFunctionWithRizin(input, options),
    },
  } as const;
  for (const name of Object.keys(suiteOperations) as Array<
    keyof typeof suiteOperations
  >) {
    const entry = suiteOperations[name];
    registerContractCommand(
      cli,
      logger,
      contractNamed(RIZIN_SUITE_TOOL_CONTRACTS, name),
      {
        description: `Run ${name.replaceAll("_", " ")} against a local artifact`,
        evidenceDelivery: true,
      },
      async (input, { signal, delivery }) => {
        if (delivery === undefined)
          throw new Error(`${name} delivers Evidence`);
        const result = await executeWithCleanup(
          service,
          signal,
          () => entry.run(input, { signal }),
          entry.operation,
        );
        return result.ok
          ? publishCliAnalysisEvidence(result, {
              operation: entry.operation,
              signal,
              detail: delivery.detail,
              evidenceOutput: delivery.evidenceOutput,
              rerunRecoversResult: delivery.rerunRecoversResult,
            })
          : cliOutcomeFromResult(result);
      },
    );
  }
  registerCliCommand(
    cli,
    CLI_COMMANDS.debugWithGdb,
    {
      description:
        "Run one GDB console command in an ephemeral MI session with an inferior TTY for safe detach",
      args: z.object({
        command: z
          .string()
          .min(1)
          .describe(
            "One GDB console command. Commands that can invalidate the verified inferior output route are refused.",
          ),
      }),
      options: z.object({
        executable: z
          .string()
          .min(1)
          .optional()
          .describe(
            "Initial local file to hash and load without running it; command Evidence retains this initial selection.",
          ),
        inferiorTty: z
          .string()
          .min(1)
          .describe(
            "Caller-selected durable TTY for output from a live GDB inferior.",
          ),
        ...analysisEvidenceDeliveryOptions,
      }),
      run: ({ args, options }) =>
        withCommandCancellation((signal) =>
          logCliOutcome(logger, CLI_COMMANDS.debugWithGdb, async () => {
            const delivery = {
              providerId: "gdb",
              operation: "gdb_console",
              signal,
              detail: options.detail,
              evidenceOutput: options.evidence_output,
            };
            const inputError = cliEvidenceDeliveryInputError(delivery);
            if (inputError !== undefined) return cliFailureOutcome(inputError);
            if (gdbOneShotCommandMayInvalidateDetachProof(args.command))
              return cliFailureOutcome(
                new AnalysisInputError("gdb_console", undefined, [
                  {
                    path: ["command"],
                    reason: "invalid_value",
                    message:
                      "This command can invalidate the verified inferior output route; use the persistent GDB session workflow.",
                  },
                ]),
              );
            const manager = createGdbManager(environment);
            let sessionId: string | undefined;
            return deliverCliAnalysisEvidence({
              ...delivery,
              run: async () => {
                const started = await manager.start(signal, {
                  inferiorTty: options.inferiorTty,
                  ...(options.executable === undefined
                    ? {}
                    : { executable: options.executable }),
                });
                if (!started.ok) return started;
                sessionId = started.value.session_id;
                const executed = await manager.execute(
                  sessionId,
                  args.command,
                  signal,
                );
                return executed.ok ? ok(executed.value.evidence) : executed;
              },
              service: {
                close: () =>
                  closeDebuggerCommandSession(
                    manager,
                    sessionId,
                    "gdb",
                    "gdb_console",
                    (cleanup) =>
                      logger.error(
                        { command: CLI_COMMANDS.debugWithGdb, cleanup },
                        "GDB cleanup failed after collecting command output",
                      ),
                  ),
              },
            });
          }),
        ),
    },
    {
      operations: [{ name: "gdb_console", flags: {} }],
      source: {
        kind: "host",
        outputContracts: [contractNamed(GDB_TOOL_CONTRACTS, "gdb_console")],
      },
    },
  );
  registerCliCommand(
    cli,
    CLI_COMMANDS.debugWithRizin,
    {
      description:
        "Run one unrestricted Rizin debugger command in an ephemeral session",
      args: z.object({
        path: localPathStringSchema.describe(
          "Path to the local artifact to debug.",
        ),
        command: z
          .string()
          .min(1)
          .describe("One unrestricted Rizin debugger command.")
          .refine((value) => !/[\r\n]/u.test(value)),
      }),
      options: z.object({
        backend: z
          .string()
          .min(1)
          .optional()
          .describe("Optional Rizin IO debugger backend name."),
      }),
      run: ({ args, options }) =>
        withCommandCancellation((signal) =>
          logCliOutcome(logger, CLI_COMMANDS.debugWithRizin, async () => {
            const manager = createRizinDebugSessionManager(environment);
            let sessionId: string | undefined;
            return finishAnalysisCommand(
              async () => {
                const started = await manager.start(
                  {
                    ...args,
                    ...(options.backend === undefined
                      ? {}
                      : { backend: options.backend }),
                  },
                  signal,
                );
                if (!started.ok) return started;
                sessionId = started.value.session_id;
                const executed = await manager.execute(
                  sessionId,
                  args.command,
                  signal,
                );
                return executed.ok ? ok(executed.value.evidence) : executed;
              },
              {
                close: () =>
                  closeDebuggerCommandSession(
                    manager,
                    sessionId,
                    "rizin",
                    "rizin_debug_command",
                    (cleanup) =>
                      logger.error(
                        { command: CLI_COMMANDS.debugWithRizin, cleanup },
                        "Rizin cleanup failed after collecting command output",
                      ),
                  ),
              },
              "rizin",
              "rizin_debug_command",
              signal,
            ).then(cliOutcomeFromResult);
          }),
        ),
    },
    {
      operations: [{ name: "rizin_debug_command", flags: {} }],
      source: {
        kind: "host",
        outputContracts: [
          contractNamed(RIZIN_DEBUG_TOOL_CONTRACTS, "rizin_debug_command"),
        ],
      },
    },
  );
};
