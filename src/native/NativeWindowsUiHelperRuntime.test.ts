import { describe, expect, it, vi } from "vitest";

import { AnalysisCapabilityUnavailableError } from "../domain/analysisErrorCore.js";
import { ExecFileOutputCancelledError } from "../process/ExecFileOutput.js";
import {
  WindowsNativeAuthorityUnavailableError,
  type WindowsNativeAuthority,
} from "../windows/WindowsNativeLoader.js";
import { createWindowsNativeUiHelperRuntime } from "./NativeWindowsUiHelperRuntime.js";
import { NativeUiProvider } from "./NativeUiProvider.js";
import type { BinaryTarget } from "../domain/binaryTargetTypes.js";

const authorityWith = (
  call: WindowsNativeAuthority["call"],
  nativeUi?: true,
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
    ...(nativeUi === true ? { nativeUi: true } : {}),
  },
});

const peTarget: BinaryTarget = {
  path: "C:\\Program Files\\Demo\\Demo.exe",
  sha256: "b".repeat(64),
  kind: "executable",
  format: "pe",
  architecture: "x86_64",
  availableArchitectures: ["x86_64"],
  executableRole: "application",
  managed: false,
};

describe("Windows native UI helper runtime", () => {
  it("refuses observation when the loaded Windows addon lacks nativeUi support", async () => {
    const call = vi.fn();
    const runtime = createWindowsNativeUiHelperRuntime(
      "observe_native_ui",
      5000,
      () => authorityWith(call),
    );
    await expect(runtime.invoke({ pid: 1, window_id: 2 })).rejects.toThrow(
      AnalysisCapabilityUnavailableError,
    );
    expect(call).not.toHaveBeenCalled();
    await runtime.close();
  });

  it("maps unavailable Windows native authority into AnalysisCapabilityUnavailableError", async () => {
    const runtime = createWindowsNativeUiHelperRuntime(
      "observe_native_ui",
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

  it("creates, observes, and closes a Windows UI session handle cleanly", async () => {
    const session = { opaque: true };
    const seen: string[] = [];
    const authority = authorityWith((operation, args) => {
      seen.push(operation);
      if (operation === "ui_session_create") return session;
      if (operation === "ui_observe") {
        expect(args[0]).toBe(session);
        expect(args[1]).toMatchObject({
          pid: 42,
          window_id: 100,
          timeout_ms: expect.any(Number),
        });
        return Promise.resolve({ ok: true, result: { marker: "ok" } });
      }
      if (operation === "ui_session_close") {
        expect(args[0]).toBe(session);
        return null;
      }
      throw new Error(`Unexpected op: ${operation}`);
    }, true);

    const runtime = createWindowsNativeUiHelperRuntime(
      "observe_native_ui",
      5000,
      () => authority,
    );
    expect(runtime.resources()).toEqual([]);
    const response = await runtime.invoke({ pid: 42, window_id: 100 });
    expect(response).toEqual({ ok: true, result: { marker: "ok" } });
    expect(runtime.resources()).toEqual(["windows-native-ui-session"]);
    await runtime.close();
    expect(runtime.resources()).toEqual([]);
    expect(seen).toEqual([
      "ui_session_create",
      "ui_observe",
      "ui_session_cancel",
      "ui_session_close",
    ]);
  });

  it("cancels an in-flight Windows UI session and preserves the caller abort reason", async () => {
    const session = { opaque: true };
    const controller = new AbortController();
    const reason = { phase: "windows-ui-cancel" };
    let rejectObserve: ((error: unknown) => void) | undefined;
    let markStarted: (() => void) | undefined;
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    let cancelled = false;
    const authority = authorityWith((operation) => {
      if (operation === "ui_session_create") return session;
      if (operation === "ui_observe") {
        markStarted?.();
        return new Promise((_resolve, reject) => {
          rejectObserve = reject;
        });
      }
      if (operation === "ui_session_cancel") {
        cancelled = true;
        const aborted = Object.assign(new Error("aborted"), { win32Code: 995 });
        rejectObserve?.(aborted);
        return null;
      }
      if (operation === "ui_session_close") return null;
      throw new Error(`Unexpected op: ${operation}`);
    }, true);

    const runtime = createWindowsNativeUiHelperRuntime(
      "observe_native_ui",
      5000,
      () => authority,
    );
    const pending = runtime.invoke(
      { pid: 42, window_id: 100 },
      controller.signal,
    );
    await started;
    controller.abort(reason);
    const caught = await pending.catch((cause: unknown) => cause);
    expect(cancelled).toBe(true);
    expect(caught).toBeInstanceOf(ExecFileOutputCancelledError);
    expect((caught as ExecFileOutputCancelledError).cause).toBe(reason);
    await runtime.close();
  });

  it("retains a Windows UI session handle when close fails until a later retry succeeds", async () => {
    const session = { opaque: true };
    let allowClose = false;
    const authority = authorityWith((operation) => {
      if (operation === "ui_session_create") return session;
      if (operation === "ui_observe")
        return Promise.resolve({ ok: true, result: {} });
      if (operation === "ui_session_cancel") return null;
      if (operation === "ui_session_close") {
        if (!allowClose) throw new Error("controlled session close failure");
        return null;
      }
      throw new Error(`Unexpected op: ${operation}`);
    }, true);

    const runtime = createWindowsNativeUiHelperRuntime(
      "observe_native_ui",
      5000,
      () => authority,
    );
    await runtime.invoke({ pid: 42, window_id: 100 });
    await expect(runtime.close()).rejects.toThrow(
      "controlled session close failure",
    );
    expect(runtime.cleanupLease.released).toBe(false);
    expect(runtime.resources()).toEqual(["windows-native-ui-session"]);
    allowClose = true;
    await runtime.close();
    expect(runtime.cleanupLease.released).toBe(true);
    expect(runtime.resources()).toEqual([]);
  });

  it("executes Windows PE observation end-to-end through NativeUiProvider", async () => {
    const session = { opaque: true };
    const authority = authorityWith((operation) => {
      if (operation === "ui_session_create") return session;
      if (operation === "ui_observe") {
        return Promise.resolve({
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
        });
      }
      if (operation === "ui_session_cancel" || operation === "ui_session_close")
        return null;
      throw new Error(`Unexpected op: ${operation}`);
    }, true);

    const provider = new NativeUiProvider({}, "win32", () => authority);
    expect(provider.capabilities().every((cap) => cap.available)).toBe(true);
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
});
