import {
  access,
  readFile,
  rm,
  writeFile,
  open,
  stat,
  type FileHandle,
} from "node:fs/promises";
import { ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import { dirname, join } from "node:path";

import { describe, expect, it, onTestFinished, vi } from "vitest";
import { createTestTempDirectory } from "../../../fixtures/temporaryDirectory.js";
import { z } from "zod";

import {
  AnalysisCancelledError,
  AnalysisCapabilityUnavailableError,
  AnalysisResourceConstraintError,
  AnalysisTimeoutError,
} from "../../../../src/domain/analysisErrorCore.js";
import { ProviderCleanupError } from "../../../../src/domain/providerCleanupError.js";
import { EvidenceIntegrityError } from "../../../../src/domain/evidenceErrors.js";
import { ArtifactFileCleanupFailure } from "../../../../src/resources/ArtifactFileOperation.js";
import { resolvedAnalysisError } from "../../../../src/domain/analysisErrorBase.js";
import { projectAnalysisError } from "../../../../src/domain/analysisErrorProjection.js";
import { nativeCallObservationInputSchema } from "../../../../src/domain/native/nativeCallObservation.js";
import { nativeCallPartialObservationSchema } from "../../../../src/domain/native/nativeCallPartialObservation.js";
import type { NativeCallTracer } from "../../../../src/native/LldbCallTracer.js";
import { LldbCallTracer } from "../../../../src/native/LldbCallTracer.js";
import { LldbReadbackFiles } from "../../../../src/native/LldbReadbackFiles.js";
import { err, ok, type Result } from "../../../../src/domain/result.js";
import { NativeCommandFailure } from "../../../../src/providers/NativeCommandRunner.js";
import { NativeMacOSProvider } from "../../../../src/native/NativeMacOSProvider.js";
import { createDeferred } from "../../../fixtures/binarySession.js";
import { PrivateRuntimeRoot } from "../../../../src/process/PrivateRuntimeRoot.js";
import {
  ProviderProcessSupervisor,
  type ProviderProcessStopResult,
} from "../../../../src/process/ProviderProcess.js";
import { ProviderStartupDeadline } from "../../../../src/process/ProviderDeadline.js";
import {
  NativeFixtureRunner,
  nativeMachoTarget,
  nativeResolvedToolFixture,
} from "../../../fixtures/nativeCommands.js";
import { expectRemoved } from "../../../support/expectRemoved.js";

const EVENT = {
  sequence: 0,
  elapsed_ms: 1,
  thread_id: 2,
  breakpoint_index: 0,
  load_address: "0x1000",
  file_address: "0x1000",
  module: "fixture",
  module_path: "/tmp/fixture",
  symbol: "main",
  receiver_class: null,
  selector: null,
  registers: [],
  backtrace: [],
};

const request: Parameters<NativeCallTracer["trace"]>[0] = {
  executable: "/tmp/fixture",
  architecture: "arm64",
  expectedSha256: "a".repeat(64),
  input: nativeCallObservationInputSchema.parse({
    breakpoints: [{ kind: "function", name: "main" }],
    arguments: ["--fixture"],
    environment: { CASE: "retained" },
  }),
};

const fakeTool = nativeResolvedToolFixture("/usr/bin/lldb", "b".repeat(64));
const successfulTracerOutput = {
  status: "traced",
  version: "lldb-fixture",
  pid: 12345,
  outcome: "exited",
  resource_limit_reached: false,
  target_output: {
    stdout_bytes: 0,
    stderr_bytes: 0,
    stdout_truncated: false,
    stderr_truncated: false,
    stdout_complete: true,
    stderr_complete: true,
  },
  exit_status: 0,
  exit_description: null,
  killed: false,
  terminated: true,
  target_identity: {
    loaded_image_sha256: null,
    selected_file_sha256: request.expectedSha256,
    file_device: "1",
    file_inode: "2",
    module_path: request.executable,
    module_uuid: "fixture",
    stable: true,
  },
  elapsed_ms: 1,
  breakpoints: [{ index: 0, location_count: 1, locations: [] }],
  events: [EVENT],
  other_stops: [],
  unattributed_breakpoint_stops: 0,
};
const configSchema = z.object({
  result_path: z.string(),
  observation_path: z.string(),
  stdout_capture_path: z.string(),
  stderr_capture_path: z.string(),
  pid_path: z.string(),
});

const configFromArguments = async (arguments_: readonly string[]) => {
  const command = arguments_.at(-1);
  const match =
    command === undefined ? null : /^rea_trace (.+)$/u.exec(command);
  if (match?.[1] === undefined)
    throw new Error("fake LLDB launcher did not receive a tracer config path");
  const raw: unknown = JSON.parse(await readFile(match[1], "utf8"));
  return { config: configSchema.parse(raw), configPath: match[1] };
};

const EVENT_JOURNAL = `${JSON.stringify({ kind: "event", event: EVENT })}\n`;
type TracerLaunch = NonNullable<
  ConstructorParameters<typeof LldbCallTracer>[1]
>;
type TracerExit = Extract<
  Awaited<ReturnType<TracerLaunch>>,
  { readonly kind: "exited" }
>;
type InterruptedExit = Extract<
  Awaited<ReturnType<TracerLaunch>>,
  { readonly kind: "cancelled" | "timeout" }
>;
const CANCELLED_EXIT: InterruptedExit = {
  kind: "cancelled",
  targetLaunched: false,
  targetIdentity: undefined,
  cleanupFailure: undefined,
};
interface FakeLaunch {
  readonly journal?: string;
  readonly stdout?: string | undefined;
  readonly stderr?: string;
  readonly result?: unknown;
  readonly exit?: Partial<TracerExit> | InterruptedExit | undefined;
}

const fakeBridge = (
  launch:
    | FakeLaunch
    | ((
        launches: number,
        bridge: Awaited<ReturnType<typeof configFromArguments>>,
      ) => FakeLaunch | Promise<FakeLaunch>),
) => {
  const runtimes: string[] = [];
  const tracer = new LldbCallTracer(
    {},
    async (_executable, arguments_) => {
      const received = await configFromArguments(arguments_);
      const { config, configPath } = received;
      runtimes.push(dirname(configPath));
      const { journal, stdout, stderr, result, exit } =
        typeof launch === "function"
          ? await launch(runtimes.length, received)
          : launch;
      for (const [path, content] of [
        [config.observation_path, journal],
        [config.stdout_capture_path, stdout],
        [config.stderr_capture_path, stderr],
        [
          config.result_path,
          result === undefined || Buffer.isBuffer(result)
            ? result
            : JSON.stringify(result),
        ],
      ] as const)
        if (content !== undefined) await writeFile(path, content);
      return {
        kind: "exited",
        targetLaunched: false,
        exitCode: 0,
        output: "",
        targetIdentity: undefined,
        cleanupFailure: undefined,
        ...exit,
      };
    },
    async () => ok(fakeTool),
  );
  onTestFinished(async () => {
    await tracer.close();
    for (const runtime of runtimes)
      await rm(runtime, { recursive: true, force: true });
  });
  return {
    tracer,
    launches: () => runtimes.length,
    runtime: (index = 0) => {
      const runtime = runtimes[index];
      if (runtime === undefined) throw new Error("LLDB fixture did not launch");
      return runtime;
    },
  };
};

describe("LLDB capture admission and readback", () => {
  it("refuses an unrepresentable combined result before reading while retaining journal facts", async () => {
    const original = LldbReadbackFiles.prototype.read;
    const unexpectedRead = vi.fn(() => {
      throw new Error(
        "oversized result must be refused before allocation/read",
      );
    });
    const read = vi
      .spyOn(LldbReadbackFiles.prototype, "read")
      .mockImplementation(async function <Value>(
        this: LldbReadbackFiles,
        path: string,
        consume: (handle: FileHandle) => Promise<Value>,
      ): Promise<Result<Value, unknown>> {
        if (!path.endsWith("result.json"))
          return original.call(this, path, consume) as Promise<
            Result<Value, unknown>
          >;
        return ok(
          await consume({
            stat: async () => ({ size: Number.MAX_SAFE_INTEGER }),
            readFile: unexpectedRead,
            read: unexpectedRead,
          } as unknown as FileHandle),
        );
      });
    const bridge = fakeBridge({
      journal: EVENT_JOURNAL,
      stdout: "kept",
      stderr: "",
    });
    const { tracer } = bridge;
    try {
      const result = await tracer.trace(request);
      if (result.ok) throw new Error("Expected runtime representation refusal");
      expect(result.error).toBeInstanceOf(AnalysisResourceConstraintError);
      expect(projectAnalysisError(result.error)).toMatchObject({
        code: "resource_constraint",
        retryable: false,
        remediation: {
          action: expect.stringContaining("capture_limits.trace_bytes"),
        },
      });
      expect(result.error.partialObservation).toMatchObject({
        events: [EVENT],
        process: { stdout: { text: "kept" } },
      });
      expect(unexpectedRead).not.toHaveBeenCalled();
    } finally {
      read.mockRestore();
      await tracer.close();
    }
  });

  it("applies selected output retention to bridge configuration and completed readback", async () => {
    const text = "selected output";
    const { tracer } = fakeBridge(async (_launches, { configPath }) => {
      expect(JSON.parse(await readFile(configPath, "utf8"))).toMatchObject({
        capture_limits: { output_bytes: 8, trace_bytes: 8388608 },
      });
      return {
        stdout: text,
        stderr: "",
        result: {
          ...successfulTracerOutput,
          target_output: {
            ...successfulTracerOutput.target_output,
            stdout_bytes: Buffer.byteLength(text),
          },
        },
      };
    });
    const selected = {
      ...request,
      input: nativeCallObservationInputSchema.parse({
        ...request.input,
        capture_limits: { output_bytes: 8 },
      }),
    };
    expect(selected.input.capture_limits).toEqual({ output_bytes: 8 });
    const result = await tracer.trace(selected);
    if (!result.ok) throw result.error;
    expect(result.value.stdout).toEqual({
      text: "selected",
      bytes: 15,
      truncated: true,
      complete: true,
    });
  });
});

describe("LLDB completed trace retention through finalization", () => {
  it.each([
    "after launch",
    "during runtime cleanup",
    "runtime cleanup failure",
  ])("retains completed trace facts after %s", async (phase) => {
    const controller = new AbortController();
    const close = PrivateRuntimeRoot.prototype.close;
    const closeSpy =
      phase !== "after launch"
        ? vi
            .spyOn(PrivateRuntimeRoot.prototype, "close")
            .mockImplementation(async function (this: PrivateRuntimeRoot) {
              if (phase === "runtime cleanup failure")
                throw new Error("fixture runtime removal denied");
              await close.call(this);
              controller.abort();
            })
        : undefined;
    const bridge = fakeBridge(() => {
      if (phase === "after launch") controller.abort();
      return {
        journal: "",
        stdout: "",
        stderr: "",
        result: successfulTracerOutput,
      };
    });
    const { tracer } = bridge;
    onTestFinished(() => closeSpy?.mockRestore());

    const result = await tracer
      .trace(request, controller.signal)
      .finally(() => closeSpy?.mockRestore());
    if (result.ok)
      throw new Error("expected finalization failure after LLDB exit");
    const runtime = bridge.runtime();
    if (phase === "runtime cleanup failure") {
      expect(result.error.cleanupResources).toEqual([runtime]);
      await access(runtime);
      expect((await tracer.close()).ok).toBe(true);
    } else expect(result.error).toBeInstanceOf(AnalysisCancelledError);
    await expectRemoved(runtime);
    expect(result.error.partialObservation).toMatchObject({
      coverage: {
        status: "partial",
        reason:
          phase === "runtime cleanup failure" ? "cleanup-failure" : "cancelled",
      },
      target: { launch_identity: successfulTracerOutput.target_identity },
      debugger: {
        path: fakeTool.invocationPath,
        sha256: fakeTool.sha256,
        version: successfulTracerOutput.version,
      },
      process: {
        outcome: "exited",
        exit_status: 0,
        exit_description: null,
        terminated: true,
        elapsed_ms: 1,
        stdout: { complete: true },
      },
      breakpoints: [
        {
          index: 0,
          request: { kind: "function", name: "main" },
          location_count: 1,
        },
      ],
      events: [EVENT],
    });
    const partial = nativeCallPartialObservationSchema.parse(
      result.error.partialObservation,
    );
    expect(partial).toEqual(result.error.partialObservation);
    expect(partial.limitations).not.toContain(
      "Captured output byte counts are observed lower bounds because LLDB did not report final stream counters.",
    );
  });
});

const expectCompletedCleanupFacts = (
  partial: ReturnType<typeof nativeCallPartialObservationSchema.parse>,
  completed: typeof successfulTracerOutput,
) => {
  expect(partial.debugger).toEqual({
    path: fakeTool.invocationPath,
    sha256: fakeTool.sha256,
    version: completed.version,
  });
  expect(partial.target.launch_identity).toEqual(completed.target_identity);
  expect(partial.events).toEqual(completed.events);
  expect(partial.breakpoints).toEqual([
    {
      ...completed.breakpoints[0],
      request: { kind: "function", name: "main", module: null },
    },
  ]);
  expect(partial.limitations).not.toContain(
    "The LLDB run did not produce a complete native call observation result.",
  );
  expect(partial.limitations).not.toContain(
    "Captured output byte counts are observed lower bounds because LLDB did not report final stream counters.",
  );
};

describe("LLDB completed trace retention after process cleanup", () => {
  it.each([
    "clean",
    "group-cleanup",
    "target-uncertain",
    "target-uncertain-limit",
    "group-capture-failure",
  ] as const)("retains validated completed facts with %s", async (phase) => {
    let releaseGroup = false;
    const targetUncertain = phase.startsWith("target-");
    const groupFailure = phase.startsWith("group-");
    const captureFailure = phase === "group-capture-failure";
    const child = new ChildProcess();
    const cleanup = vi.fn(async () =>
      releaseGroup
        ? { cleaned: true as const, signaled: false }
        : { cleaned: false as const, reason: "fixture group cleanup failed" },
    );
    const supervisor = new ProviderProcessSupervisor({
      process: child,
      ownsProcessLifetime: true,
      cleanup,
    });
    child.emit("exit", 0, null);
    child.emit("close", 0, null);
    const completed = {
      ...successfulTracerOutput,
      ...(phase === "target-uncertain-limit"
        ? { outcome: "duration-elapsed", terminated: false, killed: true }
        : {}),
      target_output: {
        stdout_bytes: 4096,
        stderr_bytes: 2,
        stdout_truncated: true,
        stderr_truncated: false,
        stdout_complete: true,
        stderr_complete: true,
      },
    };
    const bridge = fakeBridge({
      journal: "",
      stdout: !captureFailure ? "abc" : undefined,
      stderr: "ok",
      result: completed,
      exit: {
        targetLaunched: targetUncertain,
        cleanupFailure: groupFailure
          ? "fixture group cleanup failed"
          : undefined,
        ...(groupFailure ? { cleanupOwner: supervisor } : {}),
      },
    });
    const { tracer } = bridge;
    try {
      const result = await tracer.trace(request);
      const stdout = {
        text: "abc",
        bytes: 4096,
        truncated: true,
        complete: false,
      };
      const stderr = {
        text: "ok",
        bytes: 2,
        truncated: false,
        complete: true,
      };
      if (phase === "clean") {
        if (!result.ok) throw result.error;
        expect(result.value.run).toEqual(completed);
        expect(result.value.stdout).toEqual(stdout);
        expect(result.value.stderr).toEqual(stderr);
        await expectRemoved(bridge.runtime());
        return;
      }
      if (result.ok) throw new Error("expected cleanup failure");
      expect(result.error).toBeInstanceOf(ProviderCleanupError);
      expect(result.error.cleanupIncomplete).toBe(true);
      expect(result.error.cleanupResources).toContain(bridge.runtime());
      await access(bridge.runtime());
      const retry = await tracer.trace(request);
      expect(retry.ok).toBe(false);
      expect(bridge.launches()).toBe(1);
      expect((await tracer.close()).ok).toBe(false);
      const partial = nativeCallPartialObservationSchema.parse(
        result.error.partialObservation,
      );
      expect(partial.coverage.reason).toBe("cleanup-failure");
      expect(partial.process).toEqual({
        pid: completed.pid,
        outcome: completed.outcome,
        exit_status: completed.exit_status,
        exit_description: completed.exit_description,
        terminated: !targetUncertain,
        elapsed_ms: completed.elapsed_ms,
        stdout: captureFailure ? null : stdout,
        stderr,
        other_stops: completed.other_stops,
      });
      expectCompletedCleanupFacts(partial, completed);
      if (phase === "target-uncertain-limit") {
        expect(partial.limitations.join(" ")).not.toContain("was killed");
        expect(partial.limitations.join(" ")).toContain(
          "termination was requested but could not be confirmed",
        );
      }
      if (captureFailure) {
        expect(result.error.secondaryFailures).toHaveLength(1);
        expect(result.error.secondaryFailures[0]?.cause).toMatchObject({
          code: "ENOENT",
        });
        expect(partial.limitations).toContain(
          "One or more target output captures were unavailable.",
        );
      }
      if (groupFailure) {
        releaseGroup = true;
        expect((await tracer.close()).ok).toBe(true);
        expect(cleanup).toHaveBeenCalled();
        expect(result.error.cleanupIncomplete).toBe(false);
        await expectRemoved(bridge.runtime());
      }
    } finally {
      releaseGroup = true;
      await tracer.close();
      supervisor.dispose();
    }
  });
});

describe("LLDB cleanup without a validated completed trace", () => {
  it.each(["missing", "invalid"] as const)(
    "keeps journal-only fallback when the completed result is %s",
    async (resultKind) => {
      const bridge = fakeBridge({
        journal: EVENT_JOURNAL,
        stdout: "abc",
        stderr: "",
        result:
          resultKind === "invalid"
            ? { status: "traced", outcome: "exited" }
            : undefined,
        exit: { targetLaunched: true },
      });
      const { tracer } = bridge;
      const result = await tracer.trace(request);
      if (result.ok) throw new Error("expected cleanup failure");
      expect(result.error).toBeInstanceOf(ProviderCleanupError);
      expect(result.error.cleanupIncomplete).toBe(true);
      const partial = nativeCallPartialObservationSchema.parse(
        result.error.partialObservation,
      );
      expect(partial.coverage.reason).toBe("cleanup-failure");
      expect(partial.events).toEqual([EVENT]);
      expect(partial.process.stdout).toEqual({
        text: "abc",
        bytes: 3,
        truncated: true,
        complete: false,
      });
      expect(partial.process.outcome).toBeUndefined();
      expect(partial.process.exit_status).toBeUndefined();
      expect(partial.process.terminated).toBeUndefined();
      expect(partial.process.elapsed_ms).toBeUndefined();
      expect(partial.target.launch_identity).toBeUndefined();
      expect(partial.breakpoints).toBeUndefined();
      expect(partial.debugger.version).toBeNull();
      expect(partial.limitations).toContain(
        "Captured output byte counts are observed lower bounds because LLDB did not report final stream counters.",
      );
      expect((await tracer.close()).ok).toBe(false);
    },
  );
});

describe("LLDB failure retention through the production tracer", () => {
  it("treats an invalid UTF-8 tracer result as unavailable and retains journal facts", async () => {
    const bridge = fakeBridge({
      journal: EVENT_JOURNAL,
      result: Buffer.concat([
        Buffer.from('{"status":"tracer-error","error":"before'),
        Buffer.from([0xff]),
        Buffer.from('after"}'),
      ]),
      exit: { exitCode: 1, output: "invalid UTF-8 tracer result" },
    });
    const { tracer } = bridge;

    const result = await tracer.trace(request);

    if (result.ok) throw new Error("Expected unavailable tracer result");
    expect(result.error).toMatchObject({
      _tag: "ProviderAdapterError",
      diagnostics: { reason: "LLDB exited without a usable tracer result" },
      partialObservation: { events: [EVENT] },
    });
    expect(result.error.cause).toMatchObject({
      code: "ERR_ENCODING_INVALID_ENCODED_DATA",
    });
    expect(result.error.secondaryFailures).toHaveLength(1);
    expect(result.error.secondaryFailures[0]?.cause).toBeInstanceOf(
      AggregateError,
    );
    await expectRemoved(bridge.runtime());
  });

  it("waits for an active trace before client close removes its runtime root", async () => {
    const launchGate = createDeferred<void>();
    const launchStarted = createDeferred<void>();
    const { tracer } = fakeBridge(async () => {
      launchStarted.resolve();
      await launchGate.promise;
      return { journal: EVENT_JOURNAL, stdout: "captured prefix" };
    });
    const client = new NativeMacOSProvider(
      {},
      new NativeFixtureRunner(),
      "darwin",
      () => tracer,
    ).createClient(nativeMachoTarget(request.executable));
    const tracePromise = tracer.trace(request);
    await launchStarted.promise;
    let closeFinished = false;
    const closePromise = client.close().then((result) => {
      closeFinished = true;
      return result;
    });
    await Promise.resolve();
    expect(closeFinished).toBe(false);
    launchGate.resolve();
    const [trace, close] = await Promise.all([tracePromise, closePromise]);
    expect(close.ok).toBe(true);
    if (trace.ok) throw new Error("expected missing LLDB result");
    expect(trace.error.partialObservation).toMatchObject({
      events: [EVENT],
      process: { stdout: { text: "captured prefix", complete: false } },
    });
  });

  it("names the missing LLDB requirement instead of asking for another target", async () => {
    const tracer = new LldbCallTracer(
      {},
      () => Promise.reject(new Error("LLDB must not launch")),
      async (tool) => err(new NativeCommandFailure(tool, "unavailable")),
    );
    const result = await tracer.trace(request);
    if (result.ok) throw new Error("expected an unavailable LLDB");
    expect(projectAnalysisError(result.error)).toMatchObject({
      code: "capability_unavailable",
      message: "LLDB from Xcode or the Command Line Tools is not available",
    });
  });

  it("preserves cancellation and journal/output evidence after runtime cleanup", async () => {
    const { tracer, runtime } = fakeBridge({
      journal: EVENT_JOURNAL,
      stdout: "captured prefix",
      exit: CANCELLED_EXIT,
    });
    const result = await tracer.trace(request);
    await expectRemoved(runtime());
    if (result.ok) throw new Error("expected cancellation");
    expect(result.error).toBeInstanceOf(AnalysisCancelledError);
    expect(result.error.partialObservation).toMatchObject({
      coverage: { status: "partial", reason: "cancelled" },
      events: [EVENT],
      process: { stdout: { text: "captured prefix", complete: false } },
      target: {
        arguments: ["--fixture"],
        environment: { CASE: "retained" },
        working_directory: null,
      },
    });
  });

  it("preserves bridge integrity failure type when process-group cleanup also fails", async () => {
    const { tracer, runtime } = fakeBridge({
      journal: EVENT_JOURNAL,
      stdout: "captured prefix",
      result: {
        status: "target-integrity-error",
        error: "launched target digest changed",
      },
      exit: {
        exitCode: 1,
        cleanupFailure: "LLDB process-group cleanup could not be verified",
      },
    });
    const result = await tracer.trace(request);
    await access(runtime());
    if (result.ok) throw new Error("expected integrity failure");
    expect(result.error).toBeInstanceOf(EvidenceIntegrityError);
    expect(result.error.partialObservation).toMatchObject({
      coverage: { status: "partial", reason: "cleanup-failure" },
      events: [EVENT],
      process: { stdout: { text: "captured prefix", complete: false } },
    });
    expect(projectAnalysisError(result.error)).toMatchObject({
      code: "cleanup_incomplete",
      details: { execution_failure: "evidence_integrity_mismatch" },
    });
  });
});

const spyOnStop = (
  onStop: (
    supervisor: ProviderProcessSupervisor,
    stop: () => Promise<ProviderProcessStopResult>,
  ) => Promise<ProviderProcessStopResult>,
) => {
  const original = ProviderProcessSupervisor.prototype.stop;
  const spy = vi
    .spyOn(ProviderProcessSupervisor.prototype, "stop")
    .mockImplementation(function (this: ProviderProcessSupervisor, options) {
      return onStop(this, () => original.call(this, options));
    });
  onTestFinished(() => spy.mockRestore());
};

const afterOutputWait = (
  onWait: (supervisor: ProviderProcessSupervisor, closed: boolean) => void,
) => {
  const original = ProviderProcessSupervisor.prototype.waitForOutputClose;
  const spy = vi
    .spyOn(ProviderProcessSupervisor.prototype, "waitForOutputClose")
    .mockImplementation(async function (
      this: ProviderProcessSupervisor,
      ...options
    ) {
      const closed = await original.apply(this, options);
      onWait(this, closed);
      return closed;
    });
  onTestFinished(() => spy.mockRestore());
};

const elapseDeadlineWhen = (elapsed: () => boolean) => {
  const spy = vi
    .spyOn(ProviderStartupDeadline.prototype, "interruption", "get")
    .mockImplementation(() => (elapsed() ? "timeout" : undefined));
  onTestFinished(() => spy.mockRestore());
};

type BridgeFile =
  | "observation_path"
  | "pid_path"
  | "result_path"
  | "stderr_capture_path"
  | "stdout_capture_path";

const physicalTracer = async (
  files: Partial<Record<BridgeFile, string>>,
  { exitCode = 0, holdOutputOpen = false } = {},
) => {
  const executable = join(
    await createTestTempDirectory("rea-fake-lldb-"),
    "fake-lldb",
  );
  await writeFile(
    executable,
    `#!${process.execPath}
const fs = require("node:fs");
const command = process.argv.at(-1);
if (!command?.startsWith("rea_trace ")) process.exit(91);
const config = JSON.parse(fs.readFileSync(command.slice("rea_trace ".length), "utf8"));
const finish = () => {
  for (const [name, text] of Object.entries(${JSON.stringify(files)}))
    fs.writeFileSync(config[name], text);
  process.exit(${exitCode});
};
if (${holdOutputOpen}) {
  const child = require("node:child_process").spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { stdio: ["ignore", "inherit", "inherit"] });
  child.once("error", () => process.exit(92));
  child.once("spawn", finish);
} else finish();
`,
    { mode: 0o700 },
  );
  const tracer = new LldbCallTracer({}, undefined, async () =>
    ok(nativeResolvedToolFixture(executable, "c".repeat(64))),
  );
  onTestFinished(async () => {
    await tracer.close();
  });
  return tracer;
};

const unloadableTarget = {
  result_path: JSON.stringify({
    status: "target-error",
    error: "fixture physical bridge failure",
    target_process_created: false,
  }),
};
const expectUnloadableTarget = (
  result: Awaited<ReturnType<LldbCallTracer["trace"]>>,
  stopped: ProviderProcessStopResult | undefined,
) => {
  expect(stopped?.status).toMatch(
    /^(already-exited|verified-cleanup|terminated|killed)$/u,
  );
  if (result.ok) throw new Error("Expected the bridge target error");
  expect(result.error).toBeInstanceOf(AnalysisCapabilityUnavailableError);
  expect(result.error).toMatchObject({
    reason: "lldb-target-unloadable: fixture physical bridge failure",
    cleanupIncomplete: false,
    cleanupResources: [],
    partialObservation: {
      coverage: { status: "partial", reason: "tracer-failure" },
      process: { pid: null },
    },
  });
  expect(result.error.cleanup).toBeUndefined();
};

describe.skipIf(process.platform === "win32")(
  "LLDB bridge failure published before an interruption",
  () => {
    it.each(["caller cancellation", "deadline timeout"] as const)(
      "keeps the failure when %s arrives during successful process cleanup",
      async (interruption) => {
        const cancels = interruption === "caller cancellation";
        const tracer = await physicalTracer(unloadableTarget, { exitCode: 17 });
        const controller = new AbortController();
        let stopping = false;
        if (!cancels) elapseDeadlineWhen(() => stopping);
        let exit: ReturnType<ProviderProcessSupervisor["observedExit"]>;
        let stopped: ProviderProcessStopResult | undefined;
        spyOnStop(async (supervisor, stop) => {
          exit = supervisor.observedExit();
          stopping = true;
          if (cancels)
            controller.abort(new Error("abort during final cleanup"));
          stopped = await stop();
          return stopped;
        });

        const result = await tracer.trace(request, controller.signal);

        expect(exit).toEqual({ code: 17, signal: null });
        expectUnloadableTarget(result, stopped);
      },
    );

    it.each([
      ["inherited output is still open", true],
      ["output has closed", false],
    ] as const)(
      "keeps a nonzero leader exit when cancellation follows it and %s",
      async (_name, holdOutputOpen) => {
        const tracer = await physicalTracer(unloadableTarget, {
          exitCode: 17,
          holdOutputOpen,
        });
        const controller = new AbortController();
        let stopped: ProviderProcessStopResult | undefined;
        let stopping = false;
        spyOnStop(async (_supervisor, stop) => {
          stopping = true;
          stopped = await stop();
          return stopped;
        });
        afterOutputWait((supervisor, closed) => {
          if (
            closed !== holdOutputOpen &&
            !stopping &&
            supervisor.observedExit()?.code === 17
          )
            controller.abort(new Error("abort after leader exit"));
        });

        const result = await tracer.trace(request, controller.signal);

        expect(controller.signal.aborted).toBe(true);
        expectUnloadableTarget(result, stopped);
      },
    );
  },
);

const publishedResults = {
  "no target created": unloadableTarget.result_path,
  "target exit observed": JSON.stringify({
    status: "launch-error",
    error: "fixture launch failure after exit",
    target_process_created: true,
    target_process_exit_observed: true,
  }),
  "target created": JSON.stringify({
    status: "target-integrity-error",
    error: "fixture post-launch integrity failure",
    target_process_created: true,
  }),
  "truncated result": `{"status":"target-error","error":null,"target_process_created":false`,
} as const;
type Published = keyof typeof publishedResults;
const provesTargetGone = (published: Published) =>
  published === "no target created" || published === "target exit observed";

const interruptedAfterLeaderExit = async (
  published: Published,
  interruption: "caller cancellation" | "deadline timeout",
) => {
  const tracer = await physicalTracer(
    { result_path: publishedResults[published] },
    { holdOutputOpen: true },
  );
  const controller = new AbortController();
  let interrupted = false;
  if (interruption === "deadline timeout")
    elapseDeadlineWhen(() => interrupted);
  afterOutputWait((supervisor, closed) => {
    if (closed || interrupted || supervisor.observedExit()?.code !== 0) return;
    interrupted = true;
    if (interruption === "caller cancellation")
      controller.abort(new Error("abort before result readback"));
  });
  const result = await tracer.trace(request, controller.signal);
  expect(interrupted).toBe(true);
  if (result.ok) throw new Error("Expected an interrupted trace");
  const { error } = result;
  const retainedRoot = error.cleanupResources.find((resource) =>
    resource.includes("rea-lldb-"),
  );
  onTestFinished(async () => {
    if (retainedRoot !== undefined)
      await rm(retainedRoot, { recursive: true, force: true });
  });
  return { tracer, error, retainedRoot };
};

describe.skipIf(process.platform === "win32")(
  "LLDB target proof published before interruption",
  () => {
    const cases = (
      ["caller cancellation", "deadline timeout"] as const
    ).flatMap((interruption) =>
      (Object.keys(publishedResults) as Published[]).map((published) => ({
        interruption,
        published,
      })),
    );
    it.each(cases)(
      "keeps the bridge's $published fact when $interruption arrives after LLDB exit and before result readback",
      async ({ interruption, published }) => {
        const { tracer, error } = await interruptedAfterLeaderExit(
          published,
          interruption,
        );
        const cancelled = interruption === "caller cancellation";
        expect(error).toBeInstanceOf(
          cancelled ? AnalysisCancelledError : AnalysisTimeoutError,
        );
        expect(error.partialObservation).toMatchObject({
          coverage: { reason: cancelled ? "cancelled" : "timeout" },
        });
        if (provesTargetGone(published)) {
          expect(error.cleanupIncomplete).toBe(false);
          expect(error.cleanupResources).toEqual([]);
          expect((await tracer.close()).ok).toBe(true);
          return;
        }
        expect(error.cleanupIncomplete).toBe(true);
        expect(error.cleanupResources).toContain("native-target:unknown");
        expect(error.cleanupResources).not.toContain("lldb-process-group");
        const close = await tracer.close();
        if (close.ok) throw new Error("Expected retained target cleanup");
        expect(close.error.cleanupResources).toContain("native-target:unknown");
      },
    );

    it.each(["no target created", "target created"] as const)(
      "reads the published %s fact when cleanup retry releases interrupted LLDB",
      async (published) => {
        let stops = 0;
        spyOnStop(async (_supervisor, stop) => {
          stops += 1;
          return stops === 1
            ? { status: "incomplete", reason: "fixture held LLDB cleanup" }
            : stop();
        });
        const { tracer, error, retainedRoot } =
          await interruptedAfterLeaderExit(published, "caller cancellation");
        expect(error).toBeInstanceOf(AnalysisCancelledError);
        expect(error.cleanupIncomplete).toBe(true);
        expect(error.cleanupResources).toEqual(
          expect.arrayContaining([
            "lldb-process-group",
            "native-target:unknown",
          ]),
        );
        expect(retainedRoot).toBeDefined();

        const close = await tracer.close();
        expect(stops).toBe(2);
        if (published === "no target created") {
          expect(close.ok).toBe(true);
          expect(error.cleanupIncomplete).toBe(false);
          await expectRemoved(retainedRoot);
          return;
        }
        if (close.ok) throw new Error("Expected retained target cleanup");
        expect(close.error.cleanupResources).toContain("native-target:unknown");
        expect(close.error.cleanupResources).not.toContain(
          "lldb-process-group",
        );
      },
    );
  },
);

const exitedTargetPid = async () => {
  const child = spawn(process.execPath, ["-e", ""]);
  await once(child, "close");
  if (child.pid === undefined) throw new Error("fixture target did not start");
  return child.pid;
};

it.skipIf(process.platform === "win32").each([false, true])(
  "retains completed trace facts after LLDB output closes (cancelled=%s)",
  async (abort) => {
    const completed = {
      ...successfulTracerOutput,
      pid: await exitedTargetPid(),
      target_output: {
        ...successfulTracerOutput.target_output,
        stdout_bytes: 2,
      },
    };
    const tracer = await physicalTracer({
      pid_path: String(completed.pid),
      stdout_capture_path: "ok",
      stderr_capture_path: "",
      observation_path: EVENT_JOURNAL,
      result_path: JSON.stringify(completed),
    });
    const controller = new AbortController();
    const reason = { requested: "stop after completed output closure" };
    afterOutputWait((supervisor, closed) => {
      if (abort && closed && supervisor.observedExit()?.code === 0)
        controller.abort(reason);
    });
    const result = await tracer.trace(request, controller.signal);
    expect(controller.signal.aborted).toBe(abort);
    if (abort) {
      if (result.ok) throw new Error("Expected a cancelled trace");
      expect(result.error).toBeInstanceOf(AnalysisCancelledError);
      expect(result.error.cause).toBe(reason);
      expect(result.error.cleanupIncomplete).toBe(false);
      expect(
        nativeCallPartialObservationSchema.parse(
          result.error.partialObservation,
        ),
      ).toMatchObject({
        coverage: { status: "partial", reason: "cancelled" },
        debugger: { version: completed.version },
        process: {
          pid: completed.pid,
          outcome: "exited",
          exit_status: 0,
          terminated: true,
          elapsed_ms: 1,
          stdout: { text: "ok", bytes: 2, complete: true },
        },
        target: { launch_identity: completed.target_identity },
        breakpoints: [{ index: 0, location_count: 1 }],
        events: [EVENT],
      });
    } else {
      if (!result.ok) throw result.error;
      expect(result.value.run).toMatchObject(completed);
      expect(result.value.stdout).toMatchObject({
        text: "ok",
        bytes: 2,
        complete: true,
      });
    }
    expect((await tracer.close()).ok).toBe(true);
  },
);

describe("LLDB work budget at exit selection", () => {
  it("converts an exit selected after the work budget to a timeout", async () => {
    const bridge = fakeBridge({
      journal: EVENT_JOURNAL,
      stdout: "",
      stderr: "",
      result: successfulTracerOutput,
      exit: { overran: true },
    });
    const { tracer } = bridge;

    const result = await tracer.trace(request);
    if (result.ok) throw new Error("Expected the overrun to be a timeout");
    expect(result.error).toBeInstanceOf(AnalysisTimeoutError);
    if (!(result.error instanceof AnalysisTimeoutError)) return;
    expect(result.error.timeoutMs).toBeGreaterThan(request.input.duration_ms);
    expect(result.error.cleanup).toBeUndefined();
    expect(result.error.cleanupIncomplete).toBe(false);
    expect(result.error.partialObservation).toMatchObject({
      coverage: { status: "partial", reason: "timeout" },
      process: {
        outcome: "exited",
        exit_status: 0,
        terminated: true,
      },
      events: [EVENT],
    });
    await expectRemoved(bridge.runtime());
  });
});

describe("LLDB work budget elapsing during process cleanup", () => {
  it
    .skipIf(process.platform === "win32")
    .each(["confirmed", "unconfirmed"] as const)(
    "keeps the completed trace when the budget elapses during %s process cleanup",
    async (cleanup) => {
      const tracer = await physicalTracer({
        pid_path: String(await exitedTargetPid()),
        observation_path: EVENT_JOURNAL,
        stdout_capture_path: "",
        stderr_capture_path: "",
        result_path: JSON.stringify(successfulTracerOutput),
      });
      let stopping = false;
      elapseDeadlineWhen(() => stopping);
      spyOnStop(async (_supervisor, stop) => {
        stopping = true;
        const stopped = await stop();
        return cleanup === "confirmed"
          ? stopped
          : { status: "incomplete", reason: "fixture cleanup unconfirmed" };
      });
      const result = await tracer.trace(request);

      expect(stopping).toBe(true);
      if (cleanup === "confirmed") {
        if (!result.ok) throw result.error;
        expect(result.value.run).toMatchObject({ status: "traced" });
        return;
      }
      if (result.ok) throw new Error("Expected unconfirmed cleanup");
      expect(result.error).not.toBeInstanceOf(AnalysisTimeoutError);
      expect(result.error.cleanupIncomplete).toBe(true);
      expect(result.error.cleanupResources).toContain("lldb-process-group");
      expect(projectAnalysisError(result.error)).toMatchObject({
        code: "cleanup_incomplete",
      });
      expect(result.error.partialObservation).toMatchObject({
        coverage: { status: "partial", reason: "cleanup-failure" },
        events: [EVENT],
      });
    },
  );
});

describe("LLDB pre-target phase proof", () => {
  it("releases an invalid-process launch failure and permits the next complete observation", async () => {
    const bridge = fakeBridge((launches) => ({
      journal: "",
      stdout: "",
      stderr: "",
      result:
        launches === 1
          ? {
              status: "launch-error",
              error: "No such file or directory: fixture/absent",
              target_process_created: false,
            }
          : successfulTracerOutput,
      exit: launches === 1 ? { exitCode: 1, targetLaunched: true } : undefined,
    }));
    const { tracer } = bridge;
    const rejected = await tracer.trace(request);
    if (rejected.ok) throw new Error("Expected launch refusal");
    expect(projectAnalysisError(rejected.error)).toMatchObject({
      code: "capability_unavailable",
      details: {
        reason: "launch-failed: No such file or directory: fixture/absent",
      },
    });
    expect(rejected.error.cleanupIncomplete).toBe(false);
    expect(rejected.error.cleanupResources).toEqual([]);
    await expectRemoved(bridge.runtime(0));
    const completed = await tracer.trace(request);
    if (!completed.ok) throw completed.error;
    expect(completed.value.run).toMatchObject(successfulTracerOutput);
    expect(bridge.launches()).toBe(2);
    await expectRemoved(bridge.runtime(1));
    expect((await tracer.close()).ok).toBe(true);
  });

  it("releases a proven pre-target integrity rejection and allows tracer reuse", async () => {
    const bridge = fakeBridge((launches) => ({
      journal: "",
      stdout: "",
      result:
        launches === 1
          ? {
              status: "target-integrity-error",
              error:
                "selected executable digest changed before LLDB target creation",
              target_process_created: false,
            }
          : {
              status: "target-error",
              error: "second launch reached the bridge",
            },
      exit: { targetLaunched: launches === 1, exitCode: 1 },
    }));
    const { tracer } = bridge;

    const rejected = await tracer.trace(request);
    if (rejected.ok) throw new Error("expected pre-target integrity failure");
    expect(rejected.error).toBeInstanceOf(EvidenceIntegrityError);
    expect(projectAnalysisError(rejected.error).code).toBe(
      "evidence_integrity_mismatch",
    );
    await expectRemoved(bridge.runtime());

    const retried = await tracer.trace(request);
    expect(bridge.launches()).toBe(2);
    if (retried.ok) throw new Error("expected the second bridge result");
    expect(retried.error).toMatchObject({
      _tag: "AnalysisCapabilityUnavailableError",
      reason: expect.stringContaining("second launch reached the bridge"),
    });
  });
});

describe("LLDB retains ambiguous target ownership", () => {
  it("releases a launch failure after the bridge proves the process exited", async () => {
    const bridge = fakeBridge({
      result: {
        status: "launch-error",
        error: "attach failed after the launched process exited",
        target_process_created: true,
        target_process_exit_observed: true,
      },
      exit: { targetLaunched: true, exitCode: 1 },
    });
    const { tracer } = bridge;

    const result = await tracer.trace(request);
    if (result.ok) throw new Error("expected LLDB launch failure");
    expect(projectAnalysisError(result.error).code).toBe(
      "capability_unavailable",
    );
    expect(result.error.cleanup).toBeUndefined();
    await expectRemoved(bridge.runtime());
  });

  it("keeps a post-target integrity rejection unresolved when its PID is missing", async () => {
    const bridge = fakeBridge({
      journal: "",
      stdout: "",
      result: {
        status: "target-integrity-error",
        error: "selected executable changed during LLDB launch",
        target_process_created: true,
      },
      exit: { targetLaunched: true, exitCode: 1 },
    });
    const { tracer } = bridge;

    const result = await tracer.trace(request);
    if (result.ok) throw new Error("expected unresolved target identity");
    expect(projectAnalysisError(result.error)).toMatchObject({
      code: "cleanup_incomplete",
      details: {
        resources: expect.arrayContaining(["native-target:unknown"]),
      },
    });
    await access(bridge.runtime());
    const retry = await tracer.trace(request);
    if (retry.ok) throw new Error("expected retained target cleanup");
    expect(projectAnalysisError(retry.error).code).toBe("cleanup_incomplete");
  });

  it("keeps an invalid process after Launch unresolved without producer proof", async () => {
    const bridge = fakeBridge({
      journal: "",
      stdout: "",
      result: {
        status: "launch-error",
        error: "LLDB returned an invalid process after Launch",
      },
      exit: { targetLaunched: true, exitCode: 1 },
    });
    const { tracer } = bridge;

    const result = await tracer.trace(request);
    if (result.ok) throw new Error("expected unresolved launch cleanup");
    expect(projectAnalysisError(result.error)).toMatchObject({
      code: "cleanup_incomplete",
      details: {
        resources: expect.arrayContaining(["native-target:unknown"]),
      },
    });
    await access(bridge.runtime());
    const retry = await tracer.trace(request);
    if (retry.ok) throw new Error("expected retained target cleanup");
    expect(projectAnalysisError(retry.error).code).toBe("cleanup_incomplete");
    expect(bridge.launches()).toBe(1);
  });
});

it("retains journal descriptor cleanup after a cancelled run instead of removing its runtime", async () => {
  let release: (() => Promise<void>) | undefined;
  let restoreRead: (() => void) | undefined;
  let captured: FileHandle | undefined;
  let allowClose = false;
  let configPath: string | undefined;
  let attempts = 0;
  const tracer = new LldbCallTracer(
    {},
    async (_executable, args) => {
      const resolved = await configFromArguments(args);
      configPath = resolved.configPath;
      await writeFile(
        resolved.config.observation_path,
        JSON.stringify({
          kind: "other-stop",
          reason: "controlled journal fact",
        }) + "\n",
      );
      const probe = await open(resolved.config.observation_path, "r");
      const prototype = Object.getPrototypeOf(probe) as FileHandle;
      await probe.close();
      const original = prototype.read;
      const read = vi
        .spyOn(prototype, "read")
        .mockImplementationOnce(async function (
          this: FileHandle,
          ...parameters: Parameters<FileHandle["read"]>
        ) {
          captured = this;
          release = this.close.bind(this);
          this.close = async () => {
            attempts += 1;
            if (!allowClose)
              throw new Error("controlled journal descriptor close failure");
            await release!();
          };
          return Reflect.apply(original, this, parameters);
        });
      restoreRead = () => read.mockRestore();
      return {
        kind: "cancelled",
        targetLaunched: false,
        targetIdentity: undefined,
        cleanupFailure: undefined,
      };
    },
    async () => ok(fakeTool),
  );
  onTestFinished(async () => {
    restoreRead?.();
    allowClose = true;
    await tracer.close();
    await release?.();
  });
  const result = await tracer.trace(request);
  if (result.ok) throw new Error("Expected cancelled controlled run");
  const partial = nativeCallPartialObservationSchema.parse(
    result.error.partialObservation,
  );
  expect(partial.process.other_stops).toEqual(["controlled journal fact"]);
  expect(attempts).toBeGreaterThan(0);
  if (configPath === undefined)
    throw new Error("Expected owned runtime config path");
  const rootRetained = await access(dirname(configPath)).then(
    () => true,
    () => false,
  );
  expect({
    cleanupIncomplete: result.error.cleanupIncomplete,
    rootRetained,
    descriptorStillOpen: captured !== undefined && captured.fd >= 0,
  }).toEqual({
    cleanupIncomplete: true,
    rootRetained: true,
    descriptorStillOpen: true,
  });
  expect((await tracer.close()).ok).toBe(false);
  allowClose = true;
  expect((await tracer.close()).ok).toBe(true);
  expect(result.error.cleanupIncomplete).toBe(false);
  await expect(access(dirname(configPath))).rejects.toMatchObject({
    code: "ENOENT",
  });
});

const writeReadbackFixture = async (
  config: z.infer<typeof configSchema>,
  stdout: string,
  stderr: string,
) => {
  await writeFile(
    config.observation_path,
    JSON.stringify({ kind: "event", event: EVENT }) + "\n",
  );
  await writeFile(config.stdout_capture_path, stdout);
  await writeFile(config.stderr_capture_path, stderr);
  await writeFile(config.pid_path, "12345\n");
  await writeFile(
    config.result_path,
    JSON.stringify({
      ...successfulTracerOutput,
      target_output: {
        ...successfulTracerOutput.target_output,
        stdout_bytes: Buffer.byteLength(stdout),
        stderr_bytes: Buffer.byteLength(stderr),
      },
    }),
  );
};

const readbackPath = (
  config: z.infer<typeof configSchema>,
  selected: "journal" | "stdout" | "stderr" | "result" | "pid",
): string =>
  ({
    journal: config.observation_path,
    stdout: config.stdout_capture_path,
    stderr: config.stderr_capture_path,
    result: config.result_path,
    pid: config.pid_path,
  })[selected];

const controlReadbackDescriptor = async (options: {
  readonly path: string;
  readonly selected: "journal" | "stdout" | "stderr" | "result" | "pid";
  readonly readFails: boolean;
  readonly readFailsAfterPrefix: boolean;
  readonly cancels: boolean;
  readonly controller: AbortController;
  readonly reason: unknown;
  readonly physicalFailure: Error;
}) => {
  const selectedStat = await stat(options.path);
  const probe = await open(options.path, "r");
  const prototype = Object.getPrototypeOf(probe) as FileHandle;
  await probe.close();
  let captured: FileHandle | undefined;
  let originalClose: (() => Promise<void>) | undefined;
  let allowClose = false;
  let partialReadAttempted = false;
  const arm = async (file: FileHandle) => {
    if (captured !== undefined) return;
    const metadata = await file.stat();
    if (metadata.ino !== selectedStat.ino || metadata.dev !== selectedStat.dev)
      return;
    captured = file;
    originalClose = file.close.bind(file);
    file.close = async () => {
      if (!allowClose) {
        if (options.cancels) options.controller.abort(options.reason);
        throw new Error("controlled selected descriptor cleanup failure");
      }
      await originalClose!();
    };
  };
  const readMethod = prototype.read;
  const readFileMethod = prototype.readFile;
  const read = vi.spyOn(prototype, "read").mockImplementation(async function (
    this: FileHandle,
    ...parameters: Parameters<FileHandle["read"]>
  ) {
    await arm(this);
    if (options.readFails && captured === this) throw options.physicalFailure;
    if (options.readFailsAfterPrefix && captured === this) {
      if (partialReadAttempted) throw options.physicalFailure;
      partialReadAttempted = true;
      const [buffer, offset, length, position] = parameters as unknown as [
        Buffer,
        number,
        number,
        number,
      ];
      const prefixLength =
        options.selected === "journal"
          ? Buffer.byteLength(
              JSON.stringify({ kind: "event", event: EVENT }) + "\n",
            )
          : 4;
      return Reflect.apply(readMethod, this, [
        buffer,
        offset,
        Math.min(prefixLength, length),
        position,
      ]);
    }
    return Reflect.apply(readMethod, this, parameters);
  });
  const readFile = vi
    .spyOn(prototype, "readFile")
    .mockImplementation(async function (
      this: FileHandle,
      ...parameters: Parameters<FileHandle["readFile"]>
    ) {
      await arm(this);
      return Reflect.apply(readFileMethod, this, parameters);
    });
  return {
    get captured() {
      return captured;
    },
    allowClose() {
      allowClose = true;
    },
    restore() {
      read.mockRestore();
      readFile.mockRestore();
    },
    closeCaptured() {
      return originalClose?.();
    },
  };
};

interface ReadbackCase {
  readonly selected: "journal" | "stdout" | "stderr" | "result" | "pid";
  readonly readFails: boolean;
  readonly readFailsAfterPrefix?: boolean;
  readonly rootFails: boolean;
  readonly cancels: boolean;
}

const readbackCases: readonly ReadbackCase[] = [
  ...(["journal", "stdout", "stderr", "result", "pid"] as const).map(
    (selected) => ({
      selected,
      readFails: false,
      rootFails: false,
      cancels: false,
    }),
  ),
  {
    selected: "stdout" as const,
    readFails: true,
    readFailsAfterPrefix: false,
    rootFails: false,
    cancels: false,
  },
  {
    selected: "stdout" as const,
    readFails: false,
    readFailsAfterPrefix: true,
    rootFails: false,
    cancels: false,
  },
  {
    selected: "journal" as const,
    readFails: false,
    readFailsAfterPrefix: true,
    rootFails: false,
    cancels: true,
  },
  {
    selected: "stdout" as const,
    readFails: false,
    rootFails: true,
    cancels: false,
  },
  {
    selected: "stdout" as const,
    readFails: false,
    rootFails: false,
    cancels: true,
  },
];
for (const {
  selected,
  readFails,
  readFailsAfterPrefix = false,
  rootFails,
  cancels,
} of readbackCases)
  it(`retains ${selected} readback cleanup and sibling facts (read fails: ${readFails || readFailsAfterPrefix}, root fails: ${rootFails})`, async () => {
    const controller = new AbortController();
    const reason = { caller: "readback-final-close" };
    let launches = 0;
    let runtime: string | undefined;
    let descriptorControl:
      | Awaited<ReturnType<typeof controlReadbackDescriptor>>
      | undefined;
    let restoreRoot: (() => void) | undefined;
    const physicalFailure = new Error("controlled capture read failure");
    const tracer = new LldbCallTracer(
      {},
      async (_executable, args) => {
        launches++;
        const { config } = await configFromArguments(args);
        runtime = dirname(config.result_path);
        await writeReadbackFixture(config, "stdout fact", "stderr fact");
        const journalRow =
          JSON.stringify({ kind: "event", event: EVENT }) + "\n";
        if (selected === "journal" && readFailsAfterPrefix)
          await writeFile(config.observation_path, journalRow + '{"kind":');
        descriptorControl = await controlReadbackDescriptor({
          path: readbackPath(config, selected),
          selected,
          readFails,
          readFailsAfterPrefix,
          cancels,
          controller,
          reason,
          physicalFailure,
        });
        return selected === "journal"
          ? {
              kind: "cancelled",
              targetLaunched: false,
              targetIdentity: undefined,
              cleanupFailure: undefined,
            }
          : {
              kind: "exited",
              targetLaunched: false,
              targetIdentity: undefined,
              cleanupFailure: undefined,
              exitCode: 0,
              output: "",
            };
      },
      async () => ok(fakeTool),
    );
    onTestFinished(async () => {
      descriptorControl?.restore();
      restoreRoot?.();
      descriptorControl?.allowClose();
      await tracer.close();
      await descriptorControl?.closeCaptured();
    });
    const result = await tracer.trace(request, controller.signal);
    if (result.ok) throw new Error("Expected retained readback cleanup");
    expect(result.error.cleanupIncomplete).toBe(true);
    const partial = nativeCallPartialObservationSchema.parse(
      result.error.partialObservation,
    );
    expect(partial.events).toEqual([EVENT]);
    if (selected === "pid") expect(partial.process.pid).toBe(12345);
    if (readFails) {
      expect(partial.process.stdout).toBeNull();
      const primary = result.error.cleanupPrimary;
      if (!(primary?.cause instanceof AggregateError))
        throw new Error("Expected retained capture read failure");
      const frame = primary.cause.errors[0];
      if (!(frame instanceof ArtifactFileCleanupFailure))
        throw new Error("Expected exact file cleanup outcome");
      expect(frame.fileCleanupFailure.outcome).toEqual({
        kind: "failed",
        cause: physicalFailure,
      });
      if (frame.fileCleanupFailure.outcome.kind !== "failed")
        throw new Error("Expected failed physical read");
      expect(frame.fileCleanupFailure.outcome.cause).toBe(physicalFailure);
    } else if (readFailsAfterPrefix && selected === "stdout") {
      expect(partial.process.stdout).toMatchObject({
        text: "stdo",
        truncated: true,
        complete: false,
      });
      const primary = result.error.cleanupPrimary;
      if (!(primary?.cause instanceof AggregateError))
        throw new Error("Expected retained capture read failure");
      expect(primary.cause.errors).toContain(physicalFailure);
    } else if (readFailsAfterPrefix) {
      const primary = result.error.cleanupPrimary ?? result.error;
      expect(primary.cause).toBe(reason);
      expect(primary.secondaryFailures).toHaveLength(1);
      expect(primary.secondaryFailures[0]?.cause).toBe(physicalFailure);
    } else expect(partial.process.stdout?.text).toBe("stdout fact");
    expect(partial.process.stderr?.text).toBe("stderr fact");
    expect(descriptorControl?.captured?.fd).toBeGreaterThanOrEqual(0);
    if (runtime === undefined) throw new Error("Missing owned runtime");
    await expect(access(runtime)).resolves.toBeUndefined();
    const replacement = await tracer.trace(request);
    expect(replacement.ok).toBe(false);
    expect(launches).toBe(1);
    descriptorControl?.allowClose();
    if (rootFails) {
      const close = vi
        .spyOn(PrivateRuntimeRoot.prototype, "close")
        .mockRejectedValueOnce(new Error("controlled parent cleanup failure"));
      restoreRoot = () => close.mockRestore();
      const rootRetry = await tracer.close();
      expect(rootRetry.ok).toBe(false);
      expect(descriptorControl?.captured?.fd).toBe(-1);
      expect(result.error.cleanupIncomplete).toBe(true);
      expect(result.error.cleanupResources).toEqual([runtime]);
      expect((await tracer.close()).ok).toBe(true);
      if (!rootRetry.ok) expect(rootRetry.error.cleanupIncomplete).toBe(false);
    } else expect((await tracer.close()).ok).toBe(true);
    expect(result.error.cleanupIncomplete).toBe(false);
    if (cancels)
      expect(resolvedAnalysisError(result.error)).toMatchObject({
        _tag: "AnalysisCancelledError",
        cause: reason,
      });
    expect(result.error.cleanupResources).toEqual([]);
    if (!replacement.ok)
      expect(replacement.error.cleanupIncomplete).toBe(false);
    await expect(access(runtime)).rejects.toMatchObject({ code: "ENOENT" });
  });
