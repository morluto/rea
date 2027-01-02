import { getEventListeners } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import { describe, expect, it, vi } from "vitest";

import { createDeferred } from "../../tests/fixtures/deferred.js";
import { closedAfterTest } from "../../tests/support/closedAfterTest.js";
import { testWaitDeadline } from "../../tests/support/testWait.js";
import {
  windowsObservationAuthority as authorityWith,
  windowsAuthorityWithBrokenStdin,
  windowsObservationPeTarget,
} from "../../tests/fixtures/windowsNativeObservation.js";

import { currentRouteCapability } from "../application/binary/BinarySessionStatus.js";
import { AnalysisCapabilityUnavailableError } from "../domain/analysisErrorCore.js";
import { ExecFileOutputCancelledError } from "../process/ExecFileOutput.js";
import { WindowsNativeAuthorityUnavailableError } from "../windows/WindowsNativeLoader.js";
import {
  createWindowsNativeUiHelperRuntime,
  type OwnedWindowsUiWorker,
  type WindowsUiWorkerLauncher,
} from "./NativeWindowsUiHelperRuntime.js";
import { NativeUiProvider } from "./NativeUiProvider.js";
import { nativeUiCapabilities } from "./NativeUiProviderMetadata.js";
import type { BinaryTarget } from "../domain/binaryTargetTypes.js";

const peTarget = windowsObservationPeTarget("b".repeat(64));

const REQUEST = { pid: 42, window_id: 100 };

const uiRuntime = (
  launcher?: WindowsUiWorkerLauncher,
  timeoutMs = 5000,
  authority = authorityWith({ nativeUi: true, protocolStdin: true }),
) =>
  createWindowsNativeUiHelperRuntime(
    "observe_native_ui",
    {},
    timeoutMs,
    () => authority,
    launcher,
  );

const answeredWorker = (
  result: object,
  cleanup: OwnedWindowsUiWorker["cleanup"] = async () => ({
    cleaned: true,
    signaled: false,
  }),
): OwnedWindowsUiWorker => ({
  resourceId: "windows-native-ui-worker:1001",
  result: Promise.resolve({
    stdout: JSON.stringify({ ok: true, result }),
    stderr: "",
    exitCode: 0,
  }),
  cleanup,
});

const unansweredWorker = (exitsOnCleanup: boolean) => {
  const started = createDeferred<void>();
  const result = createDeferred<Awaited<OwnedWindowsUiWorker["result"]>>();
  const exit = () => result.resolve({ stdout: "", stderr: "", exitCode: null });
  const cleanup = vi.fn(async () => {
    if (exitsOnCleanup) exit();
    return { cleaned: true as const, signaled: true };
  });
  const launcher: WindowsUiWorkerLauncher = () => {
    started.resolve();
    return {
      resourceId: "windows-native-ui-worker:1002",
      result: result.promise,
      cleanup,
    };
  };
  return { launcher, started: started.promise, cleanup, exit };
};

describe("Windows native UI helper runtime", () => {
  it("refuses observation when the loaded Windows addon lacks nativeUi support", async () => {
    const launcher = vi.fn();
    const runtime = uiRuntime(
      launcher,
      5000,
      authorityWith({ protocolStdin: true }),
    );
    await expect(runtime.invoke(REQUEST)).rejects.toThrow(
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
    const authority = authorityWith({ nativeUi: true, protocolStdin: true });
    const cleanup = vi.fn(async () => ({
      cleaned: true as const,
      signaled: false,
    }));
    const launcher: WindowsUiWorkerLauncher = (payload) => {
      expect(payload.addonPath).toBe(authority.imagePath);
      expect(payload.addonIdentity).toEqual(authority.imageIdentity);
      expect(payload.request).toMatchObject({
        ...REQUEST,
        timeout_ms: expect.any(Number),
      });
      return answeredWorker({ marker: "ok" }, cleanup);
    };

    const runtime = uiRuntime(launcher, 5000, authority);
    expect(runtime.resources()).toEqual([]);
    const response = await runtime.invoke(REQUEST);
    expect(response).toEqual({ ok: true, result: { marker: "ok" } });
    expect(cleanup).toHaveBeenCalledOnce();
    expect(runtime.resources()).toEqual([]);
    expect(getEventListeners(runtime.signal, "abort")).toEqual([]);
    await runtime.close();
  });

  it.each([
    ["exits on cleanup", true],
    ["never settles", false],
  ])(
    "stops waiting on abort and preserves the caller reason when the worker %s",
    async (_worker, exitsOnCleanup) => {
      const controller = new AbortController();
      const reason = { phase: "windows-ui-cancel" };
      const worker = unansweredWorker(exitsOnCleanup);
      const runtime = uiRuntime(worker.launcher);
      const pending = runtime.invoke(REQUEST, controller.signal);
      await worker.started;
      controller.abort(reason);
      const caught = await pending.catch((cause: unknown) => cause);
      expect(worker.cleanup).toHaveBeenCalled();
      expect(caught).toBeInstanceOf(ExecFileOutputCancelledError);
      expect((caught as ExecFileOutputCancelledError).cause).toBe(reason);
      await runtime.close();
    },
  );

  it("retains a Windows UI session handle when close fails until a later retry succeeds", async () => {
    let allowClean = false;
    const worker = answeredWorker({}, async () =>
      allowClean
        ? { cleaned: true, signaled: false }
        : { cleaned: false, reason: "controlled job cleanup failure" },
    );

    const runtime = uiRuntime(() => worker);
    await expect(runtime.invoke(REQUEST)).rejects.toThrow(
      "controlled job cleanup failure",
    );
    expect(runtime.resources()).toEqual(["windows-native-ui-worker:1001"]);
    await expect(runtime.close()).rejects.toThrow(
      "controlled job cleanup failure",
    );
    expect(runtime.cleanupLease.released).toBe(false);
    expect(runtime.resources()).toEqual(["windows-native-ui-worker:1001"]);
    allowClean = true;
    await runtime.close();
    expect(runtime.cleanupLease.released).toBe(true);
    expect(runtime.resources()).toEqual([]);
  });

  it("executes Windows PE observation end-to-end through NativeUiProvider", async () => {
    const launcher: WindowsUiWorkerLauncher = () =>
      answeredWorker({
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
    const client = closedAfterTest(provider.createClient(peTarget));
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
  });

  it("handles stdin pipe write failures through the owned rejection and cleanup path without uncaught errors", async () => {
    const authority = windowsAuthorityWithBrokenStdin(
      { nativeUi: true, protocolStdin: true },
      "broken pipe during cancellation",
    );
    const runtime = uiRuntime(undefined, 5000, authority);
    await expect(runtime.invoke(REQUEST)).rejects.toThrow(
      "broken pipe during cancellation",
    );
    expect(authority.call).toHaveBeenCalledWith(
      "process_terminate",
      expect.anything(),
    );
    expect(authority.call).toHaveBeenCalledWith(
      "process_close",
      expect.anything(),
    );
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
      return answeredWorker({});
    };
    const runtime = uiRuntime(launcher, 180_000);
    await runtime.invoke(REQUEST);
    expect(typeof observedTimeoutMs).toBe("number");
    expect(observedTimeoutMs as number).toBeGreaterThan(60_000);
    expect(observedTimeoutMs as number).toBeLessThanOrEqual(180_000);
    await runtime.close();
  });

  it("aborts an in-flight Windows UI invocation when an earlier listener stops propagation on the runtime signal", async () => {
    const worker = unansweredWorker(true);
    const runtime = uiRuntime(worker.launcher, 30);
    const waitController = new AbortController();
    runtime.signal.addEventListener(
      "abort",
      (event) => event.stopImmediatePropagation(),
      { once: true },
    );
    const pending = runtime.invoke(REQUEST);
    void pending.catch(() => undefined);
    try {
      await worker.started;
      const caught = await Promise.race([
        pending.catch((cause: unknown) => cause),
        delay(testWaitDeadline(), "timed-out", {
          signal: waitController.signal,
        }),
      ]);
      expect(worker.cleanup).toHaveBeenCalled();
      expect(caught).toBeInstanceOf(ExecFileOutputCancelledError);
      expect(getEventListeners(runtime.signal, "abort")).toEqual([]);
    } finally {
      waitController.abort();
      worker.exit();
      await pending.catch(() => undefined);
      await runtime.close();
    }
  });
});
