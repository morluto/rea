import type { AnalysisViewRetention } from "../application/analysisView/AnalysisViewRetention.js";
import type { FridaInstrumentationService } from "../application/frida/FridaInstrumentationService.js";
import {
  fridaDeviceSelection,
  fridaRemoteConnection,
  instrumentWithFrida,
  loadFridaScript,
  startFridaSession,
} from "../application/frida/fridaContractRequests.js";
import type { CutterBridgeService } from "../cutter/CutterBridgeService.js";
import type { AnalysisError } from "../domain/analysisErrorBase.js";
import { analysisErrorWithCleanupDependencies } from "../domain/analysisErrorCleanup.js";
import { AnalysisOutputError } from "../domain/analysisErrorCore.js";
import { errorMessage } from "../kernel/errorMessage.js";
import {
  GDB_SESSION_TOOLS,
  RADARE2_DEBUG_SESSION_TOOLS,
  RADARE2_SESSION_TOOLS,
  RIZIN_DEBUG_SESSION_TOOLS,
  unknownDebuggerSessionError,
} from "../domain/debuggerSessionErrors.js";
import type { Evidence } from "../domain/evidence.js";
import { ownedJsonValueSchema, type JsonValue } from "../domain/jsonValue.js";
import { err, ok, type Result } from "../domain/result.js";
import type { GdbSessionManager } from "../gdb/GdbSessionManager.js";
import type { Radare2SessionManager } from "../radare2/Radare2SessionManager.js";
import type { RizinDebugSessionManager } from "../rizin/RizinDebugSessionManager.js";
import type {
  ContractToolBinding,
  ContractToolBindings,
} from "./contractToolBindings.js";
import type { ExternalMutationAdmission } from "./externalMutationAdmission.js";
import { jsonValueResult } from "./jsonValueResult.js";

export interface RizinDebugToolOptions {
  readonly manager: Pick<
    RizinDebugSessionManager,
    "start" | "execute" | "status" | "close" | "retryCleanupFailures"
  >;
  readonly session: ExternalMutationAdmission | undefined;
}

export interface Radare2SessionToolOptions {
  readonly manager: Pick<
    Radare2SessionManager,
    "start" | "execute" | "status" | "close" | "retryCleanupFailures"
  >;
  readonly session: ExternalMutationAdmission | undefined;
  readonly retention: AnalysisViewRetention;
}

export interface GdbToolOptions {
  readonly manager: Pick<
    GdbSessionManager,
    "start" | "execute" | "status" | "close" | "retryCleanupFailures"
  >;
  readonly session: ExternalMutationAdmission | undefined;
}

export interface CutterToolOptions {
  readonly service: Pick<
    CutterBridgeService,
    "listSessions" | "execute" | "retryCleanup"
  >;
  readonly session: ExternalMutationAdmission | undefined;
}

export const bindCutterTools = ({
  service,
  session,
}: CutterToolOptions): ContractToolBindings => ({
  list_cutter_sessions: {
    admission: "sdk",
    value: async (_input, { signal }) => {
      const listed = await service.listSessions({ signal });
      return listed.ok
        ? ok({ ...listed.value, sessions: [...listed.value.sessions] })
        : listed;
    },
  },
  cutter_command: {
    admission: "sdk",
    session,
    mutation: {
      kind: "evidence",
      retryCleanup: () => service.retryCleanup(),
      run: (input, signal) => service.execute(input, { signal }),
    },
  },
});

export const bindRizinDebugTools = ({
  manager,
  session,
}: RizinDebugToolOptions): ContractToolBindings => {
  const retryCleanup = () => manager.retryCleanupFailures();
  return {
    start_rizin_debug_session: {
      admission: "sdk",
      session,
      mutation: {
        kind: "value",
        retryCleanup,
        run: async (input, signal) => {
          const started = await manager.start(
            {
              path: input.path,
              inferior_tty: input.inferior_tty,
              ...(input.backend === undefined
                ? {}
                : { backend: input.backend }),
            },
            signal,
          );
          return started.ok
            ? ok({
                value: started.value,
                retained: { session_id: started.value.session_id },
              })
            : started;
        },
      },
    },
    rizin_debug_command: {
      admission: "sdk",
      session,
      mutation: {
        kind: "evidence",
        retryCleanup,
        run: async (input, signal) => {
          const executed = await manager.execute(
            input.session_id,
            input.command,
            signal,
          );
          return executed.ok ? ok(executed.value.evidence) : executed;
        },
      },
    },
    rizin_debug_session_status: {
      admission: "sdk",
      value: async (input) => {
        const status = manager.status(input.session_id);
        return status === undefined
          ? err(
              unknownDebuggerSessionError(
                RIZIN_DEBUG_SESSION_TOOLS,
                "rizin_debug_session_status",
              ),
            )
          : ok({ ...status, recent_output: [...status.recent_output] });
      },
    },
    close_rizin_debug_session: {
      admission: "sdk",
      session,
      mutation: {
        kind: "owned-cleanup",
        resource: (input) => input.session_id,
        run: (input) => manager.close(input.session_id),
      },
    },
  };
};

type Radare2StartName = "start_radare2_session" | "start_radare2_debug_session";
type Radare2CommandName = "radare2_command" | "radare2_debug_command";
type Radare2StatusName =
  | "radare2_session_status"
  | "radare2_debug_session_status";

interface Radare2StartInput {
  readonly path: string;
  readonly command_timeout_ms?: number;
  readonly initial_commands?: readonly string[];
}

interface Radare2CommandInput {
  readonly session_id: string;
  readonly command: string;
  readonly command_timeout_ms?: number;
}

interface Radare2StatusInput {
  readonly session_id: string;
}

const radare2StartBinding = <Name extends Radare2StartName>(
  manager: Radare2SessionToolOptions["manager"],
  session: ExternalMutationAdmission | undefined,
  retention: AnalysisViewRetention,
  operationName: Name,
): ContractToolBinding<Name> =>
  ({
    admission: "sdk" as const,
    session,
    mutation: {
      kind: "value" as const,
      retryCleanup: () => manager.retryCleanupFailures(),
      onCancelledRetained: async (retained) => {
        const id = retained.session_id;
        if (id === undefined) return undefined;
        const closed = await manager
          .close(id)
          .catch((cause) =>
            err(
              new AnalysisOutputError(
                operationName,
                `Closing the session retained by the cancelled start failed: ${errorMessage(cause)}`,
              ),
            ),
          );
        return closed.ok || !closed.error.cleanupIncomplete
          ? undefined
          : closed.error;
      },
      run: async (input: Radare2StartInput, signal: AbortSignal) => {
        const started = await manager.start({ path: input.path }, signal);
        if (!started.ok) return started;
        const observed: Array<{
          readonly argument: string;
          readonly observation: Evidence;
        }> = [];
        const closeFailedStart = async (
          failure: AnalysisError,
        ): Promise<Result<never, AnalysisError>> => {
          const closed = await manager
            .close(started.value.session_id)
            .catch((cause: unknown) =>
              err(new AnalysisOutputError(operationName, errorMessage(cause))),
            );
          for (const kept of observed)
            failure.retainArgumentObservation(kept.argument, kept.observation);
          return closed.ok || !closed.error.cleanupIncomplete
            ? err(failure)
            : err(
                analysisErrorWithCleanupDependencies(
                  failure,
                  closed.error,
                  operationName,
                ),
              );
        };
        for (const [index, initialCommand] of (
          input.initial_commands ?? []
        ).entries()) {
          const executed = await manager.execute(
            started.value.session_id,
            initialCommand,
            signal,
            {
              operation: operationName,
              ...(input.command_timeout_ms === undefined
                ? {}
                : { commandTimeoutMs: input.command_timeout_ms }),
            },
          );
          const initialFailed =
            executed.ok &&
            (executed.value.result.command_error ||
              executed.value.result.command_logs.some(
                (log) => log.type.toUpperCase() === "ERROR",
              ));
          if (
            executed.ok &&
            !initialFailed &&
            executed.value.result.completion_status === "complete"
          ) {
            observed.push({
              argument: `initial_commands[${index}]`,
              observation: executed.value.evidence,
            });
            continue;
          }
          const failure = executed.ok
            ? new AnalysisOutputError(
                operationName,
                executed.value.result.completion_status === "unknown"
                  ? `An initial Radare2 command could not complete (output or frame limit reached): ${initialCommand}`
                  : `An initial Radare2 command reported an error: ${executed.value.result.command_logs.map((log) => log.message).join("; ") || executed.value.result.command}`,
                { partialObservation: executed.value.evidence },
              )
            : executed.error;
          return closeFailedStart(failure);
        }
        const recorded: Array<{
          readonly argument: string;
          readonly observation: Evidence;
        }> = [];
        for (const kept of observed) {
          const stored = retention.recordEvidence?.(kept.observation);
          if (!stored?.ok) {
            if (stored?.ok === false) return closeFailedStart(stored.error);
            recorded.push({
              argument: kept.argument,
              observation: kept.observation,
            });
            continue;
          }
          recorded.push({
            argument: kept.argument,
            observation: kept.observation,
          });
        }
        return ok({
          value: {
            session_id: started.value.session_id,
            ...(recorded.length === 0 ? {} : { initial_commands: recorded }),
          } satisfies JsonValue,
          retained: { session_id: started.value.session_id },
        });
      },
    },
  }) as ContractToolBinding<Name>;

const radare2CommandBinding = <Name extends Radare2CommandName>(
  manager: Radare2SessionToolOptions["manager"],
  session: ExternalMutationAdmission | undefined,
  operationName: Name,
): ContractToolBinding<Name> =>
  ({
    admission: "sdk" as const,
    session,
    mutation: {
      kind: "evidence" as const,
      retryCleanup: () => manager.retryCleanupFailures(),
      run: async (input: Radare2CommandInput, signal: AbortSignal) => {
        const executed = await manager.execute(
          input.session_id,
          input.command,
          signal,
          {
            operation: operationName,
            ...(input.command_timeout_ms === undefined
              ? {}
              : { commandTimeoutMs: input.command_timeout_ms }),
          },
        );
        return executed.ok ? ok(executed.value.evidence) : executed;
      },
    },
  }) as ContractToolBinding<Name>;

const radare2StatusBinding = <Name extends Radare2StatusName>(
  manager: Radare2SessionToolOptions["manager"],
  tools: typeof RADARE2_SESSION_TOOLS | typeof RADARE2_DEBUG_SESSION_TOOLS,
  operationName: Name,
): ContractToolBinding<Name> =>
  ({
    admission: "sdk" as const,
    value: async (input: Radare2StatusInput) => {
      const status = manager.status(input.session_id);
      return status === undefined
        ? err(unknownDebuggerSessionError(tools, operationName))
        : ok({ ...status, recent_output: [...status.recent_output] });
    },
  }) as ContractToolBinding<Name>;

const radare2CloseBinding = <
  Name extends "close_radare2_session" | "close_radare2_debug_session",
>(
  manager: Radare2SessionToolOptions["manager"],
  session: ExternalMutationAdmission | undefined,
  operationName: Name,
): ContractToolBinding<Name> =>
  ({
    admission: "sdk" as const,
    session,
    mutation: {
      kind: "owned-cleanup" as const,
      resource: (input: Radare2StatusInput) => input.session_id,
      run: (input: Radare2StatusInput) => manager.close(input.session_id),
    },
  }) as ContractToolBinding<Name>;

export const bindRadare2Tools = ({
  manager,
  session,
  retention,
}: Radare2SessionToolOptions): ContractToolBindings => ({
  start_radare2_session: radare2StartBinding(
    manager,
    session,
    retention,
    "start_radare2_session",
  ),
  radare2_command: radare2CommandBinding(manager, session, "radare2_command"),
  radare2_session_status: radare2StatusBinding(
    manager,
    RADARE2_SESSION_TOOLS,
    "radare2_session_status",
  ),
  close_radare2_session: radare2CloseBinding(
    manager,
    session,
    "close_radare2_session",
  ),
});

export const bindRadare2DebugTools = ({
  manager,
  session,
  retention,
}: Radare2SessionToolOptions): ContractToolBindings => ({
  start_radare2_debug_session: radare2StartBinding(
    manager,
    session,
    retention,
    "start_radare2_debug_session",
  ),
  radare2_debug_command: radare2CommandBinding(
    manager,
    session,
    "radare2_debug_command",
  ),
  radare2_debug_session_status: radare2StatusBinding(
    manager,
    RADARE2_DEBUG_SESSION_TOOLS,
    "radare2_debug_session_status",
  ),
  close_radare2_debug_session: radare2CloseBinding(
    manager,
    session,
    "close_radare2_debug_session",
  ),
});

export const bindGdbTools = ({
  manager,
  session,
}: GdbToolOptions): ContractToolBindings => ({
  start_gdb_session: {
    admission: "sdk",
    value: (input, { signal }) =>
      manager.start(signal, {
        ...(input.inferior_tty === undefined
          ? {}
          : { inferiorTty: input.inferior_tty }),
        ...(input.executable === undefined
          ? {}
          : { executable: input.executable }),
      }),
  },
  gdb_console: {
    admission: "sdk",
    session,
    mutation: {
      kind: "evidence",
      detail: "delivery",
      retryCleanup: () => manager.retryCleanupFailures(),
      run: async (input, signal) => {
        const executed = await manager.execute(
          input.session_id,
          input.command,
          signal,
        );
        return executed.ok ? ok(executed.value.evidence) : executed;
      },
    },
  },
  gdb_session_status: {
    admission: "sdk",
    value: async (input) => {
      const status = manager.status(input.session_id);
      return status === undefined
        ? err(
            unknownDebuggerSessionError(
              GDB_SESSION_TOOLS,
              "gdb_session_status",
            ),
          )
        : ok({ ...status, recent_mi_records: [...status.recent_mi_records] });
    },
  },
  close_gdb_session: {
    admission: "sdk",
    session,
    mutation: {
      kind: "owned-cleanup",
      resource: (input) => input.session_id,
      run: (input) => manager.close(input.session_id),
    },
  },
});

export const bindFridaTools = (
  service: FridaInstrumentationService,
  retention: AnalysisViewRetention,
): ContractToolBindings => ({
  list_frida_devices: {
    admission: "sdk",
    value: async (input) =>
      jsonValueResult(
        await service.listDevices(fridaRemoteConnection(input.remote)),
      ),
  },
  list_frida_processes: {
    admission: "sdk",
    value: async (input) =>
      jsonValueResult(
        await service.listProcesses(fridaDeviceSelection(input), {
          limit: input.limit,
          offset: input.offset,
        }),
      ),
  },
  start_frida_session: {
    admission: "sdk",
    value: async (input, { signal }) =>
      jsonValueResult(await startFridaSession(service, input, signal)),
  },
  load_frida_script: {
    admission: "sdk",
    run: (input, { signal }) => loadFridaScript(service, input, signal),
  },
  resume_frida_session: {
    admission: "sdk",
    value: async (input, { signal }) => {
      const resumed = await service.resumeSession(input.session_id, signal);
      return resumed.ok ? ok({ state: "running" }) : resumed;
    },
  },
  unload_frida_script: {
    admission: "sdk",
    value: async (input, { signal }) => {
      const unloaded = await service.unloadScript(
        input.session_id,
        input.script_id,
        signal,
      );
      return unloaded.ok ? ok({ unloaded: true }) : unloaded;
    },
  },
  frida_session_status: {
    admission: "sdk",
    run: async (input) => service.inspectStatus(input, retention),
  },
  close_frida_session: {
    admission: "sdk",
    value: async (input) => {
      const closed = await service.closeSession(input.session_id);
      return closed.ok ? ok({ target_state: "unknown" }) : closed;
    },
  },
  instrument_with_frida: {
    admission: "sdk",
    run: async (input, { signal }) => {
      const instrumented = await instrumentWithFrida(service, input, signal);
      return instrumented.ok ? ok(instrumented.value.evidence) : instrumented;
    },
  },
});
