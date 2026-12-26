import { writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { expect, it } from "vitest";
import { createTestTempDirectory } from "../../../tests/fixtures/temporaryDirectory.js";

import { FridaScriptLoadCancelledError } from "../../ports/frida/FridaInstrumentationPort.js";
import type {
  FridaInstrumentationPort,
  FridaSessionStatus,
} from "../../ports/frida/FridaInstrumentationPort.js";
import type { AnalysisError } from "../../domain/analysisErrorBase.js";
import { FridaInstrumentationService } from "./FridaInstrumentationService.js";
import {
  AnalysisCancelledError,
  AnalysisCapabilityUnavailableError,
  AnalysisInputError,
} from "../../domain/analysisErrorCore.js";
import { ProviderAdapterError } from "../../domain/providerAdapterError.js";
import type { Evidence } from "../../domain/evidence.js";
import { ok } from "../../domain/result.js";
import { releaseOwnedCleanup } from "../../../tests/support/cleanupRelease.js";
import { phaseGate } from "../../../tests/support/lifecycleHarness.js";

const createSession = () => ({
  sessionId: "00000000-0000-4000-8000-000000000001",
  deviceId: "local",
  target: "fixture",
  pid: 10,
  mode: "spawn" as const,
  state: "paused" as const,
});

const createScriptObservation = () => ({
  scriptId: "00000000-0000-4000-8000-000000000002",
  sourceKind: "inline" as const,
  sourcePath: null,
  sourceSha256: "a".repeat(64),
  messages: [],
  messagesReceived: 0,
  messagesTruncated: false,
});

const createProvider = (
  overrides: Partial<FridaInstrumentationPort> = {},
): FridaInstrumentationPort => ({
  async listDevices() {
    return { ok: true, value: { devices: [], cleanupError: null } };
  },
  async listProcesses() {
    return {
      ok: true,
      value: { deviceId: "local", processes: [], cleanupError: null },
    };
  },
  async startSession() {
    return { ok: true, value: createSession() };
  },
  async loadScript() {
    return { ok: true, value: createScriptObservation() };
  },
  async resumeSession() {
    return { ok: true, value: null };
  },
  async unloadScript() {
    return { ok: true, value: null };
  },
  status() {
    return undefined;
  },
  async closeSession() {
    return { ok: true, value: { targetResumeObserved: false } };
  },
  async closeAll() {},
  ...overrides,
});

const createStatus = (
  overrides: Partial<FridaSessionStatus> = {},
): FridaSessionStatus => ({
  ...createSession(),
  targetResumeObserved: false,
  scripts: [],
  messages: [],
  messagesReceived: 0,
  messagesTruncated: false,
  ...overrides,
});

const MISSING_SCRIPT = join(tmpdir(), "rea-missing-frida-script.js");

const INSTRUMENT = {
  mode: "spawn" as const,
  deviceId: "local",
  program: "/tmp/fixture",
  source: { sourceKind: "inline" as const, source: "send('ready');" },
  durationMs: 0,
};
const ATTACH = {
  mode: "attach" as const,
  deviceId: "local",
  pid: 512,
  source: INSTRUMENT.source,
  durationMs: 0,
};
type Phase = "startSession" | "loadScript" | "resumeSession" | "closeSession";
const THROUGH_LOAD = ["startSession", "loadScript", "closeSession"];
const THROUGH_RESUME = [
  "startSession",
  "loadScript",
  "resumeSession",
  "closeSession",
];

const recordingService = (overrides: Partial<FridaInstrumentationPort>) => {
  const provider = createProvider(overrides);
  const calls: Phase[] = [];
  const recorded =
    <Arguments extends unknown[], Value>(
      phase: Phase,
      run: (...args: Arguments) => Value,
    ) =>
    (...args: Arguments) => {
      calls.push(phase);
      return run(...args);
    };
  const service = new FridaInstrumentationService({
    ...provider,
    startSession: recorded("startSession", provider.startSession),
    loadScript: recorded("loadScript", provider.loadScript),
    resumeSession: recorded("resumeSession", provider.resumeSession),
    closeSession: recorded("closeSession", provider.closeSession),
  });
  return { calls, service };
};

const failedInstrument = async (
  overrides: Partial<FridaInstrumentationPort>,
  input: Parameters<FridaInstrumentationService["instrument"]>[0] = INSTRUMENT,
  controller = new AbortController(),
) => {
  const { calls, service } = recordingService(overrides);
  const result = await service.instrument(input, controller.signal);
  if (result.ok) throw new Error("Expected instrumentation to fail");
  return { calls, error: result.error };
};

const expectCancelled = (error: AnalysisError, reason: unknown) => {
  expect(error).toBeInstanceOf(AnalysisCancelledError);
  expect(error.cause).toBe(reason);
};

const closeUnavailable = (
  reason: string,
  options?: ConstructorParameters<typeof AnalysisCapabilityUnavailableError>[3],
) => ({
  ok: false as const,
  error: new AnalysisCapabilityUnavailableError(
    "frida",
    "close_frida_session",
    reason,
    options,
  ),
});

const closeOutcome = (fails: boolean) =>
  fails
    ? {
        ok: false as const,
        error: new ProviderAdapterError("frida", "close_frida_session", {
          userMessage: "session cleanup failed",
          cleanup: {
            reason: "session cleanup failed",
            resources: [createSession().sessionId],
          },
        }),
      }
    : { ok: true as const, value: { targetResumeObserved: false } };

const expectPrimaryFailure = (
  error: AnalysisError,
  {
    primary,
    abortReason,
    cleanupFails,
  }: {
    readonly primary: AnalysisCapabilityUnavailableError;
    readonly abortReason: unknown;
    readonly cleanupFails: boolean;
  },
) => {
  expect(error).not.toBeInstanceOf(AnalysisCancelledError);
  if (cleanupFails) {
    expect(error).toBeInstanceOf(ProviderAdapterError);
    expect(error.cleanupPrimary).toBe(primary);
    expect(error.cause).toBeInstanceOf(AggregateError);
    expect((error.cause as AggregateError).errors[0]).toBe(primary);
    expect(error.diagnostics).toMatchObject({
      primary_error: { details: { diagnostics: primary.diagnostics } },
    });
    expect(error.cleanup).toMatchObject({
      reason: expect.stringContaining("session cleanup failed"),
      resources: [createSession().sessionId],
    });
  } else {
    expect(error).toBe(primary);
  }
  expect(primary.secondaryFailures).toHaveLength(1);
  expect(primary.secondaryFailures[0]?.cause).toBe(abortReason);
};

it.each(["startSession", "instrument"] as const)(
  "retains cancellation beside a physical failed %s handshake",
  async (method) => {
    const controller = new AbortController();
    const reason = { caller: "cancelled during failed start" };
    const primary = new AnalysisCapabilityUnavailableError(
      "frida",
      "start_frida_session",
      "native attach failed",
    );
    const { calls, service } = recordingService({
      async startSession() {
        controller.abort(reason);
        return { ok: false, error: primary };
      },
    });
    const result = await service[method](INSTRUMENT, controller.signal);
    if (result.ok) throw new Error("Expected failed start");
    expectPrimaryFailure(result.error, {
      primary,
      abortReason: reason,
      cleanupFails: false,
    });
    expect(calls).toEqual(["startSession"]);
  },
);

it("keeps default Frida status identity and messages and refreshes every summary", async () => {
  let reads = 0;
  const provider = createProvider({
    status() {
      reads++;
      return createStatus({
        state: reads === 1 ? "paused" : "detached",
        messages: [{ observed: reads }],
        messagesReceived: 1,
        messagesTruncated: reads > 1,
      });
    },
  });
  const service = new FridaInstrumentationService(provider);
  const records = new Map<string, Evidence>();
  const retention = {
    evidenceById: (id: string) => records.get(id),
    recordEvidence(evidence: Evidence) {
      records.set(evidence.evidence_id, evidence);
      return ok("added" as const);
    },
  };
  const input = { session_id: createSession().sessionId };
  const complete = await service.inspectStatus(input);
  if (!complete.ok) throw complete.error;
  expect(complete.value.normalized_result).toMatchObject({
    state: "paused",
    messages: [{ observed: 1 }],
    messages_truncated: false,
  });
  expect(complete.value.normalized_result).not.toHaveProperty("capture_limits");
  expect(complete.value.limitations.join("\n")).not.toContain(
    "no runtime override",
  );
  const summary = await service.inspectStatus(
    { ...input, detail: "summary" },
    retention,
  );
  if (!summary.ok) throw summary.error;
  expect(summary.value.normalized_result).toMatchObject({
    parent_operation: "frida_session_status",
    artifact: null,
    source_provider: complete.value.provider,
    source_parameters: input,
    summary: {
      state: "detached",
      messages_received: 1,
      messages_retained: 1,
      messages_truncated: true,
    },
  });
  expect(JSON.stringify(summary.value)).not.toContain('"messages":');
  expect(JSON.stringify(summary.value)).not.toContain('"capture_limits":');
  expect(reads).toBe(2);
  const parent = [...records.values()][0];
  expect(parent?.normalized_result).toMatchObject({
    messages: [{ observed: 2 }],
  });
  expect(parent?.limitations).toEqual(
    expect.arrayContaining([
      expect.stringContaining("selected value is unknown"),
      expect.stringContaining(
        "Already discarded observations cannot be recovered",
      ),
    ]),
  );
  expect(parent?.authority).toBe("external-service");
  expect(parent?.environment).toBeNull();
  expect(parent?.raw_result).toBeNull();
});

it("names the Frida field cap and ignores flags inside a caller payload", async () => {
  const service = new FridaInstrumentationService(
    createProvider({
      status() {
        return createStatus({
          messages: [
            {
              description_truncated: true,
              payload: { messages_truncated: true, type_truncated: true },
            },
          ],
          messagesReceived: 1,
        });
      },
    }),
  );
  const result = await service.inspectStatus({
    session_id: createSession().sessionId,
  });
  if (!result.ok) throw result.error;
  const text = result.value.limitations.join("\n");
  expect(text).toContain("capture_limits.message_text_bytes");
  expect(text).toContain("selected value is unknown");
  expect(text).not.toContain("32768");
  expect(text).not.toContain("16777216");
  expect(text).not.toContain("4096");
});

it.each([
  undefined,
  { recordEvidence: undefined, evidenceById: () => undefined },
  { recordEvidence: () => ok("added" as const), evidenceById: undefined },
])(
  "rejects missing Frida summary retention before reading live state: %j",
  async (retention) => {
    let reads = 0;
    const service = new FridaInstrumentationService(
      createProvider({
        status() {
          reads++;
          return undefined;
        },
      }),
    );
    const result = await service.inspectStatus(
      { session_id: createSession().sessionId, detail: "summary" },
      retention,
    );
    expect(result.ok).toBe(false);
    if (!result.ok)
      expect(result.error._tag).toBe("AnalysisCapabilityUnavailableError");
    expect(reads).toBe(0);
  },
);

it("rejects malformed Frida status selections and preserves unknown-session errors", async () => {
  const service = new FridaInstrumentationService(createProvider());
  for (const input of [
    { session_id: "invalid" },
    { session_id: createSession().sessionId, detail: "messages" },
  ]) {
    const result = await service.inspectStatus(input);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error._tag).toBe("AnalysisInputError");
  }
  const unknown = await service.inspectStatus({
    session_id: createSession().sessionId,
  });
  expect(unknown.ok).toBe(false);
  if (!unknown.ok) expect(unknown.error._tag).toBe("AnalysisInputError");
});

it.each(["startSession", "instrument"] as const)(
  "does not start Frida when %s receives an already-cancelled signal",
  async (method) => {
    const { calls, service } = recordingService({});
    const result = await service[method](
      {
        ...INSTRUMENT,
        source: { sourceKind: "file", path: MISSING_SCRIPT },
      },
      AbortSignal.abort(new Error("cancelled before call")),
    );
    expect(result).toMatchObject({
      ok: false,
      error: { _tag: "AnalysisCancelledError" },
    });
    expect(calls).toEqual([]);
  },
);

it.each([
  [MISSING_SCRIPT, "no file exists there"],
  [tmpdir(), "it is not a regular file"],
])(
  "rejects the unreadable script file %s before starting Frida",
  async (path, reason) => {
    const { calls, error } = await failedInstrument(
      {},
      { ...INSTRUMENT, source: { sourceKind: "file", path } },
    );
    expect(error).toBeInstanceOf(AnalysisInputError);
    expect((error as AnalysisInputError).issues).toEqual([
      {
        path: ["path"],
        reason: "invalid_value",
        message: `Cannot read Frida script file ${path}: ${reason}.`,
      },
    ]);
    expect(calls).toEqual([]);
  },
);

it("does not resume a spawned target when cancellation arrives during script loading", async () => {
  const controller = new AbortController();
  const { calls, error } = await failedInstrument(
    {
      async loadScript() {
        controller.abort(new Error("cancelled while loading"));
        return { ok: true, value: createScriptObservation() };
      },
      async closeSession() {
        return { ok: true, value: { targetResumeObserved: true } };
      },
    },
    INSTRUMENT,
    controller,
  );
  expectCancelled(error, controller.signal.reason);
  expect(error.partialObservation).toMatchObject({
    normalized_result: {
      cleanup_error: null,
      target_state_before_cleanup: "paused",
      target_resume_observed: true,
      instrumentation_cleanup: "released",
      target_liveness_after_cleanup: "unknown",
    },
    parameters: { mode: "spawn", program: "/tmp/fixture" },
  });
  expect(calls).toEqual(THROUGH_LOAD);
});

it("reports the spawned session when cancellation arrives during resume", async () => {
  const controller = new AbortController();
  const { calls, error } = await failedInstrument(
    {
      async resumeSession() {
        controller.abort(new Error("cancelled while resuming"));
        return { ok: true, value: null };
      },
      status: () =>
        createStatus({ state: "running", targetResumeObserved: true }),
    },
    { ...INSTRUMENT, argv: ["--owned-fixture"], durationMs: 60_000 },
    controller,
  );
  expectCancelled(error, controller.signal.reason);
  expect(error.partialObservation).toMatchObject({
    normalized_result: {
      target_state_before_cleanup: "running",
      target_resume_observed: true,
      instrumentation_cleanup: "released",
      target_liveness_after_cleanup: "unknown",
    },
    parameters: { argv: ["--owned-fixture"] },
  });
  expect(calls).toEqual(THROUGH_RESUME);
});

it.each([false, true])(
  "preserves a native resume failure when cancellation arrives before it settles (cleanupFails=%s)",
  async (cleanupFails) => {
    const controller = new AbortController();
    const abortReason = new Error("late cancellation during native resume");
    const primary = new AnalysisCapabilityUnavailableError(
      "frida",
      "resume_frida_session",
      "native resume failed",
      { diagnostics: { native_status: "resume_rejected" } },
    );
    const resume = phaseGate<
      void,
      { readonly ok: false; readonly error: AnalysisCapabilityUnavailableError }
    >();
    const pending = failedInstrument(
      {
        resumeSession: () => resume.hold(),
        closeSession: async () => closeOutcome(cleanupFails),
      },
      INSTRUMENT,
      controller,
    );
    await resume.reached(pending, "native resume");
    controller.abort(abortReason);
    resume.release({ ok: false, error: primary });
    const { calls, error } = await pending;
    expectPrimaryFailure(error, { primary, abortReason, cleanupFails });
    expect(calls).toEqual(THROUGH_RESUME);
  },
);

it("keeps a typed resume cancellation as cancellation when its signal is aborted", async () => {
  const controller = new AbortController();
  const abortReason = new Error("native resume was cancelled");
  const { calls, error } = await failedInstrument(
    {
      async resumeSession() {
        controller.abort(abortReason);
        return {
          ok: false,
          error: new AnalysisCancelledError("resume_frida_session", {
            cause: abortReason,
          }),
        };
      },
    },
    INSTRUMENT,
    controller,
  );
  expectCancelled(error, abortReason);
  expect(calls).toEqual(THROUGH_RESUME);
});

it.each([
  { mode: "attach" as const, state: "running" as const, resumed: false },
  { mode: "spawn" as const, state: "detached" as const, resumed: true },
])(
  "reports only an observed resume for a $state $mode target on cancellation",
  async ({ mode, state, resumed }) => {
    const controller = new AbortController();
    const { error } = await failedInstrument(
      {
        async loadScript() {
          controller.abort(new Error("cancelled while loading"));
          return { ok: true, value: createScriptObservation() };
        },
        status: () =>
          createStatus({ mode, state, targetResumeObserved: resumed }),
      },
      mode === "attach" ? ATTACH : INSTRUMENT,
      controller,
    );
    expect(error.partialObservation).toMatchObject({
      normalized_result: {
        target_state_before_cleanup: state,
        target_resume_observed: resumed,
      },
    });
  },
);

it("returns typed partial Evidence when cancellation arrives during successful final cleanup", async () => {
  const controller = new AbortController();
  const abortReason = new Error("cancelled during final detach");
  const script = {
    ...createScriptObservation(),
    messages: [{ type: "send", payload: "completed-before-detach" }],
  };
  const { calls, error } = await failedInstrument(
    {
      loadScript: async () => ({ ok: true, value: script }),
      async closeSession() {
        controller.abort(abortReason);
        return { ok: true, value: { targetResumeObserved: true } };
      },
    },
    INSTRUMENT,
    controller,
  );
  expectCancelled(error, abortReason);
  expect(error.partialObservation).toMatchObject({
    normalized_result: {
      messages: script.messages,
      source_kind: "inline",
      source_sha256: script.sourceSha256,
      cleanup_error: null,
      target_state_before_cleanup: "paused",
      target_resume_observed: true,
      instrumentation_cleanup: "released",
      target_liveness_after_cleanup: "unknown",
    },
  });
  expect(calls).toEqual(THROUGH_RESUME);
});

it("keeps cancellation primary and records failed final cleanup without retrying it", async () => {
  const controller = new AbortController();
  const abortReason = { source: "test", stage: "final-detach" };
  const { calls, error } = await failedInstrument(
    {
      async closeSession() {
        controller.abort(abortReason);
        return closeUnavailable("detach acknowledgement failed", {
          cleanup: {
            reason: "session remains owned",
            resources: [createSession().sessionId],
          },
        });
      },
    },
    INSTRUMENT,
    controller,
  );
  expectCancelled(error, abortReason);
  const reason =
    "Provider frida cannot execute close_frida_session: detach acknowledgement failed";
  expect(error.cleanup).toEqual({
    reason,
    resources: [createSession().sessionId],
  });
  expect(error.partialObservation).toMatchObject({
    normalized_result: {
      cleanup_error: reason,
      instrumentation_cleanup: "incomplete_or_unknown",
    },
  });
  expect(calls).toEqual(THROUGH_RESUME);
});

it("retains a spawned resume reported after detach when remote cleanup fails", async () => {
  const controller = new AbortController();
  const abortReason = new Error("cancelled during remote cleanup");
  let statusReads = 0;
  const { calls, error } = await failedInstrument(
    {
      status() {
        statusReads += 1;
        return createStatus({
          state: statusReads === 1 ? "paused" : "detached",
          targetResumeObserved: statusReads > 1,
        });
      },
      async closeSession() {
        controller.abort(abortReason);
        return closeUnavailable("remote removal failed after detach");
      },
    },
    INSTRUMENT,
    controller,
  );
  expectCancelled(error, abortReason);
  expect(error.partialObservation).toMatchObject({
    normalized_result: {
      target_state_before_cleanup: "paused",
      target_resume_observed: true,
      cleanup_error:
        "Provider frida cannot execute close_frida_session: remote removal failed after detach",
      instrumentation_cleanup: "incomplete_or_unknown",
    },
  });
  expect(statusReads).toBe(2);
  expect(calls).toEqual(THROUGH_RESUME);
});

it.each([
  { cleanupState: "running" as const, resumeObserved: false },
  { cleanupState: "paused" as const, resumeObserved: false },
  { cleanupState: "detached" as const, resumeObserved: true },
])(
  "uses explicit resume evidence after failed cleanup ($cleanupState)",
  async ({ cleanupState, resumeObserved }) => {
    const controller = new AbortController();
    let statusReads = 0;
    const { error } = await failedInstrument(
      {
        async loadScript() {
          controller.abort(new Error("cancelled while loading"));
          return { ok: true, value: createScriptObservation() };
        },
        status() {
          statusReads += 1;
          return createStatus({
            state: statusReads === 1 ? "paused" : cleanupState,
            targetResumeObserved: statusReads > 1 && resumeObserved,
          });
        },
        closeSession: async () => closeUnavailable("session cleanup failed"),
      },
      INSTRUMENT,
      controller,
    );
    expect(error.partialObservation).toMatchObject({
      normalized_result: {
        instrumentation_cleanup: "incomplete_or_unknown",
        target_state_before_cleanup: "paused",
        target_resume_observed: resumeObserved,
      },
    });
  },
);

it("records target selection in Evidence without remote authentication values", async () => {
  const token = "synthetic-frida-token";
  const certificate = "synthetic-frida-certificate";
  const service = new FridaInstrumentationService(createProvider());

  const result = await service.instrument({
    mode: "spawn",
    remote: {
      address: "127.0.0.1:27042",
      token,
      certificate,
      origin: "rea-test",
      keepaliveInterval: 1_000,
    },
    program: "/tmp/fixture",
    argv: ["--marker", "selected-argument"],
    source: { sourceKind: "inline", source: "send('ready');" },
    durationMs: 1,
  });

  expect(result.ok).toBe(true);
  if (!result.ok) return;
  expect(result.value.evidence.parameters).toMatchObject({
    session_id: createSession().sessionId,
    remote: {
      address: "127.0.0.1:27042",
      origin: "rea-test",
      keepalive_interval: 1_000,
    },
    mode: "spawn",
    program: "/tmp/fixture",
    argv: ["--marker", "selected-argument"],
  });
  const parameters = JSON.stringify(result.value.evidence.parameters);
  expect(parameters).not.toContain(token);
  expect(parameters).not.toContain(certificate);
});

it.each([false, true])(
  "tracks the failed script owner after parent close (released=%s)",
  async (released) => {
    const scriptOwner = { cleanupResources: ["script-1"] };
    const failure = new AnalysisCapabilityUnavailableError(
      "frida",
      "load_frida_script",
      "script load failed",
      {
        cleanup: {
          reason: "script unload failed",
          resources: ["script-1"],
        },
      },
    );
    failure.bindCleanupResourceOwner(scriptOwner);
    const { error } = await failedInstrument({
      loadScript: async () => ({ ok: false, error: failure }),
      async closeSession() {
        if (released) {
          scriptOwner.cleanupResources = [];
          releaseOwnedCleanup(failure);
        }
        return { ok: true, value: { targetResumeObserved: false } };
      },
    });

    expect(error).toBe(failure);
    expect(error.cleanupIncomplete).toBe(!released);
    expect(error.cleanupResources).toEqual(released ? [] : ["script-1"]);
  },
);

it("cleans up a session and returns typed cancellation after a pending start", async () => {
  const start = phaseGate();
  const closed: string[] = [];
  const service = new FridaInstrumentationService(
    createProvider({
      async startSession() {
        await start.hold();
        return {
          ok: true,
          value: { ...createSession(), mode: "attach", state: "running" },
        };
      },
      async closeSession(sessionId) {
        closed.push(sessionId);
        return { ok: true, value: { targetResumeObserved: false } };
      },
    }),
  );
  const controller = new AbortController();
  const pending = service.startSession(
    { mode: "attach", deviceId: "local", pid: 10 },
    controller.signal,
  );
  await start.reached(pending, "provider session start");
  controller.abort(new Error("caller cancelled"));
  start.release();

  expect(await pending).toMatchObject({
    ok: false,
    error: { _tag: "AnalysisCancelledError" },
  });
  expect(closed).toEqual([createSession().sessionId]);
});

it.each([
  ["before cleanup", false],
  ["before cleanup", true],
  ["during cleanup", false],
  ["during cleanup", true],
] as const)(
  "keeps an ordinary provider load failure primary when cancellation arrives %s (cleanupFails=%s)",
  async (abortTiming, cleanupFails) => {
    const controller = new AbortController();
    const abortReason = new Error("late caller cancellation");
    const primary = new AnalysisCapabilityUnavailableError(
      "frida",
      "load_frida_script",
      "native script compilation failed",
      { diagnostics: { native_status: "compile_rejected" } },
    );
    const { calls, error } = await failedInstrument(
      {
        async loadScript() {
          if (abortTiming === "before cleanup") controller.abort(abortReason);
          return { ok: false, error: primary };
        },
        async closeSession() {
          if (abortTiming === "during cleanup") controller.abort(abortReason);
          return closeOutcome(cleanupFails);
        },
      },
      INSTRUMENT,
      controller,
    );
    expectPrimaryFailure(error, { primary, abortReason, cleanupFails });
    expect(calls).toEqual(THROUGH_LOAD);
  },
);

it("preserves typed load cancellation cause, safe diagnostics, and decoded source representation in partial Evidence", async () => {
  const directory = await createTestTempDirectory(
    "rea-frida-cancelled-source-",
  );
  const path = join(directory, "invalid-utf8.js");
  await writeFile(path, Buffer.from([0x2f, 0x2f, 0x20, 0xff, 0x0a]));
  const controller = new AbortController();
  const abortReason = new Error("native load cancelled after decoding");
  const diagnostics = {
    native_failure: "script load cancelled; transport_token=<redacted>",
    read_attempt: 1,
  };
  const script = {
    ...createScriptObservation(),
    sourceKind: "file" as const,
    sourcePath: path,
    sourceRepresentation: {
      encoding: "utf8" as const,
      decoding: "replacement" as const,
      loadedSourceSha256: "b".repeat(64),
    },
    messages: [{ type: "send", payload: "retained-before-cancel" }],
  };
  const { calls, error } = await failedInstrument(
    {
      async loadScript() {
        controller.abort(abortReason);
        return {
          ok: false,
          error: new FridaScriptLoadCancelledError(script, {
            cause: abortReason,
            diagnostics,
          }),
        };
      },
    },
    { ...INSTRUMENT, source: { sourceKind: "file", path } },
    controller,
  );
  expectCancelled(error, abortReason);
  expect(error.diagnostics).toEqual(diagnostics);
  expect(error.partialObservation).toMatchObject({
    normalized_result: {
      source_kind: "file",
      source_path: path,
      source_sha256: script.sourceSha256,
      messages: script.messages,
      instrumentation_cleanup: "released",
    },
    raw_result: {
      source_representation: {
        encoding: "utf8",
        decoding: "replacement",
        loaded_source_sha256: "b".repeat(64),
      },
    },
    limitations: expect.arrayContaining([
      expect.stringContaining("Invalid UTF-8"),
    ]),
  });
  expect(calls).toEqual(THROUGH_LOAD);
});

it("preserves a provider-committed load when cancellation arrives during result delivery", async () => {
  const controller = new AbortController();
  let unloads = 0;
  const script = createScriptObservation();
  const service = new FridaInstrumentationService(
    createProvider({
      loadScript() {
        const completed = Promise.resolve({ ok: true as const, value: script });
        void completed.then(() =>
          controller.abort(new Error("late cancellation")),
        );
        return completed;
      },
      async unloadScript() {
        unloads += 1;
        return { ok: true, value: null };
      },
    }),
  );
  const loaded = await service.loadScript(
    createSession().sessionId,
    { sourceKind: "inline", source: "send('ready')" },
    controller.signal,
  );
  expect(controller.signal.aborted).toBe(true);
  if (!loaded.ok) throw loaded.error;
  expect(loaded.value.normalized_result).toMatchObject({
    script_id: script.scriptId,
  });
  expect(unloads).toBe(0);
});
