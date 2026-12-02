import { unknownTarget } from "../../domain/targetIdentity.js";
import { constants } from "node:fs";
import { access, stat } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";

import { createEvidence, type Evidence } from "../../domain/evidence.js";
import {
  resolvedAnalysisError,
  type AnalysisError,
} from "../../domain/analysisErrorBase.js";
import { analysisErrorWithCleanupDependencies } from "../../domain/analysisErrorCleanup.js";
import { analysisErrorWithCancellation } from "../../domain/analysisErrorCancellation.js";
import {
  AnalysisAccessDeniedError,
  AnalysisCancelledError,
  AnalysisInputError,
  cancelledBy,
  carriedReason,
  isAborted,
} from "../../domain/analysisErrorCore.js";
import { err, ok, type Result } from "../../domain/result.js";
import {
  fridaDetachmentOutput,
  fridaSessionStatusInputSchema,
} from "../../domain/fridaSessionStatus.js";
import { parseAnalysisInput } from "../AnalysisInput.js";
import { summarizeRetainedAnalysis } from "../analysisView/AnalysisViewService.js";
import {
  requireAnalysisViewRetention,
  type AnalysisViewRetention,
} from "../analysisView/AnalysisViewRetention.js";
import { fridaCaptureLimitations } from "../../domain/fridaCaptureLimits.js";
import { unknownFridaSession } from "../../domain/fridaInputErrors.js";
import { FridaScriptLoadCancelledError } from "../../ports/frida/FridaInstrumentationPort.js";
import type {
  FridaDeviceList,
  FridaProcessList,
} from "../../domain/fridaDiscovery.js";
import type {
  FridaDeviceSelector,
  FridaInstrumentationPort,
  FridaRemoteConnection,
  FridaScriptObservation,
  FridaScriptSource,
  FridaSessionObservation,
  FridaSessionStatus,
  StartFridaSessionInput,
} from "../../ports/frida/FridaInstrumentationPort.js";

type FridaSessionCloseResult = Awaited<
  ReturnType<FridaInstrumentationPort["closeSession"]>
>;
type FridaSessionCancellation = {
  readonly operation: string;
  readonly input: StartFridaSessionInput;
  readonly cause: unknown;
  readonly diagnostics?: AnalysisError["diagnostics"];
  readonly observation: FridaSessionStatus;
  readonly closed: FridaSessionCloseResult;
  readonly statusAfterCleanup: FridaSessionStatus | undefined;
  readonly script: FridaScriptObservation | undefined;
};

const unreadableScriptFile = async (
  source: FridaScriptSource,
): Promise<AnalysisError | undefined> => {
  if (source.sourceKind !== "file") return undefined;
  let reason: string;
  let cause: unknown;
  try {
    if (!(await stat(source.path)).isFile())
      reason = "it is not a regular file";
    else {
      await access(source.path, constants.R_OK);
      return undefined;
    }
  } catch (failure: unknown) {
    cause = failure;
    const code =
      failure instanceof Error && "code" in failure ? failure.code : undefined;
    if (code === "EACCES" || code === "EPERM")
      return new AnalysisAccessDeniedError(
        "instrument_with_frida",
        source.path,
        code,
        { cause },
      );
    reason =
      code === "ENOENT" ? "no file exists there" : String(code ?? failure);
  }
  return new AnalysisInputError(
    "instrument_with_frida",
    cause === undefined ? undefined : { cause },
    [
      {
        path: ["path"],
        reason: "invalid_value",
        message: `Cannot read Frida script file ${source.path}: ${reason}.`,
      },
    ],
  );
};

/**
 * Reject an unreadable script file before any attach or spawn effect;
 * cancellation before or during the check still wins.
 */
const rejectBeforeStart = async (
  source: FridaScriptSource,
  signal: AbortSignal | undefined,
): Promise<AnalysisError | undefined> => {
  if (isAborted(signal)) return cancelledBy("instrument_with_frida", signal);
  const unreadable = await unreadableScriptFile(source);
  return isAborted(signal)
    ? cancelledBy("instrument_with_frida", signal)
    : unreadable;
};

/** Shared CLI/MCP workflows for Frida's device and instrumentation operations. */
export class FridaInstrumentationService {
  readonly #provider: FridaInstrumentationPort;

  constructor(provider: FridaInstrumentationPort) {
    this.#provider = provider;
  }

  async listDevices(
    remote?: FridaRemoteConnection,
  ): Promise<Result<FridaDeviceList, AnalysisError>> {
    const result = await this.#provider.listDevices(remote);
    return result.ok
      ? ok({
          devices: result.value.devices.map(({ deviceId, name, type }) => ({
            device_id: deviceId,
            name,
            type,
          })),
          cleanup_error: result.value.cleanupError,
        })
      : result;
  }

  async listProcesses(
    selector: FridaDeviceSelector,
    paging?: {
      readonly limit?: number | undefined;
      readonly offset?: number | undefined;
    },
  ): Promise<Result<FridaProcessList, AnalysisError>> {
    const result = await this.#provider.listProcesses(selector);
    if (!result.ok) return result;
    const all = result.value.processes;
    const limit = paging?.limit;
    const hasPaging = limit !== undefined || paging?.offset !== undefined;
    const offset = paging?.offset ?? 0;
    const processes = hasPaging
      ? all
          .toSorted((left, right) => left.pid - right.pid)
          .slice(offset, limit === undefined ? undefined : offset + limit)
      : [...all];
    return ok({
      device_id: result.value.deviceId,
      processes,
      ...(hasPaging
        ? {
            total_processes: all.length,
            truncated: processes.length < all.length,
          }
        : {}),
      cleanup_error: result.value.cleanupError,
    });
  }

  async startSession(input: StartFridaSessionInput, signal?: AbortSignal) {
    return this.#startSession(input, signal, "start_frida_session");
  }

  async #startSession(
    input: StartFridaSessionInput,
    signal: AbortSignal | undefined,
    operation: string,
  ) {
    if (signal?.aborted) return err(cancelledBy(operation, signal));
    const started = await this.#provider.startSession(input);
    if (!started.ok && signal?.aborted)
      return err(
        analysisErrorWithCancellation(
          started.error,
          cancelledBy(operation, signal),
        ),
      );
    if (!started.ok || !signal?.aborted) return started;
    return this.#cancelSession(operation, started.value, input, signal.reason);
  }

  async #cancelSession(
    operation: string,
    session: FridaSessionObservation,
    input: StartFridaSessionInput,
    cause: unknown,
    load?: {
      readonly script: FridaScriptObservation;
      readonly diagnostics?: AnalysisError["diagnostics"];
    },
  ): Promise<Result<never, AnalysisError>> {
    const loaded = load?.script;
    const status = this.#provider.status(session.sessionId);
    const observation = status ?? {
      ...session,
      targetResumeObserved: false,
      scripts: [],
      messages: loaded?.messages ?? [],
      messagesTruncated: loaded?.messagesTruncated ?? false,
    };
    const closed = await this.#provider.closeSession(session.sessionId);
    const statusAfterCleanup = this.#provider.status(session.sessionId);
    return err(
      cancelledFridaSession({
        operation,
        input,
        cause,
        diagnostics: load?.diagnostics,
        observation,
        closed,
        statusAfterCleanup,
        script: loaded,
      }),
    );
  }

  async loadScript(
    sessionId: string,
    source: FridaScriptSource,
    signal?: AbortSignal,
  ): Promise<Result<Evidence, AnalysisError>> {
    if (signal?.aborted) return err(cancelledBy("load_frida_script", signal));
    const loaded = await this.#provider.loadScript(sessionId, source, signal);
    if (!loaded.ok && loaded.error instanceof FridaScriptLoadCancelledError)
      return err(cancelledScriptEvidence(sessionId, loaded.error));
    return loaded.ok
      ? ok(
          fridaEvidence(
            "load_frida_script",
            scriptOutput(loaded.value),
            {
              session_id: sessionId,
            },
            loaded.value,
          ),
        )
      : loaded;
  }

  resumeSession(sessionId: string, signal?: AbortSignal) {
    return this.#provider.resumeSession(sessionId, signal);
  }

  unloadScript(sessionId: string, scriptId: string, signal?: AbortSignal) {
    return this.#provider.unloadScript(sessionId, scriptId, signal);
  }

  status(sessionId: string): FridaSessionStatus | undefined {
    return this.#provider.status(sessionId);
  }

  async inspectStatus(
    rawInput: unknown,
    retention: AnalysisViewRetention = {
      recordEvidence: undefined,
      evidenceById: undefined,
    },
  ): Promise<Result<Evidence, AnalysisError>> {
    const input = parseAnalysisInput(
      "frida_session_status",
      rawInput,
      fridaSessionStatusInputSchema,
    );
    if (!input.ok) return input;
    if (input.value.detail === "summary") {
      const ready = requireAnalysisViewRetention(
        "frida_session_status",
        retention,
      );
      if (!ready.ok) return ready;
    }
    const status = this.#provider.status(input.value.session_id);
    if (status === undefined)
      return err(
        unknownFridaSession("frida_session_status", input.value.session_id),
      );
    const evidence = fridaEvidence(
      "frida_session_status",
      sessionStatusOutput(status),
      {
        session_id: input.value.session_id,
      },
    );
    return input.value.detail === "summary"
      ? (
          await import("../analysisView/AnalysisViewService.js")
        ).summarizeRetainedAnalysis(evidence, retention)
      : ok(evidence);
  }

  async instrument(
    input: StartFridaSessionInput & {
      readonly source: FridaScriptSource;
      readonly durationMs: number;
    },
    signal?: AbortSignal,
  ): Promise<
    Result<
      { readonly evidence: Evidence; readonly cleanupError: string | null },
      AnalysisError
    >
  > {
    const rejected = await rejectBeforeStart(input.source, signal);
    if (rejected !== undefined) return err(rejected);
    const started = await this.#startSession(
      input,
      signal,
      "instrument_with_frida",
    );
    if (!started.ok) return started;
    if (signal?.aborted)
      return this.#cancelSession(
        "instrument_with_frida",
        started.value,
        input,
        signal.reason,
      );
    const loaded = await this.#provider.loadScript(
      started.value.sessionId,
      input.source,
      signal,
    );
    if (!loaded.ok && loaded.error instanceof AnalysisCancelledError)
      return this.#cancelSession(
        "instrument_with_frida",
        started.value,
        input,
        loaded.error.cause,
        loaded.error instanceof FridaScriptLoadCancelledError
          ? loaded.error
          : undefined,
      );
    if (!loaded.ok)
      return this.#closeFailedInstrumentation(
        started.value.sessionId,
        loaded.error,
        signal,
      );
    if (signal?.aborted)
      return this.#cancelSession(
        "instrument_with_frida",
        started.value,
        input,
        signal.reason,
        { script: loaded.value },
      );
    if (started.value.mode === "spawn") {
      const resumed = await this.#provider.resumeSession(
        started.value.sessionId,
        signal,
      );
      if (
        !resumed.ok &&
        !(signal?.aborted && resumed.error instanceof AnalysisCancelledError)
      )
        return this.#closeFailedInstrumentation(
          started.value.sessionId,
          resumed.error,
          signal,
        );
      if (signal?.aborted)
        return this.#cancelSession(
          "instrument_with_frida",
          started.value,
          input,
          signal.reason,
          { script: loaded.value },
        );
    }
    try {
      await delay(input.durationMs, undefined, { signal });
    } catch (cause: unknown) {
      return this.#cancelSession(
        "instrument_with_frida",
        started.value,
        input,
        signal?.aborted ? signal.reason : cause,
        { script: loaded.value },
      );
    }
    if (signal?.aborted)
      return this.#cancelSession(
        "instrument_with_frida",
        started.value,
        input,
        signal.reason,
        { script: loaded.value },
      );
    const status = this.#provider.status(started.value.sessionId);
    const observation = status ?? {
      ...started.value,
      targetResumeObserved: false,
      scripts: [],
      messages: loaded.value.messages,
      messagesTruncated: loaded.value.messagesTruncated,
    };
    const closed = await this.#provider.closeSession(started.value.sessionId);
    const cleanupError = closed.ok ? null : closed.error.message;
    if (signal?.aborted)
      return err(
        cancelledFridaSession({
          operation: "instrument_with_frida",
          input,
          cause: signal.reason,
          observation,
          closed,
          statusAfterCleanup: this.#provider.status(started.value.sessionId),
          script: loaded.value,
        }),
      );
    const evidence = fridaEvidence(
      "instrument_with_frida",
      {
        ...sessionStatusOutput(observation),
        ...sourceOutput(loaded.value),
        cleanup_error: cleanupError,
      },
      fridaParameters(started.value.sessionId, input, started.value.deviceId),
      loaded.value,
    );
    return ok({
      evidence,
      cleanupError,
    });
  }

  /** Release the failed experiment while retaining its physical and caller outcomes. */
  async #closeFailedInstrumentation(
    sessionId: string,
    primary: AnalysisError,
    signal: AbortSignal | undefined,
  ): Promise<Result<never, AnalysisError>> {
    const closed = await this.#provider.closeSession(sessionId);
    const failure = closed.ok
      ? resolvedAnalysisError(primary)
      : analysisErrorWithCleanupDependencies(
          primary,
          closed.error,
          "instrument_with_frida",
        );
    return err(
      signal?.aborted
        ? analysisErrorWithCancellation(
            failure,
            cancelledBy("instrument_with_frida", signal),
          )
        : failure,
    );
  }

  closeSession(sessionId: string) {
    return this.#provider.closeSession(sessionId);
  }

  closeAll(): Promise<void> {
    return this.#provider.closeAll();
  }
}

const fridaEvidence = (
  operation: string,
  result: unknown,
  parameters: unknown,
  script?: FridaScriptObservation,
): Evidence =>
  createEvidence(
    unknownTarget("not-observed"),
    { id: "frida", name: "Frida", version: null },
    {
      predicateType: "rea.frida.instrumentation-observation",
      operation,
      parameters,
      result,
      ...(script?.sourceRepresentation === undefined
        ? {}
        : {
            rawResult: {
              source_representation: {
                encoding: script.sourceRepresentation.encoding,
                decoding: script.sourceRepresentation.decoding,
                loaded_source_sha256:
                  script.sourceRepresentation.loadedSourceSha256,
              },
            },
          }),
      confidence: "observed",
      authority: "external-service",
      environment: null,
      limitations: [
        "The target operating system and architecture were not reported by this observation.",
        ...fridaCaptureLimitations(result),
        ...(script?.sourceRepresentation === undefined
          ? []
          : [
              "Invalid UTF-8 in the selected script file was decoded with replacement characters. source_sha256 identifies the original file bytes; raw_result.source_representation.loaded_source_sha256 identifies the UTF-8 encoding of the string passed to Frida.",
            ]),
      ],
    },
  );

const cancelledFridaSession = ({
  operation,
  input,
  cause,
  diagnostics,
  observation,
  closed,
  statusAfterCleanup,
  script,
}: FridaSessionCancellation): AnalysisCancelledError => {
  const cleanupError = closed.ok ? null : closed.error.message;
  const failure = cancelledBy(operation, carriedReason(cause), {
    diagnostics,
    partialObservation: fridaEvidence(
      operation,
      {
        ...sessionStatusOutput(observation),
        ...(script === undefined ? {} : sourceOutput(script)),
        cleanup_error: cleanupError,
        target_state_before_cleanup: observation.state,
        target_resume_observed:
          observation.targetResumeObserved ||
          (closed.ok && closed.value.targetResumeObserved) ||
          statusAfterCleanup?.targetResumeObserved === true,
        instrumentation_cleanup: closed.ok
          ? "released"
          : "incomplete_or_unknown",
        target_liveness_after_cleanup: "unknown",
      },
      fridaParameters(observation.sessionId, input, observation.deviceId),
      script,
    ),
    ...(closed.ok
      ? {}
      : {
          cleanup: {
            reason: closed.error.message,
            resources: [observation.sessionId],
          },
        }),
  });
  return closed.ok ? failure : failure.bindCleanupDependencies([closed.error]);
};

const fridaParameters = (
  sessionId: string,
  input: StartFridaSessionInput,
  deviceId: string,
) => ({
  session_id: sessionId,
  device_id: deviceId,
  ...(input.remote === undefined
    ? {}
    : {
        remote: {
          address: input.remote.address,
          ...(input.remote.origin === undefined
            ? {}
            : { origin: input.remote.origin }),
          ...(input.remote.keepaliveInterval === undefined
            ? {}
            : { keepalive_interval: input.remote.keepaliveInterval }),
        },
      }),
  mode: input.mode,
  ...(input.captureLimits === undefined
    ? {}
    : { capture_limits: input.captureLimits }),
  ...(input.mode === "attach"
    ? { pid: input.pid }
    : {
        program: input.program,
        ...(input.argv === undefined ? {} : { argv: input.argv }),
      }),
});

const sourceOutput = (script: FridaScriptObservation) => ({
  source_kind: script.sourceKind,
  source_path: script.sourcePath,
  source_sha256: script.sourceSha256,
});

const scriptOutput = (script: FridaScriptObservation) => ({
  ...(script.captureLimits === undefined
    ? {}
    : { capture_limits: script.captureLimits }),
  script_id: script.scriptId,
  ...sourceOutput(script),
  messages: script.messages,
  messages_truncated: script.messagesTruncated,
});

const sessionStatusOutput = (status: FridaSessionStatus) => ({
  ...(status.captureLimits === undefined
    ? {}
    : { capture_limits: status.captureLimits }),
  session_id: status.sessionId,
  device_id: status.deviceId,
  state: status.state,
  ...fridaDetachmentOutput(status.detachment),
  target: status.target,
  pid: status.pid,
  mode: status.mode,
  scripts: status.scripts.map((script) => ({
    script_id: script.scriptId,
    name: script.name,
  })),
  messages: status.messages,
  messages_truncated: status.messagesTruncated,
});

const cancelledScriptEvidence = (
  sessionId: string,
  error: FridaScriptLoadCancelledError,
): AnalysisCancelledError =>
  cancelledBy(error.operation, carriedReason(error.cause), {
    diagnostics: error.diagnostics,
    cleanup: error.cleanup,
    partialObservation: fridaEvidence(
      error.operation,
      {
        ...scriptOutput(error.script),
        cleanup_error: error.cleanup?.reason ?? null,
        script_cleanup: !error.scriptHandleAcquired
          ? "no_handle"
          : error.cleanupIncomplete
            ? "incomplete_or_unknown"
            : "released",
      },
      { session_id: sessionId },
      error.script,
    ),
  }).bindCleanupDependencies([error]);
