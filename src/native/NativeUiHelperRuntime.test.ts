import { fileURLToPath } from "node:url";
import type { BinaryTarget } from "../domain/binaryTargetTypes.js";
import { beforeEach, expect, it, vi } from "vitest";
import {
  ExecFileOutputCancelledError,
  execFileOutput,
} from "../process/ExecFileOutput.js";
import {
  findPackagedDarwinHelper,
  PackagedDarwinHelperError,
} from "../process/packagedDarwinHelper.js";
import { createNativeUiHelperRuntime } from "./NativeUiHelperRuntime.js";
import { observeNativeUi } from "./NativeUiObservation.js";
import { DEFAULT_NATIVE_UI_DEADLINE_MS } from "../domain/native/nativeDeadlines.js";

vi.mock("../process/packagedDarwinHelper.js", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("../process/packagedDarwinHelper.js")
  >()),
  findPackagedDarwinHelper: vi.fn(),
}));

beforeEach(() => {
  vi.mocked(findPackagedDarwinHelper).mockReset();
  vi.mocked(execFileOutput).mockReset();
});

vi.mock("../process/ExecFileOutput.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../process/ExecFileOutput.js")>()),
  execFileOutput: vi.fn(),
}));

const installedHelper = fileURLToPath(
  new URL("../../bridge/native/rea-native-ui", import.meta.url),
);
const target: BinaryTarget = {
  path: "/fixture/App",
  sha256: "a".repeat(64),
  kind: "executable",
  format: "mach-o",
  architecture: "arm64",
  availableArchitectures: ["arm64"],
};
const observationInput = { pid: 1, window_id: 2, screenshot: false };

const emptyCapture = {
  stdout: "",
  stderr: "",
  stdoutBytes: 0,
  stderrBytes: 0,
};
const helperCapture = {
  stdout: JSON.stringify({ ok: true }),
  stderr: "",
  stdoutBytes: 11,
  stderrBytes: 0,
};

it.each([250_000, undefined])(
  "uses the selected UI deadline for both helper subprocesses: %s",
  async (deadlineMs) => {
    vi.mocked(execFileOutput)
      .mockResolvedValueOnce(emptyCapture)
      .mockResolvedValueOnce(helperCapture);
    const runtime =
      deadlineMs === undefined
        ? createNativeUiHelperRuntime({})
        : createNativeUiHelperRuntime({}, deadlineMs);
    try {
      await runtime.invoke({ pid: 1 });
    } finally {
      await runtime.close();
    }
    const expected = deadlineMs ?? DEFAULT_NATIVE_UI_DEADLINE_MS;
    const calls = vi.mocked(execFileOutput).mock.calls;
    expect(calls).toHaveLength(2);
    expect(calls[0]?.[0]).toBe("/usr/bin/xcrun");
    expect(calls[0]?.[2]).toMatchObject({
      timeout: expected,
      stopSignal: "SIGINT",
    });
    expect(calls[1]?.[2]).toMatchObject({
      timeout: expected,
      stopSignal: "SIGTERM",
    });
  },
);

it("runs the packaged UI helper without allocating a compile root", async () => {
  vi.mocked(findPackagedDarwinHelper).mockImplementationOnce((path) => path);
  const runtime = createNativeUiHelperRuntime({});
  try {
    const initial = {
      window: {
        pid: observationInput.pid,
        window_id: observationInput.window_id,
        executable: target.path,
        launch_time: 1,
        title: "Fixture",
      },
      nodes: [],
      screenshot: null,
      gaps: [],
      truncated: false,
    };
    const stdout = JSON.stringify({ ok: true, result: initial });
    vi.mocked(execFileOutput).mockResolvedValueOnce({
      ...emptyCapture,
      stdout,
      stdoutBytes: Buffer.byteLength(stdout),
    });
    await expect(
      observeNativeUi(target, "observe_native_ui", observationInput, {
        environment: {},
        platform: "darwin",
        runtime,
      }),
    ).resolves.toMatchObject({ ok: true, value: { initial } });
    expect(runtime.resources()).toEqual([]);
  } finally {
    await runtime.close();
  }
  expect(vi.mocked(execFileOutput)).toHaveBeenCalledExactlyOnceWith(
    installedHelper,
    [expect.stringContaining('"window_id":2')],
    expect.objectContaining({ stopSignal: "SIGTERM" }),
  );
});

it("cancels a queued invocation without starting or poisoning preparation", async () => {
  const runtime = createNativeUiHelperRuntime({});
  const controller = new AbortController();
  const reason = new Error("caller cancelled");
  try {
    const queued = runtime.invoke({ pid: 1 }, controller.signal);
    controller.abort(reason);
    await expect(queued).rejects.toBeInstanceOf(ExecFileOutputCancelledError);
    await expect(queued).rejects.toHaveProperty("cause", reason);
    expect(findPackagedDarwinHelper).not.toHaveBeenCalled();
    expect(execFileOutput).not.toHaveBeenCalled();
    expect(runtime.resources()).toEqual([]);

    vi.mocked(execFileOutput)
      .mockResolvedValueOnce(emptyCapture)
      .mockResolvedValueOnce(helperCapture);
    await expect(runtime.invoke({ pid: 1 })).resolves.toEqual({ ok: true });
  } finally {
    await runtime.close();
  }
});

it.each([
  {
    title: "launch failure",
    code: "ENOEXEC",
    spawnFailed: true,
    recovery: "Reinstall REA",
  },
  {
    title: "execution failure",
    code: 1,
    spawnFailed: false,
    recovery: "macOS permissions",
  },
])(
  "reports a packaged helper $title without invoking the compiler",
  async ({ code, spawnFailed, recovery }) => {
    const failure = Object.assign(new Error("helper failed"), {
      code,
      spawnFailed,
      stdout: "",
      stderr: "",
    });
    vi.mocked(findPackagedDarwinHelper).mockImplementationOnce((path) => path);
    vi.mocked(execFileOutput).mockRejectedValueOnce(failure);
    const runtime = createNativeUiHelperRuntime({});
    try {
      const invocation = runtime.invoke({ pid: 1 });
      await expect(invocation).rejects.toBeInstanceOf(
        PackagedDarwinHelperError,
      );
      await expect(invocation).rejects.toMatchObject({
        path: installedHelper,
        cause: failure,
        remediation: expect.stringContaining(recovery),
      });
      expect(execFileOutput).toHaveBeenCalledTimes(1);
    } finally {
      await runtime.close();
    }
  },
);

it.each([
  new ExecFileOutputCancelledError(new Error("capture cancelled")),
  Object.assign(new Error("capture timed out"), { code: "ETIMEDOUT" }),
])("preserves interruption from a packaged helper: %s", async (failure) => {
  Object.assign(failure, { stdout: "", stderr: "" });
  vi.mocked(findPackagedDarwinHelper).mockImplementationOnce((path) => path);
  vi.mocked(execFileOutput).mockRejectedValueOnce(failure);
  const runtime = createNativeUiHelperRuntime({});
  try {
    await expect(runtime.invoke({ pid: 1 })).rejects.toBe(failure);
  } finally {
    await runtime.close();
  }
});

it.each([
  { stdout: "{", reason: "invalid JSON" },
  { stdout: '{"ok":true,"result":{}}', reason: "window" },
])(
  "identifies the installed helper for malformed output: $reason",
  async ({ stdout, reason }) => {
    vi.mocked(findPackagedDarwinHelper).mockImplementationOnce((path) => path);
    vi.mocked(execFileOutput).mockResolvedValueOnce({
      ...emptyCapture,
      stdout,
      stdoutBytes: Buffer.byteLength(stdout),
    });

    const result = await observeNativeUi(
      target,
      "observe_native_ui",
      observationInput,
      { environment: {}, platform: "darwin" },
    );

    expect(result).toMatchObject({
      ok: false,
      error: {
        _tag: "ProviderAdapterError",
        diagnostics: {
          helper_path: installedHelper,
          reason: expect.stringContaining(reason),
          remediation: "Reinstall REA for this host.",
        },
      },
    });
    expect(execFileOutput).toHaveBeenCalledTimes(1);
  },
);
