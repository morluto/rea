import { z } from "zod";
import { localPathStringSchema } from "../domain/localPath.js";
import type { Logger } from "pino";
import { OBJDUMP_PROVIDER_IDENTITY } from "../objdump/ObjdumpProviderIdentity.js";
import { RIZIN_PROVIDER_IDENTITY } from "../rizin/RizinProviderIdentity.js";
import { RADARE2_PROVIDER_IDENTITY } from "../radare2/Radare2Command.js";
import { RADIFF2_PROVIDER_IDENTITY } from "../radare2/Radiff2Command.js";
import { RABIN2_PROVIDER_IDENTITY } from "../radare2/Rabin2Command.js";
import { RASM2_PROVIDER_IDENTITY } from "../radare2/Rasm2Command.js";
import { RAFIND2_PROVIDER_IDENTITY } from "../radare2/Rafind2Command.js";
import { RAHASH2_PROVIDER_IDENTITY } from "../radare2/Rahash2Command.js";
import { RASIGN2_PROVIDER_IDENTITY } from "../radare2/Rasign2Command.js";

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
import { contractNamed } from "./contractCliDescription.js";
import {
  registerContractCommand,
  type ContractCommandContext,
} from "./contractCommand.js";
import type { ReverseEngineeringService } from "../application/reverse/ReverseEngineeringService.js";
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

const operationProviderIds = {
  inspect_with_objdump: OBJDUMP_PROVIDER_IDENTITY.id,
  execute_rizin_command: RIZIN_PROVIDER_IDENTITY.id,
  execute_radare2_command: RADARE2_PROVIDER_IDENTITY.id,
  compare_with_radiff2: RADIFF2_PROVIDER_IDENTITY.id,
  inspect_with_rabin2: RABIN2_PROVIDER_IDENTITY.id,
  execute_rasm2: RASM2_PROVIDER_IDENTITY.id,
  inspect_with_rafind2: RAFIND2_PROVIDER_IDENTITY.id,
  execute_rahash2: RAHASH2_PROVIDER_IDENTITY.id,
  inspect_with_rasign2: RASIGN2_PROVIDER_IDENTITY.id,
  inspect_with_radare2: RADARE2_PROVIDER_IDENTITY.id,
  analyze_function_with_radare2: RADARE2_PROVIDER_IDENTITY.id,
} as const;

const executeWithCleanup = async (
  service: ReverseEngineeringService,
  signal: AbortSignal,
  execute: () => Promise<Result<Evidence, AnalysisError>>,
  operation:
    | "inspect_with_objdump"
    | "execute_rizin_command"
    | "execute_radare2_command"
    | "compare_with_radiff2"
    | "inspect_with_rabin2"
    | "execute_rasm2"
    | "inspect_with_rafind2"
    | "execute_rahash2"
    | "inspect_with_rasign2"
    | "inspect_with_radare2"
    | "analyze_function_with_radare2",
) =>
  finishAnalysisCommand(
    execute,
    service,
    operationProviderIds[operation],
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
  registerContractCommand(
    cli,
    logger,
    contractNamed(
      REVERSE_ENGINEERING_TOOL_CONTRACTS,
      "execute_radare2_command",
    ),
    {
      description: "Execute one Radare2 command against a local artifact",
      positionals: ["path", "command"],
      fields: {
        path: { description: "Path to the local artifact to analyze." },
        command: { description: "One caller-selected Radare2 command." },
      },
    },
    async (input, { signal }) =>
      cliOutcomeFromResult(
        await executeWithCleanup(
          service,
          signal,
          () => service.executeRadare2Command(input, { signal }),
          "execute_radare2_command",
        ),
      ),
  );
  registerContractCommand(
    cli,
    logger,
    contractNamed(REVERSE_ENGINEERING_TOOL_CONTRACTS, "compare_with_radiff2"),
    {
      description: "Compare two local artifacts with radiff2",
      positionals: ["path_a", "path_b"],
      fields: {
        path_a: {
          description:
            "First local artifact to compare; Evidence digests cover this path.",
        },
        path_b: {
          description:
            "Second local artifact to compare; must be a readable regular file. The result reports path_b_sha256, path_b_sha256_after and path_b_changed for it, while Evidence digests name path_a as the subject.",
        },
        operation: {
          description:
            "Comparison granularity: functions returns the -Cj -A function-level JSON diff, bytes returns the -A byte-level diff text.",
        },
      },
    },
    async (input, { signal }) =>
      cliOutcomeFromResult(
        await executeWithCleanup(
          service,
          signal,
          () => service.compareWithRadiff2(input, { signal }),
          "compare_with_radiff2",
        ),
      ),
  );
  registerContractCommand(
    cli,
    logger,
    contractNamed(REVERSE_ENGINEERING_TOOL_CONTRACTS, "inspect_with_rabin2"),
    {
      description:
        "Inspect one local artifact with rabin2 metadata extraction; all operations are read-only",
      positionals: ["path", "operation"],
      fields: {
        path: { description: "Path to the local artifact to inspect." },
        operation: {
          description: "Read-only rabin2 metadata operation to run.",
        },
      },
    },
    async (input, { signal }) =>
      cliOutcomeFromResult(
        await executeWithCleanup(
          service,
          signal,
          () => service.inspectWithRabin2(input, { signal }),
          "inspect_with_rabin2",
        ),
      ),
  );
  registerContractCommand(
    cli,
    logger,
    contractNamed(REVERSE_ENGINEERING_TOOL_CONTRACTS, "execute_rasm2"),
    {
      description:
        "Convert bytes to instructions or instructions to bytes with rasm2",
      positionals: ["operation", "input"],
      fields: {
        operation: {
          description:
            "Conversion direction: disassemble reads hex bytes, assemble reads assembly text.",
        },
        input: {
          description:
            "One line of hex bytes (disassemble) or assembly text (assemble).",
        },
        arch: { description: "rasm2 architecture plugin, passed as -a." },
        bits: { description: "rasm2 register size, passed as -b." },
        cpu: { description: "rasm2 CPU, passed as -c." },
        endian: { description: "Byte order; big passes -e." },
        syntax: { description: "Assembly syntax, passed as -S." },
        address: { description: "Initial seek address, passed as -s." },
      },
    },
    async (input, { signal }) =>
      cliOutcomeFromResult(
        await executeWithCleanup(
          service,
          signal,
          () => service.executeRasm2(input, { signal }),
          "execute_rasm2",
        ),
      ),
  );
  registerContractCommand(
    cli,
    logger,
    contractNamed(REVERSE_ENGINEERING_TOOL_CONTRACTS, "inspect_with_rafind2"),
    {
      description: "Search one local file with rafind2",
      positionals: ["path", "operation"],
      fields: {
        path: { description: "Path to the local file to search." },
        operation: {
          description:
            "Search mode: string, wide_string, regex, hex, or magic.",
        },
        pattern: {
          description:
            "Search keyword: text, /pattern/flags for regex, or hex bytes with optional '.' nibble masks. Omitted only for magic.",
        },
        from: { description: "Start address, passed as -f." },
        to: { description: "Stop address, passed as -t." },
        alignment: { description: "Hit alignment, passed as -a." },
      },
    },
    async (input, { signal }) =>
      cliOutcomeFromResult(
        await executeWithCleanup(
          service,
          signal,
          () => service.inspectWithRafind2(input, { signal }),
          "inspect_with_rafind2",
        ),
      ),
  );
  registerContractCommand(
    cli,
    logger,
    contractNamed(REVERSE_ENGINEERING_TOOL_CONTRACTS, "execute_rahash2"),
    {
      description: "Hash a local file or one string with rahash2",
      positionals: ["operation"],
      fields: {
        operation: {
          description:
            "Hashing mode: hash (whole file), block_hash (per block), or string_hash.",
        },
        path: {
          description: "Local file to hash; required for hash and block_hash.",
        },
        algorithms: {
          description:
            "Algorithm name, passed as -a; repeat the flag for several (e.g. --algorithms md5 --algorithms sha1). Omitted means sha256.",
        },
        block_size: {
          description: "Block size in bytes for block_hash, passed as -b.",
        },
        input: {
          description: "String to hash for string_hash, passed as -s.",
        },
      },
    },
    async (input, { signal }) =>
      cliOutcomeFromResult(
        await executeWithCleanup(
          service,
          signal,
          () => service.executeRahash2(input, { signal }),
          "execute_rahash2",
        ),
      ),
  );
  registerContractCommand(
    cli,
    logger,
    contractNamed(REVERSE_ENGINEERING_TOOL_CONTRACTS, "inspect_with_rasign2"),
    {
      description:
        "List signature candidates or inspect a FLIRT signature file with rasign2",
      positionals: ["path", "operation"],
      fields: {
        path: {
          description:
            "Local artifact whose signatures are listed, or the FLIRT .sig file to inspect.",
        },
        operation: {
          description:
            "Signature mode: list_signatures (analyze the artifact) or inspect_flirt (parse a .sig file).",
        },
      },
    },
    async (input, { signal }) =>
      cliOutcomeFromResult(
        await executeWithCleanup(
          service,
          signal,
          () => service.inspectWithRasign2(input, { signal }),
          "inspect_with_rasign2",
        ),
      ),
  );
  registerContractCommand(
    cli,
    logger,
    contractNamed(REVERSE_ENGINEERING_TOOL_CONTRACTS, "inspect_with_radare2"),
    {
      description: "Inspect one local artifact with radare2 inventory commands",
      positionals: ["path", "operation"],
      fields: {
        path: { description: "Path to the local artifact to inspect." },
        operation: {
          description: "Read-only radare2 inventory operation to run.",
        },
      },
    },
    async (input, { signal }) =>
      cliOutcomeFromResult(
        await executeWithCleanup(
          service,
          signal,
          () => service.inspectWithRadare2(input, { signal }),
          "inspect_with_radare2",
        ),
      ),
  );
  registerContractCommand(
    cli,
    logger,
    contractNamed(
      REVERSE_ENGINEERING_TOOL_CONTRACTS,
      "analyze_function_with_radare2",
    ),
    {
      description:
        "Gather one function dossier (disassembly, call graph, xrefs, pseudo-C) from an ephemeral radare2 session",
      positionals: ["path", "function"],
      fields: {
        path: { description: "Path to the local artifact to analyze." },
        function: {
          description:
            "Function name or hexadecimal address, passed to radare2 after '@'.",
        },
      },
    },
    async (input, { signal }) =>
      cliOutcomeFromResult(
        await executeWithCleanup(
          service,
          signal,
          () => service.analyzeFunctionWithRadare2(input, { signal }),
          "analyze_function_with_radare2",
        ),
      ),
  );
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
        inferiorTty: z
          .string()
          .min(1)
          .describe(
            "Caller-selected Linux TTY for inferior stdin, stdout and stderr.",
          ),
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
                    inferior_tty: options.inferiorTty,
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
