import { describe, expect, it, vi } from "vitest";

import { currentRouteCapability } from "../application/binary/BinarySessionStatus.js";
import {
  AnalysisCancelledError,
  AnalysisCapabilityUnavailableError,
  AnalysisInputError,
} from "../domain/analysisErrorCore.js";
import type { BinaryTarget } from "../domain/binaryTargetTypes.js";
import {
  classifyWindowsModule,
  type WindowsProcessSampleSnapshot,
} from "../domain/native/windowsProcessSampling.js";
import type { WindowsNativeAuthority } from "../windows/WindowsNativeLoader.js";
import { NativeWindowsProvider } from "./NativeWindowsProvider.js";
import { nativeWindowsCapabilities } from "./NativeWindowsProviderMetadata.js";
import { sampleWindowsProcess } from "./WindowsProcessSampling.js";

const peTarget: BinaryTarget = {
  path: "C:\\Program Files\\Demo\\Demo.exe",
  sha256: "c".repeat(64),
  kind: "executable",
  format: "pe",
  architecture: "x86_64",
  availableArchitectures: ["x86_64"],
  executableRole: "application",
  managed: false,
};

const machOTarget: BinaryTarget = {
  path: "/Applications/Demo.app/Contents/MacOS/Demo",
  sha256: "a".repeat(64),
  kind: "executable",
  format: "mach-o",
  architecture: "arm64",
  availableArchitectures: ["arm64"],
};

const authorityWith = (
  options: { readonly processSample?: true } = {},
  call = vi.fn(),
): WindowsNativeAuthority => ({
  call,
  inspection: {
    abiVersion: 1,
    nodeApiVersion: 8,
    architecture: "x64",
    filesystem: {
      requestedPath: "C:\\Temp\\probe",
      finalPath: "\\\\?\\C:\\Temp\\probe",
      filesystem: "NTFS",
      volumeSerial: "0123456789abcdef",
      fileId: "0123456789abcdef0123456789abcdef",
      size: 0,
      directory: true,
    },
    privateDacl: true,
    privateBridgeDescriptorAccess: true,
    atomicJobAssignment: true,
    killOnOwnerClose: true,
    ...(options.processSample === true ? { processSample: true } : {}),
  },
});

const makeSnapshot = (
  overrides: Partial<WindowsProcessSampleSnapshot> = {},
): WindowsProcessSampleSnapshot => ({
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
  });

  it("aggregates memory settle, thread-pool recession, per-thread CPU deltas, and module load/unload diffs", async () => {
    let fakeTime = 0;
    const snapshots: WindowsProcessSampleSnapshot[] = [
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

  it("refuses older Windows addons without processSample and enforces host/target applicability", async () => {
    const providerWithoutControl = new NativeWindowsProvider("win32", () =>
      authorityWith({}),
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
    } finally {
      await client.close();
    }

    const winCaps = nativeWindowsCapabilities("win32");
    expect(winCaps[0]?.available).toBe(true);
    expect(winCaps[0]?.effects.launchesProcess).toBe(false);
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
    });
  });

  it("executes end-to-end through NativeWindowsProvider with a verified authority", async () => {
    const call = vi.fn(async () => ({
      ok: true,
      result: makeSnapshot(),
    }));
    const provider = new NativeWindowsProvider("win32", () =>
      authorityWith({ processSample: true }, call),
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
      expect(call).toHaveBeenCalledWith("process_sample_snapshot", [
        expect.objectContaining({
          pid: 4242,
          executable: peTarget.path,
          sha256: peTarget.sha256,
        }),
      ]);
    } finally {
      await client.close();
    }
  });
});
