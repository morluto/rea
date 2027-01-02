import { createDeferred } from "../../tests/fixtures/deferred.js";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { expectCancellationDuringRetry } from "../../tests/fixtures/descriptorCloseFailure.js";
import { closedAfterTest } from "../../tests/support/closedAfterTest.js";
import { phaseGate } from "../../tests/support/lifecycleHarness.js";
import {
  expectResultError,
  expectResultValue,
} from "../../tests/support/expectResultValue.js";
import {
  windowsObservationAuthority as authorityWith,
  windowsAuthorityWithBrokenStdin,
  windowsObservationPeTarget,
} from "../../tests/fixtures/windowsNativeObservation.js";

import { currentRouteCapability } from "../application/binary/BinarySessionStatus.js";
import {
  AnalysisCancelledError,
  AnalysisCapabilityUnavailableError,
  AnalysisInputError,
  AnalysisResourceConstraintError,
} from "../domain/analysisErrorCore.js";
import { projectAnalysisError } from "../domain/analysisErrorProjection.js";
import type { BinaryTarget } from "../domain/binaryTargetTypes.js";
import { classifyWindowsModule } from "../domain/native/windowsProcessSampling.js";
import { ProviderCleanupError } from "../domain/providerCleanupError.js";
import { ExecFileOutputCancelledError } from "../process/ExecFileOutput.js";
import {
  createWindowsProcessSampleRuntime,
  type OwnedWindowsProcessSampleWorker,
  type WindowsProcessSampleWorkerLauncher,
} from "./NativeWindowsProcessSampleRuntime.js";
import { NativeWindowsProvider } from "./NativeWindowsProvider.js";
import { nativeWindowsCapabilities } from "./NativeWindowsProviderMetadata.js";
import {
  sampleWindowsProcess,
  type NativeWindowsProcessSampleSnapshot,
} from "./WindowsProcessSampling.js";

const peTarget = windowsObservationPeTarget("c".repeat(64));

const machOTarget: BinaryTarget = {
  path: "/Applications/Demo.app/Contents/MacOS/Demo",
  sha256: "a".repeat(64),
  kind: "executable",
  format: "mach-o",
  architecture: "arm64",
  availableArchitectures: ["arm64"],
};

const DEMO_MODULE = {
  path: "C:\\Program Files\\Demo\\Demo.exe",
  base_address: "0x140000000",
  size_bytes: 4_194_304,
};
const NTDLL_MODULE = {
  path: "C:\\Windows\\System32\\ntdll.dll",
  base_address: "0x7ff900000000",
  size_bytes: 2_097_152,
};
const libraryModule = (path: string, base_address: string) => ({
  path,
  base_address,
  size_bytes: 65_536,
});
const NO_MODULES = {
  modules_available: false,
  total_modules: null,
  modules: [],
};

const makeSnapshot = (
  overrides: Partial<NativeWindowsProcessSampleSnapshot> = {},
): NativeWindowsProcessSampleSnapshot => ({
  pid: 4242,
  executable: peTarget.path,
  launch_time: 1700000100.25,
  mapped_nt_path: "\\Device\\HarddiskVolume3\\Program Files\\Demo\\Demo.exe",
  windows_directory: "C:\\Windows",
  memory: {
    private_usage_bytes: 50_000_000,
    working_set_bytes: 60_000_000,
    peak_working_set_bytes: 70_000_000,
    pagefile_usage_bytes: 50_000_000,
    page_fault_count: 1000,
  },
  cpu: {
    kernel_time_ms: 100,
    user_time_ms: 200,
  },
  handle_count: 250,
  gdi_object_count: 35,
  user_object_count: 22,
  total_threads: 12,
  threads_truncated: false,
  threads: [
    {
      tid: 100,
      creation_time: 1700000100.25,
      kernel_time_ms: 40,
      user_time_ms: 80,
      name: "MainUI",
    },
    {
      tid: 200,
      creation_time: 1700000101.0,
      kernel_time_ms: 10,
      user_time_ms: 20,
      name: "WorkerPool",
    },
  ],
  modules_available: true,
  total_modules: 3,
  modules_truncated: false,
  modules: [
    DEMO_MODULE,
    NTDLL_MODULE,
    libraryModule("C:\\Program Files\\ThirdParty\\hook.dll", "0x7ff800000000"),
  ],
  process_exited: false,
  truncated: false,
  gaps: [],
  ...overrides,
});

const memoryOf = (
  privateBytes: number,
  workingSet: number,
  peakWorkingSet = workingSet,
) => ({
  private_usage_bytes: privateBytes,
  working_set_bytes: workingSet,
  peak_working_set_bytes: peakWorkingSet,
  pagefile_usage_bytes: privateBytes,
  page_fault_count: 1000,
});

type SampleOptions = NonNullable<Parameters<typeof sampleWindowsProcess>[2]>;
type Probe = NonNullable<SampleOptions["probe"]>;
type Reply =
  | Partial<NativeWindowsProcessSampleSnapshot>
  | {
      readonly ok: false;
      readonly code: string;
      readonly message: string;
    };

const HEALTHY: Reply = {};

const sample = (
  replies: readonly Reply[] | ((call: number, clock: Clock) => Reply),
  input: Readonly<Record<string, unknown>> = {},
  options: (clock: Clock) => Partial<SampleOptions> = () => ({}),
) => {
  const clock: Clock = { now: 0, requests: [] };
  return sampleWindowsProcess(
    peTarget,
    { pid: 4242, duration_ms: 500, interval_ms: 250, ...input },
    {
      platform: "win32",
      now: () => clock.now,
      sleep: async (ms) => {
        clock.now += ms;
      },
      probe: async (request) => {
        clock.requests.push(request);
        const call = clock.requests.length;
        const reply: Reply | undefined =
          typeof replies === "function"
            ? replies(call, clock)
            : replies[call - 1];
        if (reply === undefined) throw new Error("unexpected extra probe");
        return "ok" in reply
          ? reply
          : { ok: true, result: makeSnapshot(reply) };
      },
      ...options(clock),
    },
  );
};

interface Clock {
  now: number;
  readonly requests: Parameters<Probe>[0][];
}

const samplingAuthority = () =>
  authorityWith({ processSample: true, protocolStdin: true });

const workerClient = (
  worker: Partial<OwnedWindowsProcessSampleWorker>,
  authority = samplingAuthority(),
) =>
  closedAfterTest(
    new NativeWindowsProvider(
      {},
      "win32",
      () => authority,
      () => ({
        resourceId: "windows-process-sample-worker:2001",
        request: async () =>
          JSON.stringify({ ok: true, result: makeSnapshot() }),
        cleanup: async () => ({ cleaned: true, signaled: false }),
        ...worker,
      }),
    ).createClient(peTarget),
  );

const ONE_SAMPLE = { pid: 4242, duration_ms: 0 };

describe("Windows read-only process sampling", () => {
  it("classifies Windows modules deterministically across prefixes and casing", () => {
    expect(
      classifyWindowsModule(
        "\\\\?\\c:\\windows\\system32\\kernel32.dll",
        peTarget.path,
        "C:\\Windows",
      ),
    ).toBe("system");
    expect(
      classifyWindowsModule(
        "C:\\WindowsExtra\\plugin.dll",
        peTarget.path,
        "C:\\Windows",
      ),
    ).toBe("third-party");
    expect(
      classifyWindowsModule(
        "C:\\Program Files\\Demo\\plugins\\engine.dll",
        peTarget.path,
        "C:\\Windows",
      ),
    ).toBe("target-directory");
    expect(
      classifyWindowsModule(
        "C:\\ProgramData\\AV\\inject.dll",
        peTarget.path,
        "C:\\Windows",
      ),
    ).toBe("third-party");
    expect(classifyWindowsModule("", peTarget.path, "C:\\Windows")).toBe(
      "unknown",
    );
    expect(classifyWindowsModule(null, peTarget.path, "C:\\Windows")).toBe(
      "unknown",
    );
  });

  it("aggregates memory settle, thread-pool recession, per-thread CPU deltas, and module load/unload diffs", async () => {
    const reusedTid = 200;
    const mainThread = (kernel_time_ms: number, user_time_ms: number) => ({
      tid: 100,
      creation_time: 1700000100.25,
      kernel_time_ms,
      user_time_ms,
      name: "MainUI",
    });
    const value = expectResultValue(
      await sample([
        {
          memory: memoryOf(40_000_000, 55_000_000, 80_000_000),
          cpu: { kernel_time_ms: 100, user_time_ms: 200 },
          handle_count: 200,
          gdi_object_count: 30,
          user_object_count: 20,
          total_threads: 10,
        },
        {
          memory: memoryOf(120_000_000, 130_000_000, 135_000_000),
          cpu: { kernel_time_ms: 120, user_time_ms: 280 },
          handle_count: 240,
          gdi_object_count: 34,
          user_object_count: 24,
          total_threads: 25,
          threads: [
            mainThread(50, 140),
            {
              tid: reusedTid,
              creation_time: 1700000101.0,
              kernel_time_ms: 15,
              user_time_ms: 35,
              name: "WorkerPool",
            },
          ],
          ...NO_MODULES,
        },
        {
          memory: memoryOf(60_000_000, 70_000_000, 135_000_000),
          cpu: { kernel_time_ms: 130, user_time_ms: 320 },
          handle_count: 210,
          gdi_object_count: 31,
          user_object_count: 21,
          total_threads: 14,
          threads: [
            mainThread(55, 165),
            {
              tid: reusedTid,
              creation_time: 1700000200.0,
              kernel_time_ms: 1,
              user_time_ms: 2,
              name: "FreshWorker",
            },
          ],
          total_modules: 3,
          modules: [
            DEMO_MODULE,
            NTDLL_MODULE,
            libraryModule(
              "C:\\Program Files\\ShellExt\\ext.dll",
              "0x7ff810000000",
            ),
          ],
        },
      ]),
    );
    expect(value.coverage).toBe("complete");
    expect(value.sampling).toMatchObject({ sample_count: 3, elapsed_ms: 500 });
    expect(value.memory_summary).toMatchObject({
      initial_private_bytes: 40_000_000,
      peak_private_bytes: 120_000_000,
      final_private_bytes: 60_000_000,
      private_delta_bytes: 20_000_000,
      private_receded_from_peak_bytes: 60_000_000,
      peak_reported_working_set_bytes: 135_000_000,
    });
    expect(value.cpu_summary).toMatchObject({
      kernel_delta_ms: 30,
      user_delta_ms: 120,
      total_cpu_delta_ms: 150,
      average_cpu_percent: 30,
    });
    expect(value.resource_summary).toMatchObject({
      initial_threads: 10,
      peak_threads: 25,
      final_threads: 14,
      threads_delta: 4,
      threads_receded_from_peak: 11,
      handles_delta: 10,
      gdi_objects_delta: 1,
      user_objects_delta: 1,
    });
    expect(value.threads.items).toHaveLength(3);
    expect(value.threads.items[0]).toMatchObject({
      tid: 100,
      name: "MainUI",
      kernel_delta_ms: 15,
      user_delta_ms: 85,
      total_cpu_delta_ms: 100,
      cpu_percent: 20,
      alive_at_end: true,
    });
    expect(value.modules.loaded_during_sampling).toEqual([
      expect.objectContaining({
        path: "C:\\Program Files\\ShellExt\\ext.dll",
        classification: "third-party",
      }),
    ]);
    expect(value.modules.unloaded_during_sampling).toEqual([
      expect.objectContaining({
        path: "C:\\Program Files\\ThirdParty\\hook.dll",
        classification: "third-party",
      }),
    ]);
    expect(value.modules.third_party_count).toBe(1);
  });

  it("keeps endpoint summaries null when initial or final counter readings are missing", async () => {
    const value = expectResultValue(
      await sample([
        {
          memory: memoryOf(100, 120),
          cpu: { kernel_time_ms: 10, user_time_ms: 20 },
          handle_count: 50,
          total_threads: 5,
        },
        {
          memory: memoryOf(200, 220),
          cpu: { kernel_time_ms: 20, user_time_ms: 40 },
          handle_count: 60,
          total_threads: 8,
          ...NO_MODULES,
        },
        {
          memory: null,
          cpu: null,
          handle_count: null,
          total_threads: null,
          gaps: ["Counter read unavailable on final sample"],
        },
      ]),
    );
    expect(value.memory_summary).toMatchObject({
      initial_private_bytes: 100,
      peak_private_bytes: 200,
      final_private_bytes: null,
      private_delta_bytes: null,
      private_receded_from_peak_bytes: null,
    });
    expect(value.cpu_summary).toEqual({
      kernel_delta_ms: null,
      user_delta_ms: null,
      total_cpu_delta_ms: null,
      average_cpu_percent: null,
    });
    expect(value.resource_summary).toMatchObject({
      initial_handles: 50,
      peak_handles: 60,
      final_handles: null,
      handles_delta: null,
      initial_threads: 5,
      peak_threads: 8,
      final_threads: null,
      threads_delta: null,
      threads_receded_from_peak: null,
    });
  });

  it("collects a separate final module probe without overwriting peak interval samples", async () => {
    let requests: Clock["requests"] = [];
    const value = expectResultValue(
      await sample((call, clock) => {
        requests = clock.requests;
        if (call === 1) return { memory: memoryOf(40_000_000, 50_000_000) };
        if (call === 2) {
          clock.now = 520;
          return { memory: memoryOf(180_000_000, 190_000_000), ...NO_MODULES };
        }
        return {
          memory: memoryOf(30_000_000, 35_000_000, 190_000_000),
          total_modules: 2,
          modules: [
            DEMO_MODULE,
            libraryModule(
              "C:\\Program Files\\Plugin\\late.dll",
              "0x7ff820000000",
            ),
          ],
        };
      }),
    );
    expect(requests).toHaveLength(3);
    expect(requests[2]).toMatchObject({
      include_threads: false,
      include_modules: true,
    });
    expect(value.sampling.sample_count).toBe(2);
    expect(value.memory_summary).toMatchObject({
      peak_private_bytes: 180_000_000,
      final_private_bytes: 180_000_000,
    });
    expect(value.modules.loaded_during_sampling).toEqual([
      expect.objectContaining({
        path: "C:\\Program Files\\Plugin\\late.dll",
      }),
    ]);
  });

  it("keeps the samples when the final module probe is refused", async () => {
    const error = expectResultError(
      await sample((call, clock) => {
        if (call === 1) return HEALTHY;
        if (call === 2) {
          clock.now = 520;
          return NO_MODULES;
        }
        return {
          ok: false,
          code: "target-mismatch",
          message: "PID identity changed before final module probe",
        };
      }),
    );
    expect(error).toBeInstanceOf(AnalysisCapabilityUnavailableError);
    expect(error.partialObservation).toMatchObject({
      sampling: { sample_count: 2 },
      coverage: "partial",
    });
  });

  it.each([
    {
      name: "a snapshot reports process_exited",
      replies: [
        {
          process_exited: true,
          gaps: ["Process exited during snapshot collection"],
        },
      ],
    },
    {
      name: "a later probe finds the process gone",
      replies: [
        HEALTHY,
        {
          ok: false,
          code: "pid-not-application",
          message: "Selected process has already exited",
        },
      ],
    },
  ] satisfies { name: string; replies: Reply[] }[])(
    "returns the collected samples when $name",
    async ({ replies }) => {
      expect(expectResultValue(await sample(replies))).toMatchObject({
        process: { exited_during_sampling: true },
        sampling: { sample_count: 1 },
        coverage: "partial",
      });
    },
  );

  it("classifies modules with missing path or size as unknown with explicit gaps", async () => {
    const unreadable = {
      path: null,
      base_address: "0x7ff830000000",
      size_bytes: null,
    };
    const value = expectResultValue(
      await sample(
        [
          {
            total_modules: 2,
            modules: [DEMO_MODULE, unreadable],
            gaps: ["Failed to query path for 1 loaded module(s)"],
          },
        ],
        { duration_ms: 0 },
      ),
    );
    expect(value.modules.third_party_count).toBe(0);
    expect(value.modules.items).toEqual([
      { ...unreadable, classification: "unknown" },
      { ...DEMO_MODULE, classification: "target-directory" },
    ]);
    expect(value.coverage).toBe("partial");
  });

  it("reports default-budget exhaustion as an adjustable producer_limits.output_bytes budget", async () => {
    const gaps = ["x".repeat(20_000_000)];
    const oneSampleBytes =
      2 * Buffer.byteLength(JSON.stringify(makeSnapshot({ gaps })));
    expect(oneSampleBytes).toBeLessThan(67_108_864);
    expect(2 * oneSampleBytes).toBeGreaterThan(67_108_864);

    const error = expectResultError(await sample(() => ({ gaps })));
    if (!(error instanceof AnalysisResourceConstraintError))
      throw new Error("Expected an AnalysisResourceConstraintError");
    expect(error.fixedAllowance).toBeUndefined();
    expect(error.retryable).toBe(false);
    expect(error.limit).toEqual({
      control_kind: "parameter",
      parameter: "producer_limits.output_bytes",
      effective_value: 67_108_864,
      unit: "bytes",
      minimum: 1,
      maximum: 268_435_456,
      default_value: 67_108_864,
      applies_at: "next_call",
    });

    const projected = projectAnalysisError(error);
    expect(projected.details?.limit).toEqual(error.limit);
    expect(projected.details?.refusal).toEqual({
      kind: "adjustable_budget",
      operation: "sample_windows_process",
      control: "producer_limits.output_bytes",
      effective_value: 67_108_864,
      unit: "bytes",
      range: { minimum: 1, maximum: 268_435_456 },
      default_value: 67_108_864,
    });
    expect(projected.details?.reported_limits).toMatchObject({
      boundary: "sample_windows_process_output_bytes",
      maximum: 67_108_864,
      lower_bound: 2 * oneSampleBytes,
    });
    expect(projected.details?.reported_limits).not.toHaveProperty("required");
    expect(error.message).toContain(String(2 * oneSampleBytes));
    expect(error.message).not.toContain("Reduce");
    expect(error.message).not.toContain("raise");
    expect(error.message).not.toContain("producer_limits.output_bytes");
    expect(projected.remediation.action).toContain(
      "producer_limits.output_bytes",
    );
    expect(error.partialObservation).toBeDefined();
  });

  it("applies a lower producer_limits.output_bytes budget to the initial snapshot", async () => {
    const gaps = ["x".repeat(20_000_000)];
    const oneSampleBytes =
      2 * Buffer.byteLength(JSON.stringify(makeSnapshot({ gaps })));
    expect(oneSampleBytes).toBeGreaterThan(39_000_000);

    const error = expectResultError(
      await sample(() => ({ gaps }), {
        duration_ms: 0,
        producer_limits: { output_bytes: 39_000_000 },
      }),
    );
    expect(error).toBeInstanceOf(AnalysisResourceConstraintError);
    expect(error.limit).toMatchObject({
      control_kind: "parameter",
      parameter: "producer_limits.output_bytes",
      effective_value: 39_000_000,
      default_value: 67_108_864,
      maximum: 268_435_456,
    });
    expect(error.limit).not.toHaveProperty("required_value");
    const projected = projectAnalysisError(error);
    expect(projected.details?.refusal).not.toHaveProperty("required_value");
    expect(projected.details?.reported_limits).toMatchObject({
      boundary: "sample_windows_process_output_bytes",
      maximum: 39_000_000,
      lower_bound: oneSampleBytes,
    });
  });

  it("admits accumulated samples above 64 MiB when producer_limits.output_bytes raises the budget", async () => {
    const gaps = ["x".repeat(20_000_000)];
    const value = expectResultValue(
      await sample(() => ({ gaps }), {
        producer_limits: { output_bytes: 150_000_000 },
      }),
    );
    expect(value.sampling.sample_count).toBe(3);
    expect(value.limitations.at(-1)).toContain("150000000");
    expect(value.limitations.at(-1)).toContain("producer_limits.output_bytes");
  });

  it("reports the effective sampling budget and validates output_bytes bounds", async () => {
    const defaulted = expectResultValue(await sample(() => ({})));
    expect(defaulted.limitations.at(-1)).toBe(
      "Sampling is bounded by caller-selected duration_ms (500 ms), interval_ms (250 ms), max_samples (100), max_threads (256), max_modules (512), and producer_limits.output_bytes (67108864 weighted bytes, default).",
    );

    const empty = expectResultValue(
      await sample(() => ({}), { producer_limits: {} }),
    );
    expect(empty.limitations).toEqual(defaulted.limitations);

    const explicit = expectResultValue(
      await sample(() => ({}), {
        producer_limits: { output_bytes: 67_108_864 },
      }),
    );
    expect(explicit.limitations.at(-1)).toContain(
      "producer_limits.output_bytes (67108864 weighted bytes, caller-selected)",
    );

    const atMaximum = expectResultValue(
      await sample(() => ({}), {
        duration_ms: 0,
        producer_limits: { output_bytes: 268_435_456 },
      }),
    );
    expect(atMaximum.sampling.sample_count).toBe(1);
    expect(atMaximum.limitations.at(-1)).toContain(
      "producer_limits.output_bytes (268435456 weighted bytes, caller-selected)",
    );

    for (const producer_limits of [
      { output_bytes: 0 },
      { output_bytes: -1 },
      { output_bytes: 1.5 },
      { output_bytes: 268_435_457 },
      { output_bytes: 67_108_864, extra: true },
    ]) {
      const error = expectResultError(
        await sample(() => ({}), { duration_ms: 0, producer_limits }),
      );
      expect(error).toBeInstanceOf(AnalysisInputError);
    }
  });

  it("preserves collected partial samples when cancelled mid-window", async () => {
    const controller = new AbortController();
    const error = expectResultError(
      await sample(
        () => ({}),
        { duration_ms: 1000 },
        (clock) => ({
          signal: controller.signal,
          sleep: async (ms) => {
            clock.now += ms;
            if (clock.requests.length < 2) return;
            controller.abort("caller-stop");
            throw new DOMException("aborted", "AbortError");
          },
        }),
      ),
    );
    expect(error).toBeInstanceOf(AnalysisCancelledError);
    expect(error.partialObservation).toMatchObject({
      target_sha256: peTarget.sha256,
      sampling: { sample_count: 2 },
      truncated: true,
      coverage: "partial",
    });
  });

  it.each([
    ["process-access-denied", AnalysisCapabilityUnavailableError],
    ["target-mismatch", AnalysisInputError],
  ] as const)("maps an initial %s refusal", async (code, type) => {
    expect(
      expectResultError(
        await sample([{ ok: false, code, message: "refused" }], {
          duration_ms: 0,
        }),
      ),
    ).toBeInstanceOf(type);
  });

  it("rejects out-of-range DWORD PIDs at schema validation", async () => {
    expect(
      expectResultError(await sample([], { pid: 4_294_967_296 })),
    ).toBeInstanceOf(AnalysisInputError);
  });

  it("anchors duration_ms after initial setup so slow setup still observes the interval", async () => {
    const value = expectResultValue(
      await sample(
        (call, clock) => {
          if (call > 1)
            return { cpu: { kernel_time_ms: 20, user_time_ms: 45 } };
          clock.now += 1000;
          return { cpu: { kernel_time_ms: 10, user_time_ms: 20 } };
        },
        { duration_ms: 250 },
      ),
    );
    expect(value.sampling).toMatchObject({ sample_count: 2, elapsed_ms: 250 });
    expect(value.cpu_summary.total_cpu_delta_ms).toBe(35);
    expect(value.coverage).toBe("complete");
  });

  it("omits loaded/unloaded module diffs when the corresponding endpoint inventory was truncated", async () => {
    const first = libraryModule(
      "C:\\Program Files\\Demo\\a.dll",
      "0x7ff800000000",
    );
    const last = libraryModule(
      "C:\\Program Files\\Demo\\b.dll",
      "0x7ff810000000",
    );
    const { modules, coverage } = expectResultValue(
      await sample(
        [
          {
            modules_truncated: true,
            total_modules: 5,
            modules: [DEMO_MODULE, first],
          },
          {
            modules_truncated: false,
            total_modules: 2,
            modules: [DEMO_MODULE, last],
          },
        ],
        { duration_ms: 250 },
      ),
    );
    expect(modules.loaded_during_sampling).toEqual([]);
    expect(modules.unloaded_during_sampling).toEqual([
      expect.objectContaining({ path: first.path }),
    ]);
    expect(coverage).toBe("partial");
  });
});

describe("Windows process sampling worker", () => {
  it("stops waiting immediately on abort when a worker probe hangs and preserves the abort reason", async () => {
    const controller = new AbortController();
    controller.signal.addEventListener("abort", (event) => {
      event.stopImmediatePropagation();
    });
    const reason = { phase: "stalled-backing-file-hash" };
    let cleaned = false;
    const started = createDeferred<void>();
    const launcher: WindowsProcessSampleWorkerLauncher = () => ({
      resourceId: "windows-process-sample-worker:2001",
      request: () => {
        started.resolve();
        return new Promise(() => {
          // Intentionally never settles to simulate a blocked native read.
        });
      },
      cleanup: async () => {
        cleaned = true;
        return { cleaned: true, signaled: true };
      },
    });
    const runtime = createWindowsProcessSampleRuntime(
      {},
      () =>
        authorityWith({
          processSample: true,
          protocolStdin: true,
        }),
      launcher,
    );
    const pending = runtime.probe({ pid: 4242 }, controller.signal);
    await started.promise;
    controller.abort(reason);
    const caught = await pending.catch((cause: unknown) => cause);
    expect(cleaned).toBe(true);
    expect(caught).toBeInstanceOf(ExecFileOutputCancelledError);
    expect((caught as ExecFileOutputCancelledError).cause).toBe(reason);
    await runtime.close();
  });

  it("handles worker stdin pipe write failures through the owned rejection and cleanup path without uncaught errors", async () => {
    const authority = windowsAuthorityWithBrokenStdin(
      { processSample: true, protocolStdin: true },
      "broken worker pipe",
    );
    const runtime = createWindowsProcessSampleRuntime({}, () => authority);
    await expect(runtime.probe({ pid: 4242 })).rejects.toThrow(
      "broken worker pipe",
    );
    expect(authority.call).toHaveBeenCalledWith(
      "process_terminate",
      expect.anything(),
    );
    expect(authority.call).toHaveBeenCalledWith(
      "process_close",
      expect.anything(),
    );
    await runtime.close();
  });

  it("retains an uncleaned Windows process sampling worker across failed close until a later retry succeeds", async () => {
    let allowClean = false;
    const client = workerClient({
      cleanup: async () =>
        allowClean
          ? { cleaned: true, signaled: false }
          : { cleaned: false, reason: "controlled job cleanup failure" },
    });
    const error = expectResultError(
      await client.execute("sample_windows_process", ONE_SAMPLE),
    );
    expect(error).toBeInstanceOf(ProviderCleanupError);
    expect(error.cleanupResources).toEqual([
      "windows-process-sample-worker:2001",
    ]);
    expect(error.partialObservation).toMatchObject({
      target_sha256: peTarget.sha256,
      sampling: { sample_count: 1 },
    });
    expect(expectResultError(await client.close())).toBeInstanceOf(
      ProviderCleanupError,
    );
    allowClean = true;
    expect((await client.close()).ok).toBe(true);
  });

  it("cancels an observation waiting for retained Windows worker cleanup", async () => {
    let allowClean = false;
    const retry = phaseGate();
    const launched = vi.fn();
    const launchWorker: WindowsProcessSampleWorkerLauncher = () => {
      const worker: OwnedWindowsProcessSampleWorker = {
        resourceId: "windows-process-sample-worker:2001",
        request: async () =>
          JSON.stringify({ ok: true, result: makeSnapshot() }),
        cleanup: async () => {
          if (!allowClean)
            return { cleaned: false, reason: "controlled job cleanup failure" };
          await retry.hold();
          return { cleaned: true, signaled: false };
        },
      };
      launched(worker);
      return worker;
    };
    const client = closedAfterTest(
      new NativeWindowsProvider(
        {},
        "win32",
        () => samplingAuthority(),
        launchWorker,
      ).createClient(peTarget),
    );
    const first = expectResultError(
      await client.execute("sample_windows_process", ONE_SAMPLE),
    );
    expect(first).toBeInstanceOf(ProviderCleanupError);
    expect(first.cleanupIncomplete).toBe(true);
    expect(first.cleanupResources).toEqual([
      "windows-process-sample-worker:2001",
    ]);
    expect(launched).toHaveBeenCalledTimes(1);
    allowClean = true;
    await expectCancellationDuringRetry(
      retry,
      (signal) =>
        client.execute("sample_windows_process", ONE_SAMPLE, { signal }),
      (held) => {
        expect(held).toBeUndefined();
        expect(launched).toHaveBeenCalledTimes(1);
        expect(first.cleanupIncomplete).toBe(true);
      },
    );
    expect(launched).toHaveBeenCalledTimes(1);
    retry.release();
    expect((await client.close()).ok).toBe(true);
    expect(first.cleanupIncomplete).toBe(false);
  });

  it.each([{ protocolStdin: true }, { processSample: true }] as const)(
    "refuses an older Windows addon that offers only %j",
    async (controls) => {
      const launcher = vi.fn();
      const client = closedAfterTest(
        new NativeWindowsProvider(
          {},
          "win32",
          () => authorityWith(controls),
          launcher,
        ).createClient(peTarget),
      );
      expect(
        expectResultError(
          await client.execute("sample_windows_process", ONE_SAMPLE),
        ),
      ).toBeInstanceOf(AnalysisCapabilityUnavailableError);
      expect(launcher).not.toHaveBeenCalled();
    },
  );

  it("advertises sampling only for a PE target on a Windows host", () => {
    const winCaps = nativeWindowsCapabilities("win32");
    expect(winCaps[0]?.available).toBe(true);
    expect(winCaps[0]?.effects.launchesProcess).toBe(true);
    expect(
      currentRouteCapability(winCaps[0]!, machOTarget, new Map()),
    ).toMatchObject({
      available: false,
      availabilityCode: "target_format_unsupported",
    });
    expect(
      currentRouteCapability(winCaps[0]!, peTarget, new Map()).available,
    ).toBe(true);

    const linuxCaps = nativeWindowsCapabilities("linux");
    expect(linuxCaps[0]).toMatchObject({
      available: false,
      availabilityCode: "unsupported_host",
      effects: { launchesProcess: false },
    });
  });

  it("executes end-to-end through NativeWindowsProvider with an owned worker", async () => {
    let cleaned = 0;
    const payloads: Parameters<
      OwnedWindowsProcessSampleWorker["request"]
    >[0][] = [];
    const authority = samplingAuthority();
    const client = workerClient(
      {
        request: async (payload) => {
          payloads.push(payload);
          return JSON.stringify({ ok: true, result: makeSnapshot() });
        },
        cleanup: async () => {
          cleaned += 1;
          return { cleaned: true, signaled: false };
        },
      },
      authority,
    );
    const value = expectResultValue(
      await client.execute("sample_windows_process", ONE_SAMPLE),
    );
    expect(value.provider.id).toBe("native-windows");
    expect(value.result).toMatchObject({
      target_sha256: peTarget.sha256,
      process: { pid: 4242, exited_during_sampling: false },
      sampling: { sample_count: 1 },
    });
    expect(payloads).toMatchObject([
      {
        addonPath: authority.imagePath,
        request: {
          pid: 4242,
          executable: peTarget.path,
          sha256: peTarget.sha256,
        },
      },
    ]);
    expect(payloads[0]?.addonIdentity).toEqual(authority.imageIdentity);
    expect(cleaned).toBe(1);
  });

  it("keeps cancellation observable when caller aborts during worker cleanup", async () => {
    const controller = new AbortController();
    const reason = { phase: "cancel-during-close" };
    const client = workerClient({
      cleanup: async () => {
        controller.abort(reason);
        return { cleaned: true, signaled: false };
      },
    });
    const error = expectResultError(
      await client.execute("sample_windows_process", ONE_SAMPLE, {
        signal: controller.signal,
      }),
    );
    expect(error).toBeInstanceOf(AnalysisCancelledError);
    expect(error.cause).toBe(reason);
    expect(error.partialObservation).toMatchObject({
      target_sha256: peTarget.sha256,
      sampling: { sample_count: 1 },
    });
  });

  it("exits the worker promptly on fatal error instead of hanging on open stdin", async () => {
    const workerPath = fileURLToPath(
      new URL(
        "../../scripts/windows-process-sample-worker.mjs",
        import.meta.url,
      ),
    );
    const child = spawn(process.execPath, [workerPath], {
      stdio: ["pipe", "pipe", "pipe"],
    });
    const stderrChunks: Buffer[] = [];
    child.stderr.on("data", (chunk: Buffer) => stderrChunks.push(chunk));
    const exitCode = await new Promise<number | null>((resolve, reject) => {
      child.once("error", reject);
      child.once("close", (code) => resolve(code));
      child.stdin.write("{not-json\n");
    });
    expect(exitCode).toBe(1);
    expect(Buffer.concat(stderrChunks).toString("utf8").length).toBeGreaterThan(
      0,
    );
  });
});
