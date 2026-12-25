import { getEventListeners } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import { describe, expect, it, vi } from "vitest";
import { testWaitDeadline } from "../../tests/support/testWait.js";
import {
  windowsObservationAuthority as authorityWith,
  windowsObservationPeTarget,
} from "../../tests/fixtures/windowsNativeObservation.js";

import { currentRouteCapability } from "../application/binary/BinarySessionStatus.js";
import { AnalysisCapabilityUnavailableError } from "../domain/analysisErrorCore.js";
import { ExecFileOutputCancelledError } from "../process/ExecFileOutput.js";
import {
  WindowsNativeAuthorityUnavailableError,
  type WindowsNativeAuthority,
} from "../windows/WindowsNativeLoader.js";
import {
  createWindowsNativeUiHelperRuntime,
  type OwnedWindowsUiWorker,
  type WindowsUiWorkerLauncher,
} from "./NativeWindowsUiHelperRuntime.js";
import { NativeUiProvider } from "./NativeUiProvider.js";
import { nativeUiCapabilities } from "./NativeUiProviderMetadata.js";
import type { BinaryTarget } from "../domain/binaryTargetTypes.js";

const peTarget = windowsObservationPeTarget("b".repeat(64));

describe("Windows native UI helper runtime", () => {
  it("refuses observation when the loaded Windows addon lacks nativeUi support", async () => {
    const launcher = vi.fn();
    const runtime = createWindowsNativeUiHelperRuntime(
      "observe_native_ui",
      {},
      5000,
      () => authorityWith({ protocolStdin: true }),
      launcher,
    );
    await expect(runtime.invoke({ pid: 1, window_id: 2 })).rejects.toThrow(
      AnalysisCapabilityUnavailableError,
    );
    expect(launcher).not.toHaveBeenCalled();
    await runtime.close();
  });

  it("maps unavailable Windows native authority into AnalysisCapabilityUnavailableError", async () => {
    const runtime = createWindowsNativeUiHelperRuntime(
      "observe_native_ui",
      {},
      5000,
      () => {
        throw new WindowsNativeAuthorityUnavailableError({
          available: false,
          failureStage: "artifact",
          reason: "Missing rea-windows-x64.node",
        });
      },
    );
    await expect(runtime.invoke({ pid: 1, window_id: 2 })).rejects.toThrow(
      AnalysisCapabilityUnavailableError,
    );
    await runtime.close();
  });

  it("creates, observes, and closes a Windows UI worker cleanly", async () => {
    let cleaned = 0;
    const authority = authorityWith({ nativeUi: true, protocolStdin: true });
    const launcher: WindowsUiWorkerLauncher = (payload) => {
      expect(payload.addonPath).toBe(authority.imagePath);
      expect(payload.addonIdentity).toEqual(authority.imageIdentity);
      expect(payload.request).toMatchObject({
        pid: 42,
        window_id: 100,
        timeout_ms: expect.any(Number),
      });
      return {
        resourceId: "windows-native-ui-worker:1001",
        result: Promise.resolve({
          stdout: JSON.stringify({ ok: true, result: { marker: "ok" } }),
          stderr: "",
          exitCode: 0,
        }),
        cleanup: async () => {
          cleaned += 1;
          return { cleaned: true, signaled: false };
        },
      };
    };

    const runtime = createWindowsNativeUiHelperRuntime(
      "observe_native_ui",
      {},
      5000,
      () => authority,
      launcher,
    );
    expect(runtime.resources()).toEqual([]);
    const response = await runtime.invoke({ pid: 42, window_id: 100 });
    expect(response).toEqual({ ok: true, result: { marker: "ok" } });
    expect(cleaned).toBe(1);
    expect(runtime.resources()).toEqual([]);
    expect(getEventListeners(runtime.signal, "abort")).toEqual([]);
    await runtime.close();
  });

  it("cancels an in-flight Windows UI session and preserves the caller abort reason", async () => {
    const controller = new AbortController();
    const reason = { phase: "windows-ui-cancel" };
    let finishWorker:
      | ((value: {
          stdout: string;
          stderr: string;
          exitCode: number | null;
        }) => void)
      | undefined;
    let markStarted: (() => void) | undefined;
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    let terminated = false;

    const launcher: WindowsUiWorkerLauncher = () => {
      markStarted?.();
      return {
        resourceId: "windows-native-ui-worker:1002",
        result: new Promise((resolve) => {
          finishWorker = resolve;
        }),
        cleanup: async () => {
          terminated = true;
          finishWorker?.({ stdout: "", stderr: "", exitCode: null });
          return { cleaned: true, signaled: true };
        },
      };
    };

    const runtime = createWindowsNativeUiHelperRuntime(
      "observe_native_ui",
      {},
      5000,
      () => authorityWith({ nativeUi: true, protocolStdin: true }),
      launcher,
    );
    const pending = runtime.invoke(
      { pid: 42, window_id: 100 },
      controller.signal,
    );
    await started;
    controller.abort(reason);
    const caught = await pending.catch((cause: unknown) => cause);
    expect(terminated).toBe(true);
    expect(caught).toBeInstanceOf(ExecFileOutputCancelledError);
    expect((caught as ExecFileOutputCancelledError).cause).toBe(reason);
    await runtime.close();
  });

  it("retains a Windows UI session handle when close fails until a later retry succeeds", async () => {
    let allowClean = false;
    const worker: OwnedWindowsUiWorker = {
      resourceId: "windows-native-ui-worker:1003",
      result: Promise.resolve({
        stdout: JSON.stringify({ ok: true, result: {} }),
        stderr: "",
        exitCode: 0,
      }),
      cleanup: async () =>
        allowClean
          ? { cleaned: true, signaled: false }
          : { cleaned: false, reason: "controlled job cleanup failure" },
    };

    const runtime = createWindowsNativeUiHelperRuntime(
      "observe_native_ui",
      {},
      5000,
      () => authorityWith({ nativeUi: true, protocolStdin: true }),
      () => worker,
    );
    await expect(runtime.invoke({ pid: 42, window_id: 100 })).rejects.toThrow(
      "controlled job cleanup failure",
    );
    expect(runtime.resources()).toEqual(["windows-native-ui-worker:1003"]);
    await expect(runtime.close()).rejects.toThrow(
      "controlled job cleanup failure",
    );
    expect(runtime.cleanupLease.released).toBe(false);
    expect(runtime.resources()).toEqual(["windows-native-ui-worker:1003"]);
    allowClean = true;
    await runtime.close();
    expect(runtime.cleanupLease.released).toBe(true);
    expect(runtime.resources()).toEqual([]);
  });

  it("executes Windows PE observation end-to-end through NativeUiProvider", async () => {
    const launcher: WindowsUiWorkerLauncher = () => ({
      resourceId: "windows-native-ui-worker:1004",
      result: Promise.resolve({
        stdout: JSON.stringify({
          ok: true,
          result: {
            window: {
              pid: 4242,
              window_id: 65536,
              executable: peTarget.path,
              launch_time: 1700000000.5,
              title: "Demo Dialog",
              class_name: "#32770",
            },
            nodes: [
              {
                path: [],
                role: "Window",
                title: "Demo Dialog",
                value: null,
                actions: [],
                children_count: 1,
                automation_id: null,
                class_name: "#32770",
                control_id: null,
                is_enabled: true,
                bounds: { x: 10, y: 20, width: 300, height: 200 },
              },
              {
                path: [0],
                role: "Button",
                title: "OK",
                value: null,
                actions: ["Invoke"],
                children_count: 0,
                automation_id: "1",
                class_name: "Button",
                control_id: 1,
                is_enabled: true,
                bounds: { x: 20, y: 150, width: 80, height: 26 },
              },
            ],
            truncated: false,
            screenshot: null,
            gaps: [],
          },
        }),
        stderr: "",
        exitCode: 0,
      }),
      cleanup: async () => ({ cleaned: true, signaled: false }),
    });

    const provider = new NativeUiProvider(
      {},
      "win32",
      () => authorityWith({ nativeUi: true, protocolStdin: true }),
      launcher,
    );
    expect(provider.capabilities().every((cap) => cap.available)).toBe(true);
    expect(
      provider.capabilities().every((cap) => cap.effects.launchesProcess),
    ).toBe(true);
    const client = provider.createClient(peTarget);
    try {
      const result = await client.execute("observe_native_ui", {
        pid: 4242,
        window_id: 65536,
        screenshot: false,
        accessibility: true,
      });
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.value.provider.id).toBe("native-ui");
      expect(result.value.result).toMatchObject({
        target_sha256: peTarget.sha256,
        initial: {
          window: { class_name: "#32770", title: "Demo Dialog" },
          nodes: [
            expect.objectContaining({ role: "Window", class_name: "#32770" }),
            expect.objectContaining({
              role: "Button",
              control_id: 1,
              actions: ["Invoke"],
            }),
          ],
        },
      });
    } finally {
      await client.close();
    }
  });

  it("stops waiting immediately on abort even if a hung worker never resolves result", async () => {
    const controller = new AbortController();
    const reason = { phase: "hung-printwindow" };
    let cleaned = false;
    let markStarted: (() => void) | undefined;
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    const launcher: WindowsUiWorkerLauncher = () => {
      markStarted?.();
      return {
        resourceId: "windows-native-ui-worker:1005",
        result: new Promise(() => {
          // Intentionally never settles to simulate a blocked worker stream.
        }),
        cleanup: async () => {
          cleaned = true;
          return { cleaned: true, signaled: true };
        },
      };
    };
    const runtime = createWindowsNativeUiHelperRuntime(
      "observe_native_ui",
      {},
      5000,
      () => authorityWith({ nativeUi: true, protocolStdin: true }),
      launcher,
    );
    const pending = runtime.invoke(
      { pid: 42, window_id: 100 },
      controller.signal,
    );
    await started;
    controller.abort(reason);
    const caught = await pending.catch((cause: unknown) => cause);
    expect(cleaned).toBe(true);
    expect(caught).toBeInstanceOf(ExecFileOutputCancelledError);
    expect((caught as ExecFileOutputCancelledError).cause).toBe(reason);
    await runtime.close();
  });

  it("handles stdin pipe write failures through the owned rejection and cleanup path without uncaught errors", async () => {
    const fakeHandle = {};
    let terminated = false;
    let closed = false;
    const authority: WindowsNativeAuthority = {
      ...authorityWith({ nativeUi: true, protocolStdin: true }),
      call: vi.fn((operation: string) => {
        if (operation === "process_spawn")
          return {
            pid: 9001,
            handle: fakeHandle,
            jobAssigned: true,
            killOnOwnerClose: true,
          };
        if (operation === "process_stdin_write")
          return Promise.reject(new Error("broken pipe during cancellation"));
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
    const runtime = createWindowsNativeUiHelperRuntime(
      "observe_native_ui",
      {},
      5000,
      () => authority,
    );
    await expect(runtime.invoke({ pid: 42, window_id: 100 })).rejects.toThrow(
      "broken pipe during cancellation",
    );
    expect(terminated).toBe(true);
    expect(closed).toBe(true);
    expect(getEventListeners(runtime.signal, "abort")).toEqual([]);
    await runtime.close();
  });

  it("declares host-specific target applicability and process effects for discovery", () => {
    const machOTarget: BinaryTarget = {
      path: "/Applications/Demo.app/Contents/MacOS/Demo",
      sha256: "a".repeat(64),
      kind: "executable",
      format: "mach-o",
      architecture: "arm64",
      availableArchitectures: ["arm64"],
    };
    const winCaps = nativeUiCapabilities("win32");
    const macCaps = nativeUiCapabilities("darwin");
    expect(winCaps.every((cap) => cap.effects.launchesProcess)).toBe(true);
    expect(macCaps.every((cap) => cap.effects.launchesProcess)).toBe(true);
    const winOnMachO = currentRouteCapability(
      winCaps[0]!,
      machOTarget,
      new Map(),
    );
    expect(winOnMachO).toMatchObject({
      available: false,
      availabilityCode: "target_format_unsupported",
    });
    const macOnPe = currentRouteCapability(macCaps[0]!, peTarget, new Map());
    expect(macOnPe).toMatchObject({
      available: false,
      availabilityCode: "target_format_unsupported",
    });
    const winOnPe = currentRouteCapability(winCaps[0]!, peTarget, new Map());
    expect(winOnPe.available).toBe(true);
  });

  it("forwards the full remaining native_ui_deadline_ms above 60 seconds to the worker", async () => {
    let observedTimeoutMs: unknown;
    const launcher: WindowsUiWorkerLauncher = (payload) => {
      observedTimeoutMs = payload.request.timeout_ms;
      return {
        resourceId: "windows-native-ui-worker:1006",
        result: Promise.resolve({
          stdout: JSON.stringify({ ok: true, result: {} }),
          stderr: "",
          exitCode: 0,
        }),
        cleanup: async () => ({ cleaned: true, signaled: false }),
      };
    };
    const runtime = createWindowsNativeUiHelperRuntime(
      "observe_native_ui",
      {},
      180_000,
      () => authorityWith({ nativeUi: true, protocolStdin: true }),
      launcher,
    );
    await runtime.invoke({ pid: 42, window_id: 100 });
    expect(typeof observedTimeoutMs).toBe("number");
    expect(observedTimeoutMs as number).toBeGreaterThan(60_000);
    expect(observedTimeoutMs as number).toBeLessThanOrEqual(180_000);
    await runtime.close();
  });

  it("aborts an in-flight Windows UI invocation when an earlier listener stops propagation on the runtime signal", async () => {
    let finishWorker:
      | ((value: {
          stdout: string;
          stderr: string;
          exitCode: number | null;
        }) => void)
      | undefined;
    let markStarted: (() => void) | undefined;
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    let terminated = false;

    const launcher: WindowsUiWorkerLauncher = () => {
      markStarted?.();
      return {
        resourceId: "windows-native-ui-worker:1007",
        result: new Promise((resolve) => {
          finishWorker = resolve;
        }),
        cleanup: async () => {
          terminated = true;
          finishWorker?.({ stdout: "", stderr: "", exitCode: null });
          return { cleaned: true, signaled: true };
        },
      };
    };

    const runtime = createWindowsNativeUiHelperRuntime(
      "observe_native_ui",
      {},
      30,
      () => authorityWith({ nativeUi: true, protocolStdin: true }),
      launcher,
    );
    const waitController = new AbortController();
    runtime.signal.addEventListener(
      "abort",
      (event) => event.stopImmediatePropagation(),
      { once: true },
    );
    const pending = runtime.invoke({ pid: 42, window_id: 100 });
    void pending.catch(() => undefined);
    try {
      await started;
      const caught = await Promise.race([
        pending.catch((cause: unknown) => cause),
        delay(testWaitDeadline(), "timed-out", {
          signal: waitController.signal,
        }),
      ]);
      expect(terminated).toBe(true);
      expect(caught).toBeInstanceOf(ExecFileOutputCancelledError);
      expect(getEventListeners(runtime.signal, "abort")).toEqual([]);
    } finally {
      waitController.abort();
      finishWorker?.({ stdout: "", stderr: "", exitCode: null });
      await pending.catch(() => undefined);
      await runtime.close();
    }
  });
});
