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
import {
  GDB_SESSION_TOOLS,
  RIZIN_DEBUG_SESSION_TOOLS,
  RIZIN_SESSION_TOOLS,
  unknownDebuggerSessionError,
} from "../domain/debuggerSessionErrors.js";
import { err, ok } from "../domain/result.js";
import { AnalysisOutputError } from "../domain/analysisErrorCore.js";
import type { AnalysisError } from "../domain/analysisErrorBase.js";
import { analysisErrorWithCleanupFailure } from "../domain/analysisErrorCleanup.js";
import type { Evidence } from "../domain/evidence.js";
import type { GdbSessionManager } from "../gdb/GdbSessionManager.js";
import type { RizinDebugSessionManager } from "../rizin/RizinDebugSessionManager.js";
import type { RizinAnalysisSessionManager } from "../rizin/RizinAnalysisSessionManager.js";
import type { ContractToolBindings } from "./contractToolBindings.js";
import type { ExternalMutationAdmission } from "./externalMutationAdmission.js";
import { jsonValueResult } from "./jsonValueResult.js";

export interface RizinDebugToolOptions {
  readonly manager: Pick<
    RizinDebugSessionManager,
    "start" | "execute" | "status" | "close" | "retryCleanupFailures"
  >;
  readonly session: ExternalMutationAdmission | undefined;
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

export interface RizinAnalysisToolOptions {
  readonly manager: Pick<
    RizinAnalysisSessionManager,
    "start" | "execute" | "status" | "close" | "retryCleanupFailures"
  >;
  readonly session: ExternalMutationAdmission | undefined;
}

export const bindRizinAnalysisTools = ({
  manager,
  session,
}: RizinAnalysisToolOptions): ContractToolBindings => {
  const retryCleanup = () => manager.retryCleanupFailures();
  return {
    start_rizin_session: {
      admission: "sdk",
      session,
      mutation: {
        kind: "value",
        retryCleanup,
        run: async (input, signal) => {
          const started = await manager.start({ path: input.path }, signal);
          if (!started.ok) return started;
          const observed: Array<{
            readonly argument: string;
            readonly observation: Evidence;
          }> = [];
          const closeFailedStart = async (failure: AnalysisError) => {
            const closed = await manager.close(started.value.session_id);
            const retried = await manager.retryCleanupFailures();
            const confirmed = closed.ok || retried.ok;
            if (confirmed) return err(failure);
            const cleanupError = !retried.ok
              ? retried.error
              : !closed.ok
                ? closed.error
                : new AnalysisOutputError(
                    "start_rizin_session",
                    "Initial Rizin session cleanup could not be confirmed.",
                  );
            return err(
              analysisErrorWithCleanupFailure(
                failure,
                cleanupError,
                "start_rizin_session",
              ),
            );
          };
          for (const [index, command] of (
            input.initial_commands ?? []
          ).entries()) {
            const executed = await (async () => {
              try {
                return await manager.execute(
                  started.value.session_id,
                  command,
                  signal,
                  {
                    operation: "start_rizin_session",
                    ...(input.command_timeout_ms === undefined
                      ? {}
                      : { commandTimeoutMs: input.command_timeout_ms }),
                  },
                );
              } catch (cause) {
                return err(
                  new AnalysisOutputError(
                    "start_rizin_session",
                    `Initial Rizin command threw: ${cause instanceof Error ? cause.message : "unknown error"}`,
                  ),
                );
              }
            })();
            if (!executed.ok)
              return closeFailedStart(
                new AnalysisOutputError(
                  "start_rizin_session",
                  `Initial Rizin command failed: ${executed.error.message}`,
                  {
                    capturedOutput: executed.error.capturedOutput,
                    diagnostics: {
                      initial_commands_completed: observed,
                      failed_command: command,
                      failure: {
                        tag: executed.error._tag,
                        message: executed.error.message,
                      },
                    },
                  },
                ),
              );
            if (
              executed.value.result.command_error ||
              executed.value.result.completion_status !== "complete"
            )
              return closeFailedStart(
                new AnalysisOutputError(
                  "start_rizin_session",
                  `Initial Rizin command did not complete: ${command}`,
                  {
                    capturedOutput: {
                      stdout: executed.value.result.output,
                      stderr: executed.value.result.command_logs
                        .map((entry) => entry.message)
                        .join("\n"),
                      truncated:
                        executed.value.result.output_truncated ||
                        executed.value.result.command_stderr_truncated === true,
                      ...(executed.value.result.output_invalid_utf8 ===
                      undefined
                        ? {}
                        : {
                            stdout_invalid_utf8:
                              executed.value.result.output_invalid_utf8,
                          }),
                    },
                    diagnostics: {
                      initial_commands_completed: observed,
                      failed_command: command,
                      result: {
                        command_error: executed.value.result.command_error,
                        completion_status:
                          executed.value.result.completion_status,
                        command_code: executed.value.result.command_code,
                        command_logs: executed.value.result.command_logs.map(
                          (entry) => ({
                            type: entry.type,
                            ...(entry.origin === undefined
                              ? {}
                              : { origin: entry.origin }),
                            message: entry.message,
                          }),
                        ),
                        output_truncated:
                          executed.value.result.output_truncated,
                        ...(executed.value.result.command_stderr_truncated ===
                        undefined
                          ? {}
                          : { command_stderr_truncated: true }),
                      },
                    },
                  },
                ),
              );
            observed.push({
              argument: `initial_commands[${index}]`,
              observation: executed.value.evidence,
            });
          }
          return ok({
            value: {
              session_id: started.value.session_id,
              ...(observed.length === 0 ? {} : { initial_commands: observed }),
            },
            retained: { session_id: started.value.session_id },
          });
        },
      },
    },
    rizin_command: {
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
            {
              operation: "rizin_command",
              ...(input.command_timeout_ms === undefined
                ? {}
                : { commandTimeoutMs: input.command_timeout_ms }),
            },
          );
          return executed.ok ? ok(executed.value.evidence) : executed;
        },
      },
    },
    rizin_session_status: {
      admission: "sdk",
      value: async (input) => {
        const status = manager.status(input.session_id);
        return status === undefined
          ? err(
              unknownDebuggerSessionError(
                RIZIN_SESSION_TOOLS,
                "rizin_session_status",
              ),
            )
          : ok({ ...status, recent_output: [...status.recent_output] });
      },
    },
    close_rizin_session: {
      admission: "sdk",
      session,
      mutation: {
        kind: "owned-cleanup",
        resource: (input) => input.session_id,
        run: async (input) => {
          const closed = await manager.close(input.session_id);
          return closed.ok ? ok({ closed: true as const }) : closed;
        },
      },
    },
  };
};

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
