import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import {
  windowsObservationAuthority as authorityWith,
  windowsObservationPeTarget,
} from "../../tests/fixtures/windowsNativeObservation.js";

import { currentRouteCapability } from "../application/binary/BinarySessionStatus.js";
import {
  AnalysisCancelledError,
  AnalysisCapabilityUnavailableError,
  AnalysisInputError,
  AnalysisResourceConstraintError,
} from "../domain/analysisErrorCore.js";
import type { BinaryTarget } from "../domain/binaryTargetTypes.js";
import {
  classifyWindowsModule,
  WINDOWS_PROCESS_SAMPLE_OUTPUT_BUDGET_BYTES,
} from "../domain/native/windowsProcessSampling.js";
import { ProviderCleanupError } from "../domain/providerCleanupError.js";
import { ExecFileOutputCancelledError } from "../process/ExecFileOutput.js";
import {
  windowsNativeAddonPath,
  type WindowsNativeAuthority,
} from "../windows/WindowsNativeLoader.js";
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
    {
      path: "C:\\Program Files\\Demo\\Demo.exe",
      base_address: "0x140000000",
      size_bytes: 4_194_304,
    },
    {
      path: "C:\\Windows\\System32\\ntdll.dll",
      base_address: "0x7ff900000000",
      size_bytes: 2_097_152,
    },
    {
      path: "C:\\Program Files\\ThirdParty\\hook.dll",
      base_address: "0x7ff800000000",
      size_bytes: 262_144,
    },
  ],
  process_exited: false,
  truncated: false,
  gaps: [],
  ...overrides,
});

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
    let fakeTime = 0;
    const snapshots: NativeWindowsProcessSampleSnapshot[] = [
      makeSnapshot({
        memory: {
          private_usage_bytes: 40_000_000,
          working_set_bytes: 55_000_000,
          peak_working_set_bytes: 80_000_000,
          pagefile_usage_bytes: 40_000_000,
          page_fault_count: 1000,
        },
        cpu: { kernel_time_ms: 100, user_time_ms: 200 },
        handle_count: 200,
        gdi_object_count: 30,
        user_object_count: 20,
        total_threads: 10,
      }),
      makeSnapshot({
        memory: {
          private_usage_bytes: 120_000_000,
          working_set_bytes: 130_000_000,
          peak_working_set_bytes: 135_000_000,
          pagefile_usage_bytes: 120_000_000,
          page_fault_count: 1500,
        },
        cpu: { kernel_time_ms: 120, user_time_ms: 280 },
        handle_count: 240,
        gdi_object_count: 34,
        user_object_count: 24,
        total_threads: 25,
        threads: [
          {
            tid: 100,
            creation_time: 1700000100.25,
            kernel_time_ms: 50,
            user_time_ms: 140,
            name: "MainUI",
          },
          {
            tid: 200,
            creation_time: 1700000101.0,
            kernel_time_ms: 15,
            user_time_ms: 35,
            name: "WorkerPool",
          },
        ],
        modules_available: false,
        total_modules: null,
        modules: [],
      }),
      makeSnapshot({
        memory: {
          private_usage_bytes: 60_000_000,
          working_set_bytes: 70_000_000,
          peak_working_set_bytes: 135_000_000,
          pagefile_usage_bytes: 60_000_000,
          page_fault_count: 1510,
        },
        cpu: { kernel_time_ms: 130, user_time_ms: 320 },
        handle_count: 210,
        gdi_object_count: 31,
        user_object_count: 21,
        total_threads: 14,
        threads: [
          {
            tid: 100,
            creation_time: 1700000100.25,
            kernel_time_ms: 55,
            user_time_ms: 165,
            name: "MainUI",
          },
          // Reused TID 200 with a newer creation_time must NOT merge with old TID 200.
          {
            tid: 200,
            creation_time: 1700000200.0,
            kernel_time_ms: 1,
            user_time_ms: 2,
            name: "FreshWorker",
          },
        ],
        total_modules: 3,
        modules: [
          {
            path: "C:\\Program Files\\Demo\\Demo.exe",
            base_address: "0x140000000",
            size_bytes: 4_194_304,
          },
          {
            path: "C:\\Windows\\System32\\ntdll.dll",
            base_address: "0x7ff900000000",
            size_bytes: 2_097_152,
          },
          {
            path: "C:\\Program Files\\ShellExt\\ext.dll",
            base_address: "0x7ff810000000",
            size_bytes: 131_072,
          },
        ],
      }),
    ];
    let index = 0;
    const result = await sampleWindowsProcess(
      peTarget,
      { pid: 4242, duration_ms: 500, interval_ms: 250 },
      {
        platform: "win32",
        now: () => fakeTime,
        sleep: async (ms) => {
          fakeTime += ms;
        },
        probe: async () => ({
          ok: true,
          result: snapshots[index++]!,
        }),
      },
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.coverage).toBe("complete");
    expect(result.value.sampling.sample_count).toBe(3);
    expect(result.value.sampling.elapsed_ms).toBe(500);
    expect(result.value.memory_summary).toMatchObject({
      initial_private_bytes: 40_000_000,
      peak_private_bytes: 120_000_000,
      final_private_bytes: 60_000_000,
      private_delta_bytes: 20_000_000,
      private_receded_from_peak_bytes: 60_000_000,
      peak_reported_working_set_bytes: 135_000_000,
    });
    expect(result.value.cpu_summary).toMatchObject({
      kernel_delta_ms: 30,
      user_delta_ms: 120,
      total_cpu_delta_ms: 150,
      average_cpu_percent: 30,
    });
    expect(result.value.resource_summary).toMatchObject({
      initial_threads: 10,
      peak_threads: 25,
      final_threads: 14,
      threads_delta: 4,
      threads_receded_from_peak: 11,
      handles_delta: 10,
      gdi_objects_delta: 1,
      user_objects_delta: 1,
    });
    expect(result.value.threads.items).toHaveLength(3);
    expect(result.value.threads.items[0]).toMatchObject({
      tid: 100,
      name: "MainUI",
      kernel_delta_ms: 15,
      user_delta_ms: 85,
      total_cpu_delta_ms: 100,
      cpu_percent: 20,
      alive_at_end: true,
    });
    expect(result.value.modules.loaded_during_sampling).toEqual([
      expect.objectContaining({
        path: "C:\\Program Files\\ShellExt\\ext.dll",
        classification: "third-party",
      }),
    ]);
    expect(result.value.modules.unloaded_during_sampling).toEqual([
      expect.objectContaining({
        path: "C:\\Program Files\\ThirdParty\\hook.dll",
        classification: "third-party",
      }),
    ]);
    expect(result.value.modules.third_party_count).toBe(1);
  });

  it("keeps endpoint summaries null when initial or final counter readings are missing", async () => {
    let fakeTime = 0;
    const snapshots: NativeWindowsProcessSampleSnapshot[] = [
      makeSnapshot({
        memory: {
          private_usage_bytes: 100,
          working_set_bytes: 120,
          peak_working_set_bytes: 120,
          pagefile_usage_bytes: 100,
          page_fault_count: 10,
        },
        cpu: { kernel_time_ms: 10, user_time_ms: 20 },
        handle_count: 50,
        total_threads: 5,
      }),
      makeSnapshot({
        memory: {
          private_usage_bytes: 200,
          working_set_bytes: 220,
          peak_working_set_bytes: 220,
          pagefile_usage_bytes: 200,
          page_fault_count: 15,
        },
        cpu: { kernel_time_ms: 20, user_time_ms: 40 },
        handle_count: 60,
        total_threads: 8,
        modules_available: false,
        total_modules: null,
        modules: [],
      }),
      makeSnapshot({
        memory: null,
        cpu: null,
        handle_count: null,
        total_threads: null,
        gaps: ["Counter read unavailable on final sample"],
      }),
    ];
    let index = 0;
    const result = await sampleWindowsProcess(
      peTarget,
      { pid: 4242, duration_ms: 500, interval_ms: 250 },
      {
        platform: "win32",
        now: () => fakeTime,
        sleep: async (ms) => {
          fakeTime += ms;
        },
        probe: async () => ({ ok: true, result: snapshots[index++]! }),
      },
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.memory_summary).toMatchObject({
      initial_private_bytes: 100,
      peak_private_bytes: 200,
      final_private_bytes: null,
      private_delta_bytes: null,
      private_receded_from_peak_bytes: null,
    });
    expect(result.value.cpu_summary).toEqual({
      kernel_delta_ms: null,
      user_delta_ms: null,
      total_cpu_delta_ms: null,
      average_cpu_percent: null,
    });
    expect(result.value.resource_summary).toMatchObject({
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

  it("collects a separate final module probe without overwriting peak interval samples and rejects final-probe errors", async () => {
    let fakeTime = 0;
    let calls = 0;
    const result = await sampleWindowsProcess(
      peTarget,
      { pid: 4242, duration_ms: 500, interval_ms: 250 },
      {
        platform: "win32",
        now: () => fakeTime,
        sleep: async (ms) => {
          fakeTime += ms;
        },
        probe: async (req) => {
          calls += 1;
          if (calls === 1) {
            return {
              ok: true,
              result: makeSnapshot({
                memory: {
                  private_usage_bytes: 40_000_000,
                  working_set_bytes: 50_000_000,
                  peak_working_set_bytes: 50_000_000,
                  pagefile_usage_bytes: 40_000_000,
                  page_fault_count: 100,
                },
              }),
            };
          }
          if (calls === 2) {
            // Intermediate probe takes longer than remaining duration_ms, so loop exits
            // after this sample with modules_available: false.
            fakeTime = 520;
            return {
              ok: true,
              result: makeSnapshot({
                memory: {
                  private_usage_bytes: 180_000_000,
                  working_set_bytes: 190_000_000,
                  peak_working_set_bytes: 190_000_000,
                  pagefile_usage_bytes: 180_000_000,
                  page_fault_count: 200,
                },
                modules_available: false,
                total_modules: null,
                modules: [],
              }),
            };
          }
          expect(req.include_threads).toBe(false);
          expect(req.include_modules).toBe(true);
          return {
            ok: true,
            result: makeSnapshot({
              // Lower memory on module-only probe must NOT replace the 180 MiB peak sample.
              memory: {
                private_usage_bytes: 30_000_000,
                working_set_bytes: 35_000_000,
                peak_working_set_bytes: 190_000_000,
                pagefile_usage_bytes: 30_000_000,
                page_fault_count: 210,
              },
              modules: [
                {
                  path: "C:\\Program Files\\Demo\\Demo.exe",
                  base_address: "0x140000000",
                  size_bytes: 4_194_304,
                },
                {
                  path: "C:\\Program Files\\Plugin\\late.dll",
                  base_address: "0x7ff820000000",
                  size_bytes: 65_536,
                },
              ],
              total_modules: 2,
            }),
          };
        },
      },
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.sampling.sample_count).toBe(2);
    expect(result.value.memory_summary.peak_private_bytes).toBe(180_000_000);
    expect(result.value.memory_summary.final_private_bytes).toBe(180_000_000);
    expect(result.value.modules.loaded_during_sampling).toEqual([
      expect.objectContaining({
        path: "C:\\Program Files\\Plugin\\late.dll",
      }),
    ]);

    // A non-exit error on the final module probe must fail with partialObservation.
    let errTime = 0;
    let errCalls = 0;
    const failedFinalMod = await sampleWindowsProcess(
      peTarget,
      { pid: 4242, duration_ms: 500, interval_ms: 250 },
      {
        platform: "win32",
        now: () => errTime,
        sleep: async (ms) => {
          errTime += ms;
        },
        probe: async () => {
          errCalls += 1;
          if (errCalls === 1) return { ok: true, result: makeSnapshot() };
          if (errCalls === 2) {
            errTime = 520;
            return {
              ok: true,
              result: makeSnapshot({
                modules_available: false,
                total_modules: null,
                modules: [],
              }),
            };
          }
          return {
            ok: false,
            code: "target-mismatch",
            message: "PID identity changed before final module probe",
          };
        },
      },
    );
    expect(failedFinalMod.ok).toBe(false);
    if (!failedFinalMod.ok) {
      expect(failedFinalMod.error).toBeInstanceOf(
        AnalysisCapabilityUnavailableError,
      );
      expect(failedFinalMod.error.partialObservation).toMatchObject({
        sampling: { sample_count: 2 },
        coverage: "partial",
      });
    }
  });

  it("propagates structured process_exited snapshots into exited_during_sampling", async () => {
    const singleExited = await sampleWindowsProcess(
      peTarget,
      { pid: 4242, duration_ms: 500, interval_ms: 250 },
      {
        platform: "win32",
        probe: async () => ({
          ok: true,
          result: makeSnapshot({
            process_exited: true,
            gaps: ["Process exited during snapshot collection"],
          }),
        }),
      },
    );
    expect(singleExited.ok).toBe(true);
    if (!singleExited.ok) return;
    expect(singleExited.value.process.exited_during_sampling).toBe(true);
    expect(singleExited.value.sampling.sample_count).toBe(1);
    expect(singleExited.value.coverage).toBe("partial");
  });

  it("classifies modules with missing path or size as unknown with explicit gaps", async () => {
    const result = await sampleWindowsProcess(
      peTarget,
      { pid: 4242, duration_ms: 0 },
      {
        platform: "win32",
        probe: async () => ({
          ok: true,
          result: makeSnapshot({
            total_modules: 2,
            modules: [
              {
                path: "C:\\Program Files\\Demo\\Demo.exe",
                base_address: "0x140000000",
                size_bytes: 4_194_304,
              },
              {
                path: null,
                base_address: "0x7ff830000000",
                size_bytes: null,
              },
            ],
            gaps: ["Failed to query path for 1 loaded module(s)"],
          }),
        }),
      },
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.modules.third_party_count).toBe(0);
    expect(result.value.modules.items).toEqual([
      {
        path: null,
        base_address: "0x7ff830000000",
        size_bytes: null,
        classification: "unknown",
      },
      {
        path: "C:\\Program Files\\Demo\\Demo.exe",
        base_address: "0x140000000",
        size_bytes: 4_194_304,
        classification: "target-directory",
      },
    ]);
    expect(result.value.coverage).toBe("partial");
  });

  it("attaches fixedAllowance metadata when accumulated samples exceed the 64 MiB output budget", async () => {
    let fakeTime = 0;
    const hugeGap = "x".repeat(20_000_000);
    const result = await sampleWindowsProcess(
      peTarget,
      { pid: 4242, duration_ms: 500, interval_ms: 250 },
      {
        platform: "win32",
        now: () => fakeTime,
        sleep: async (ms) => {
          fakeTime += ms;
        },
        probe: async () => ({
          ok: true,
          result: makeSnapshot({ gaps: [hugeGap] }),
        }),
      },
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toBeInstanceOf(AnalysisResourceConstraintError);
    if (!(result.error instanceof AnalysisResourceConstraintError)) return;
    expect(result.error.fixedAllowance).toEqual({
      name: "The Windows process sampling output allowance",
      kind: "capture",
      limit: WINDOWS_PROCESS_SAMPLE_OUTPUT_BUDGET_BYTES,
      unit: "bytes",
    });
  });

  it("preserves collected partial samples when cancelled mid-window", async () => {
    let fakeTime = 0;
    const controller = new AbortController();
    let calls = 0;
    const result = await sampleWindowsProcess(
      peTarget,
      { pid: 4242, duration_ms: 1000, interval_ms: 250 },
      {
        platform: "win32",
        signal: controller.signal,
        now: () => fakeTime,
        sleep: async (ms) => {
          fakeTime += ms;
          if (calls >= 2) {
            controller.abort("caller-stop");
            throw new DOMException("aborted", "AbortError");
          }
        },
        probe: async () => {
          calls += 1;
          return { ok: true, result: makeSnapshot() };
        },
      },
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toBeInstanceOf(AnalysisCancelledError);
    expect(result.error.partialObservation).toMatchObject({
      target_sha256: peTarget.sha256,
      sampling: { sample_count: 2 },
      truncated: true,
      coverage: "partial",
    });
  });

  it("stops waiting immediately on abort when a worker probe hangs and preserves the abort reason", async () => {
    const controller = new AbortController();
    const reason = { phase: "stalled-backing-file-hash" };
    let cleaned = false;
    let markStarted: (() => void) | undefined;
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    const launcher: WindowsProcessSampleWorkerLauncher = () => ({
      resourceId: "windows-process-sample-worker:2001",
      request: () => {
        markStarted?.();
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
    await started;
    controller.abort(reason);
    const caught = await pending.catch((cause: unknown) => cause);
    expect(cleaned).toBe(true);
    expect(caught).toBeInstanceOf(ExecFileOutputCancelledError);
    expect((caught as ExecFileOutputCancelledError).cause).toBe(reason);
    await runtime.close();
  });

  it("handles worker stdin pipe write failures through the owned rejection and cleanup path without uncaught errors", async () => {
    const fakeHandle = {};
    let terminated = false;
    let closed = false;
    const authority: WindowsNativeAuthority = {
      ...authorityWith({
        processSample: true,
        protocolStdin: true,
      }),
      call: vi.fn((operation: string) => {
        if (operation === "process_spawn")
          return {
            pid: 9002,
            handle: fakeHandle,
            jobAssigned: true,
            killOnOwnerClose: true,
          };
        if (operation === "process_stdin_write")
          return Promise.reject(new Error("broken worker pipe"));
        if (operation === "process_stdin_close") return null;
        if (operation === "process_terminate") {
          terminated = true;
          return true;
        }
        if (operation === "process_poll")
          return {
            stdout: Buffer.alloc(0),
            stderr: Buffer.alloc(0),
            stdoutEnded: true,
            stderrEnded: true,
            exitCode: 1,
            activeProcesses: 0,
          };
        if (operation === "process_close") {
          closed = true;
          return null;
        }
        throw new Error(`unexpected call: ${operation}`);
      }),
    };
    const runtime = createWindowsProcessSampleRuntime({}, () => authority);
    await expect(runtime.probe({ pid: 4242 })).rejects.toThrow(
      "broken worker pipe",
    );
    expect(terminated).toBe(true);
    expect(closed).toBe(true);
    await runtime.close();
  });

  it("retains an uncleaned Windows process sampling worker across failed close until a later retry succeeds", async () => {
    let allowClean = false;
    const worker: OwnedWindowsProcessSampleWorker = {
      resourceId: "windows-process-sample-worker:2002",
      request: async () =>
        JSON.stringify({
          ok: true,
          result: makeSnapshot(),
        }),
      cleanup: async () =>
        allowClean
          ? { cleaned: true, signaled: false }
          : { cleaned: false, reason: "controlled job cleanup failure" },
    };
    const provider = new NativeWindowsProvider(
      {},
      "win32",
      () =>
        authorityWith({
          processSample: true,
          protocolStdin: true,
        }),
      () => worker,
    );
    const client = provider.createClient(peTarget);
    const first = await client.execute("sample_windows_process", {
      pid: 4242,
      duration_ms: 0,
    });
    expect(first.ok).toBe(false);
    if (!first.ok) {
      expect(first.error).toBeInstanceOf(ProviderCleanupError);
      expect(first.error.cleanupResources).toEqual([
        "windows-process-sample-worker:2002",
      ]);
      expect(first.error.partialObservation).toMatchObject({
        target_sha256: peTarget.sha256,
        sampling: { sample_count: 1 },
      });
    }

    const blockedClose = await client.close();
    expect(blockedClose.ok).toBe(false);
    if (!blockedClose.ok)
      expect(blockedClose.error).toBeInstanceOf(ProviderCleanupError);

    allowClean = true;
    const retriedClose = await client.close();
    expect(retriedClose.ok).toBe(true);
  });

  it("returns collected samples cleanly when the target exits mid-sampling", async () => {
    let fakeTime = 0;
    let calls = 0;
    const result = await sampleWindowsProcess(
      peTarget,
      { pid: 4242, duration_ms: 1000, interval_ms: 250 },
      {
        platform: "win32",
        now: () => fakeTime,
        sleep: async (ms) => {
          fakeTime += ms;
        },
        probe: async () => {
          calls += 1;
          if (calls === 1) return { ok: true, result: makeSnapshot() };
          return {
            ok: false,
            code: "pid-not-application",
            message: "Selected process has already exited",
          };
        },
      },
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.process.exited_during_sampling).toBe(true);
    expect(result.value.sampling.sample_count).toBe(1);
    expect(result.value.coverage).toBe("partial");
  });

  it("maps access-denied PIDs and initial target mismatches truthfully", async () => {
    const denied = await sampleWindowsProcess(
      peTarget,
      { pid: 4, duration_ms: 0 },
      {
        platform: "win32",
        probe: async () => ({
          ok: false,
          code: "process-access-denied",
          message: "Access denied for elevated PID",
        }),
      },
    );
    expect(denied.ok).toBe(false);
    if (!denied.ok) {
      expect(denied.error).toBeInstanceOf(AnalysisCapabilityUnavailableError);
    }

    const mismatch = await sampleWindowsProcess(
      peTarget,
      { pid: 4242, duration_ms: 0 },
      {
        platform: "win32",
        probe: async () => ({
          ok: false,
          code: "target-mismatch",
          message: "Mapped executable differs from active target",
        }),
      },
    );
    expect(mismatch.ok).toBe(false);
    if (!mismatch.ok) {
      expect(mismatch.error).toBeInstanceOf(AnalysisInputError);
    }
  });

  it("refuses older Windows addons without processSample or protocolStdin and enforces host/target applicability", async () => {
    const launcher = vi.fn();
    const providerWithoutControl = new NativeWindowsProvider(
      {},
      "win32",
      () => authorityWith({ protocolStdin: true }),
      launcher,
    );
    const client = providerWithoutControl.createClient(peTarget);
    try {
      const res = await client.execute("sample_windows_process", {
        pid: 4242,
        duration_ms: 0,
      });
      expect(res.ok).toBe(false);
      if (!res.ok)
        expect(res.error).toBeInstanceOf(AnalysisCapabilityUnavailableError);
      expect(launcher).not.toHaveBeenCalled();
    } finally {
      await client.close();
    }

    const providerWithoutStdin = new NativeWindowsProvider(
      {},
      "win32",
      () => authorityWith({ processSample: true }),
      launcher,
    );
    const client2 = providerWithoutStdin.createClient(peTarget);
    try {
      const res = await client2.execute("sample_windows_process", {
        pid: 4242,
        duration_ms: 0,
      });
      expect(res.ok).toBe(false);
      if (!res.ok)
        expect(res.error).toBeInstanceOf(AnalysisCapabilityUnavailableError);
      expect(launcher).not.toHaveBeenCalled();
    } finally {
      await client2.close();
    }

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
    const requests: Array<Record<string, unknown>> = [];
    const launcher: WindowsProcessSampleWorkerLauncher = () => ({
      resourceId: "windows-process-sample-worker:2003",
      request: async (payload) => {
        requests.push({ ...payload.request });
        return JSON.stringify({
          ok: true,
          result: makeSnapshot(),
        });
      },
      cleanup: async () => {
        cleaned += 1;
        return { cleaned: true, signaled: false };
      },
    });
    const provider = new NativeWindowsProvider(
      {},
      "win32",
      () =>
        authorityWith({
          processSample: true,
          protocolStdin: true,
        }),
      launcher,
    );
    const client = provider.createClient(peTarget);
    try {
      const res = await client.execute("sample_windows_process", {
        pid: 4242,
        duration_ms: 0,
      });
      expect(res.ok).toBe(true);
      if (!res.ok) return;
      expect(res.value.provider.id).toBe("native-windows");
      expect(res.value.result).toMatchObject({
        target_sha256: peTarget.sha256,
        process: { pid: 4242, exited_during_sampling: false },
        sampling: { sample_count: 1 },
      });
      expect(requests).toEqual([
        expect.objectContaining({
          pid: 4242,
          executable: peTarget.path,
          sha256: peTarget.sha256,
        }),
      ]);
      expect(cleaned).toBe(1);
    } finally {
      await client.close();
    }
  });

  it("rejects out-of-range DWORD PIDs at schema validation", async () => {
    const res = await sampleWindowsProcess(
      peTarget,
      { pid: 4_294_967_296, duration_ms: 0 },
      { platform: "win32" },
    );
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error).toBeInstanceOf(AnalysisInputError);
  });

  it("anchors duration_ms after initial setup so slow setup still observes the interval", async () => {
    let fakeTime = 0;
    let calls = 0;
    const res = await sampleWindowsProcess(
      peTarget,
      { pid: 4242, duration_ms: 250, interval_ms: 250 },
      {
        platform: "win32",
        now: () => fakeTime,
        sleep: async (ms) => {
          fakeTime += ms;
        },
        probe: async () => {
          calls += 1;
          if (calls === 1) {
            // Setup + SHA-256 takes 1000 ms (> duration_ms of 250 ms).
            fakeTime += 1000;
            return {
              ok: true,
              result: makeSnapshot({
                cpu: { kernel_time_ms: 10, user_time_ms: 20 },
              }),
            };
          }
          return {
            ok: true,
            result: makeSnapshot({
              cpu: { kernel_time_ms: 20, user_time_ms: 45 },
            }),
          };
        },
      },
    );
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.value.sampling.sample_count).toBe(2);
    expect(res.value.sampling.elapsed_ms).toBe(250);
    expect(res.value.cpu_summary.total_cpu_delta_ms).toBe(35);
    expect(res.value.coverage).toBe("complete");
  });

  it("omits loaded/unloaded module diffs when the corresponding endpoint inventory was truncated", async () => {
    let fakeTime = 0;
    let calls = 0;
    const res = await sampleWindowsProcess(
      peTarget,
      { pid: 4242, duration_ms: 250, interval_ms: 250 },
      {
        platform: "win32",
        now: () => fakeTime,
        sleep: async (ms) => {
          fakeTime += ms;
        },
        probe: async () => {
          calls += 1;
          if (calls === 1) {
            return {
              ok: true,
              result: makeSnapshot({
                modules_truncated: true,
                total_modules: 5,
                modules: [
                  {
                    path: "C:\\Program Files\\Demo\\Demo.exe",
                    base_address: "0x140000000",
                    size_bytes: 4_194_304,
                  },
                  {
                    path: "C:\\Program Files\\Demo\\a.dll",
                    base_address: "0x7ff800000000",
                    size_bytes: 65_536,
                  },
                ],
              }),
            };
          }
          return {
            ok: true,
            result: makeSnapshot({
              modules_truncated: false,
              total_modules: 2,
              modules: [
                {
                  path: "C:\\Program Files\\Demo\\Demo.exe",
                  base_address: "0x140000000",
                  size_bytes: 4_194_304,
                },
                {
                  path: "C:\\Program Files\\Demo\\b.dll",
                  base_address: "0x7ff810000000",
                  size_bytes: 65_536,
                },
              ],
            }),
          };
        },
      },
    );
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    // Initial was truncated -> cannot claim b.dll was newly loaded.
    expect(res.value.modules.loaded_during_sampling).toEqual([]);
    // Final was complete -> can truthfully report a.dll unloaded.
    expect(res.value.modules.unloaded_during_sampling).toEqual([
      expect.objectContaining({ path: "C:\\Program Files\\Demo\\a.dll" }),
    ]);
    expect(res.value.coverage).toBe("partial");
  });

  it("keeps cancellation observable when caller aborts during worker cleanup", async () => {
    const controller = new AbortController();
    const reason = { phase: "cancel-during-close" };
    const launcher: WindowsProcessSampleWorkerLauncher = () => ({
      resourceId: "windows-process-sample-worker:2004",
      request: async () => JSON.stringify({ ok: true, result: makeSnapshot() }),
      cleanup: async () => {
        controller.abort(reason);
        return { cleaned: true, signaled: false };
      },
    });
    const provider = new NativeWindowsProvider(
      {},
      "win32",
      () =>
        authorityWith({
          processSample: true,
          protocolStdin: true,
        }),
      launcher,
    );
    const client = provider.createClient(peTarget);
    try {
      const res = await client.execute(
        "sample_windows_process",
        { pid: 4242, duration_ms: 0 },
        { signal: controller.signal },
      );
      expect(res.ok).toBe(false);
      if (res.ok) return;
      expect(res.error).toBeInstanceOf(AnalysisCancelledError);
      expect(res.error.cause).toBe(reason);
      expect(res.error.partialObservation).toMatchObject({
        target_sha256: peTarget.sha256,
        sampling: { sample_count: 1 },
      });
    } finally {
      await client.close();
    }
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
      // Send a bad JSON payload while intentionally keeping stdin open.
      child.stdin.write("{not-json\n");
    });
    expect(exitCode).toBe(1);
    expect(Buffer.concat(stderrChunks).toString("utf8").length).toBeGreaterThan(
      0,
    );
  });

  it.each(["x64", "arm64"] as const)(
    "resolves the matching %s packaged addon path for the Windows process-sampling worker",
    async (architecture) => {
      const addonPaths: string[] = [];
      const launcher: WindowsProcessSampleWorkerLauncher = () => ({
        resourceId: `windows-process-sample-worker:${architecture}`,
        request: async (payload) => {
          addonPaths.push(payload.addonPath);
          return JSON.stringify({
            ok: true,
            result: makeSnapshot(),
          });
        },
        cleanup: async () => ({ cleaned: true, signaled: false }),
      });
      const runtime = createWindowsProcessSampleRuntime(
        {},
        () =>
          authorityWith({
            architecture,
            processSample: true,
            protocolStdin: true,
          }),
        launcher,
      );
      try {
        await runtime.probe({ pid: 4242 });
        expect(addonPaths).toEqual([windowsNativeAddonPath(architecture)]);
      } finally {
        await runtime.close();
      }
    },
  );
});
