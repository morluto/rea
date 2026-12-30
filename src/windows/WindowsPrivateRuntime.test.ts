import { beforeEach, describe, expect, it, vi } from "vitest";
import { ArtifactReaderFailure } from "../resources/ArtifactReader.js";
import { bindArtifactFileCleanup } from "../resources/ArtifactFileOperation.js";
import { ProviderCleanupError } from "../domain/providerCleanupError.js";
import {
  RuntimeControlUnavailableError,
  runtimeControlCapabilityError,
} from "../domain/runtimeControlUnavailableError.js";

const nativeCall = vi.hoisted(() => vi.fn());
const nativeInspection = vi.hoisted(() => ({
  runtimeWriteTransient: true as boolean | undefined,
}));

vi.mock("./WindowsNativeLoader.js", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("./WindowsNativeLoader.js")>();
  return {
    ...actual,
    requireWindowsNativeAuthority: () => ({
      call: nativeCall,
      inspection: nativeInspection,
    }),
  };
});

import {
  WindowsPrivateRuntime,
  WindowsRuntimeWriteTransientUnavailableError,
  WindowsSnapshotCancelledError,
  windowsPrivateRuntime,
} from "./WindowsPrivateRuntime.js";

beforeEach(() => {
  nativeCall.mockReset();
  nativeInspection.runtimeWriteTransient = true;
});

const observation = {
  requestedPath: "C:\\rea-private",
  finalPath: "C:\\rea-private",
  filesystem: "NTFS",
  volumeSerial: "0123456789abcdef",
  fileId: "0123456789abcdef0123456789abcdef",
  size: 0,
  directory: true,
  path: "C:\\rea-private",
  handle: {},
  privateDacl: true,
};

const calls = (operation: string) =>
  nativeCall.mock.calls.filter(([called]) => called === operation).length;

const firstFails = (failure: unknown) => {
  let failed = false;
  return () => {
    if (failed) return null;
    failed = true;
    throw failure;
  };
};

const openRuntime = (
  behavior: Readonly<Record<string, () => unknown>> = {},
) => {
  const operations: string[] = [];
  const responses: Readonly<Record<string, () => unknown>> = {
    runtime_create: () => observation,
    runtime_open: () => admittedFile,
    read: () => Buffer.from("ok"),
    ...behavior,
  };
  nativeCall.mockImplementation((operation: string) => {
    operations.push(operation);
    return responses[operation]?.() ?? null;
  });
  return { runtime: WindowsPrivateRuntime.create("C:\\", "rea-"), operations };
};

const readFailureOf = (runtime: WindowsPrivateRuntime) => {
  try {
    runtime.readFile("endpoint", 64);
  } catch (cause: unknown) {
    if (cause instanceof ArtifactReaderFailure) return cause;
    throw cause;
  }
  throw new Error("Expected the admitted file read to fail");
};

const nativeFailure = (win32Code: number): Error =>
  Object.assign(new Error(`native close failed (${win32Code})`), {
    code: "ERR_REA_WINDOWS_NATIVE",
    win32Code,
  });

describe("Windows private runtime cleanup retry", () => {
  it("retries a transient sharing conflict through the same owned close", async () => {
    const conflict = nativeFailure(32);
    const { runtime } = openRuntime({ runtime_close: firstFails(conflict) });

    await runtime.close();

    expect(calls("runtime_close")).toBe(2);
    expect(() => windowsPrivateRuntime(observation.path)).toThrow(
      /No native private runtime/u,
    );
  });

  it.each([
    ["a native access denial", nativeFailure(5)],
    [
      "a POSIX-style access denial",
      Object.assign(new Error("access denied"), {
        code: "EACCES",
        win32Code: 32,
      }),
    ],
    [
      "a native error with string code 32",
      Object.assign(new Error("sharing conflict"), {
        code: "ERR_REA_WINDOWS_NATIVE",
        win32Code: "32",
      }),
    ],
    [
      "a native error without a Win32 code",
      Object.assign(new Error("native failure"), {
        code: "ERR_REA_WINDOWS_NATIVE",
      }),
    ],
    [
      "a missing-path error carrying a Win32 sharing code",
      Object.assign(new Error("path disappeared"), {
        code: "ENOENT",
        win32Code: 32,
      }),
    ],
    [
      "a nested cleanup detail carrying a Win32 sharing code",
      Object.assign(new Error("native failure"), {
        code: "ERR_REA_WINDOWS_NATIVE",
        cleanup: { win32Code: 32 },
      }),
    ],
  ] as const)(
    "does not retry %s and retains the owner for a later close",
    async (_label, denied) => {
      const { runtime } = openRuntime({ runtime_close: firstFails(denied) });

      await expect(runtime.close()).rejects.toBe(denied);
      expect(calls("runtime_close")).toBe(1);
      expect(windowsPrivateRuntime(observation.path)).toBe(runtime);
      await runtime.close();
      expect(calls("runtime_close")).toBe(2);
    },
  );

  it("shares one in-flight close across concurrent callers", async () => {
    const { runtime } = openRuntime({
      runtime_close: firstFails(nativeFailure(33)),
    });
    const first = runtime.close();
    const second = runtime.close();

    await expect(Promise.all([first, second])).resolves.toEqual([
      undefined,
      undefined,
    ]);
    expect(calls("runtime_close")).toBe(2);
  });

  it("retains the exact final native error and owner when conflicts persist", async () => {
    const conflict = nativeFailure(32);
    const { runtime } = openRuntime({
      runtime_close: () => {
        throw conflict;
      },
    });

    await expect(runtime.close()).rejects.toBe(conflict);

    expect(calls("runtime_close")).toBe(10);
    expect(windowsPrivateRuntime(observation.path)).toBe(runtime);
    nativeCall.mockImplementation((operation: string) =>
      operation === "runtime_create" ? observation : null,
    );
    await runtime.close();
  });
});

const admittedFileIdentity = {
  requestedPath: "C:\\rea-private\\endpoint",
  finalPath: "C:\\rea-private\\endpoint",
  filesystem: "NTFS" as const,
  volumeSerial: "0123456789abcdef",
  fileId: "fedcba9876543210fedcba9876543210",
  size: 2,
  directory: false,
};
const admittedFile = {
  ...admittedFileIdentity,
  handle: { kind: "admitted-file" },
};

describe("Windows private runtime transient write", () => {
  it.each([undefined, false])(
    "refuses missing/nonaffirmative transient-write support before native dispatch: %j",
    async (runtimeWriteTransient) => {
      nativeInspection.runtimeWriteTransient = runtimeWriteTransient;
      const { runtime, operations } = openRuntime();
      try {
        let cause: unknown;
        try {
          runtime.writeTransientFile("job.source", "source-bytes");
        } catch (error: unknown) {
          cause = error;
        }
        expect(cause).toBeInstanceOf(
          WindowsRuntimeWriteTransientUnavailableError,
        );
        expect(cause).toBeInstanceOf(RuntimeControlUnavailableError);
        expect(cause).toMatchObject({
          code: "windows-native-control-unavailable",
          control: "runtime-write-transient",
          retryable: false,
          remediationAction: expect.stringContaining(
            "Matching package version alone is insufficient",
          ),
        });
        if (!(cause instanceof RuntimeControlUnavailableError)) throw cause;
        expect(
          runtimeControlCapabilityError(
            "javascript-static",
            "analyze_javascript_application",
            cause,
          ),
        ).toMatchObject({
          _tag: "AnalysisCapabilityUnavailableError",
          retryable: false,
          remediationAction: expect.stringContaining(
            "Build the Windows native artifact from this exact source checkout",
          ),
        });
        expect(operations).toEqual(["runtime_create"]);
        runtime.writeFile("descriptor.json", "fixture");
        expect(operations).toEqual(["runtime_create", "runtime_write"]);
      } finally {
        await runtime.close();
      }
      expect(operations).toEqual([
        "runtime_create",
        "runtime_write",
        "runtime_close",
      ]);
    },
  );
  it("keeps transient staging apart from immutable writes", async () => {
    const { runtime, operations } = openRuntime();

    runtime.writeFile("descriptor.json", "fixture");
    runtime.writeTransientFile("job.source", "source-bytes");

    expect(operations).toEqual([
      "runtime_create",
      "runtime_write",
      "runtime_write_transient",
    ]);
    expect(nativeCall).toHaveBeenCalledWith("runtime_write_transient", [
      observation.handle,
      "job.source",
      Buffer.from("source-bytes"),
    ]);
    await runtime.close();
  });
});

describe("Windows private runtime admitted file close", () => {
  it("retries the same file wrapper before the runtime tree walk", async () => {
    const failure = nativeFailure(5);
    const { runtime, operations } = openRuntime({ close: firstFails(failure) });
    const readFailure = readFailureOf(runtime);
    expect(readFailure.cleanup?.resources).toEqual([
      admittedFile.requestedPath,
    ]);
    expect(readFailure.partialObservation).toBeUndefined();
    const cleanup = new ProviderCleanupError(
      "ghidra",
      readFailure.cleanup?.resources ?? [],
      {},
      { cause: readFailure },
    );
    bindArtifactFileCleanup(readFailure, cleanup);
    expect(cleanup.cleanupIncomplete).toBe(true);
    await runtime.close();
    expect(cleanup.cleanupIncomplete).toBe(false);

    expect(calls("close")).toBe(2);
    expect(operations).toEqual([
      "runtime_create",
      "runtime_open",
      "read",
      "close",
      "close",
      "runtime_close",
    ]);
  });

  it("does not walk the runtime while the admitted file close is still failing", async () => {
    const denied = nativeFailure(5);
    const { runtime, operations } = openRuntime({
      close: () => {
        throw denied;
      },
    });
    const readFailure = readFailureOf(runtime);
    expect(readFailure.cleanup?.resources).toEqual([
      admittedFile.requestedPath,
    ]);

    await expect(runtime.close()).rejects.toBe(denied);

    expect(operations).toEqual([
      "runtime_create",
      "runtime_open",
      "read",
      "close",
      "close",
    ]);
    expect(windowsPrivateRuntime(observation.path)).toBe(runtime);
    nativeCall.mockImplementation((operation: string) => {
      operations.push(operation);
      if (operation === "runtime_create") return observation;
      if (operation === "runtime_open") return admittedFile;
      if (operation === "read") return Buffer.from("ok");
      return null;
    });
    await runtime.close();
    expect(operations.slice(-2)).toEqual(["close", "runtime_close"]);
    expect(() => windowsPrivateRuntime(observation.path)).toThrow(
      /No native private runtime/u,
    );
  });
});

it.each([995, 5])(
  "classifies native snapshot code %i independently of a late abort",
  async (code) => {
    const controller = new AbortController();
    const failure = nativeFailure(code);
    const { runtime } = openRuntime({
      runtime_snapshot: () => Promise.reject(failure),
    });
    const pending = runtime.snapshot(
      "C:\\target.bin",
      "target.bin",
      controller.signal,
    );
    controller.abort(null);
    const result: unknown = await pending.catch((cause: unknown) => cause);
    if (code === 995) {
      expect(result).toBeInstanceOf(WindowsSnapshotCancelledError);
      expect(result).toMatchObject({ reason: null, cause: failure });
    } else expect(result).toBe(failure);
    await runtime.close();
  },
);

it.each(["valid", "oversized", "oversized-close-failed"] as const)(
  "observes a %s Windows Ghidra endpoint through its owning runtime",
  async (kind) => {
    const { observeGhidraEndpoint } =
      await import("../ghidra/GhidraTransport.js");
    const valid = Buffer.from('{"host":"127.0.0.1","port":65535}\n');
    const operations: string[] = [];
    let fileCloses = 0;
    nativeCall.mockImplementation((operation: string) => {
      operations.push(operation);
      if (operation === "runtime_create") return observation;
      if (operation === "runtime_open")
        return {
          ...admittedFile,
          size: kind === "valid" ? valid.length : valid.length + 1,
        };
      if (operation === "read") return valid;
      if (
        operation === "close" &&
        kind === "oversized-close-failed" &&
        fileCloses++ === 0
      )
        throw nativeFailure(5);
      return null;
    });
    const runtime = WindowsPrivateRuntime.create("C:\\", "rea-");
    try {
      const result = await observeGhidraEndpoint(
        {
          transport: "authenticated-loopback-tcp",
          path: admittedFile.requestedPath,
        },
        { platform: "win32" },
      );
      if (kind === "valid")
        expect(result).toEqual({
          ok: true,
          value: { host: "127.0.0.1", port: 65535 },
        });
      else {
        expect(result).toMatchObject({
          ok: false,
          error: {
            kind: "start",
            message: "Ghidra TCP endpoint is invalid",
            cause: { reason: "limit" },
          },
        });
        expect(operations).not.toContain("read");
        if (kind === "oversized-close-failed") {
          if (result.ok) throw new Error("Expected endpoint admission failure");
          const cleanup = result.error.cleanupFailure;
          expect(cleanup?.cleanupIncomplete).toBe(true);
          expect(cleanup?.cleanupResources).toEqual([
            admittedFile.requestedPath,
          ]);
          expect(windowsPrivateRuntime(observation.path)).toBe(runtime);
          await runtime.close();
          expect(cleanup?.cleanupIncomplete).toBe(false);
        }
      }
      expect(operations).toContain("close");
    } finally {
      await runtime.close();
    }
  },
);

it("seals runtime admission as cleanup begins", async () => {
  const { runtime, operations } = openRuntime();
  const closing = runtime.close();
  expect(() => runtime.readFile("endpoint", 64)).toThrow(
    "Windows private runtime cleanup is in progress or complete",
  );
  await expect(runtime.snapshot("C:\\input", "snapshot")).rejects.toMatchObject(
    { message: "Windows private runtime cleanup is in progress or complete" },
  );
  expect(operations).not.toContain("runtime_open");
  expect(operations).not.toContain("runtime_snapshot");
  await closing;
});

it("keeps runtime cleanup retryable and admission sealed after a file owner releases", async () => {
  const fileFailure = nativeFailure(5);
  const runtimeFailure = nativeFailure(5);
  const { runtime } = openRuntime({
    close: firstFails(fileFailure),
    runtime_close: firstFails(runtimeFailure),
  });
  const reported = readFailureOf(runtime);
  const cleanup = new ProviderCleanupError(
    "ghidra",
    reported.cleanup?.resources ?? [],
    {},
    { cause: reported },
  );
  bindArtifactFileCleanup(reported, cleanup);
  await expect(runtime.close()).rejects.toBe(runtimeFailure);
  expect(cleanup.cleanupIncomplete).toBe(false);
  expect(windowsPrivateRuntime(observation.path)).toBe(runtime);
  expect(() => runtime.readFile("endpoint", 64)).toThrow(
    "Windows private runtime cleanup is in progress or complete",
  );
  await runtime.close();
  expect(calls("close")).toBe(2);
  expect(calls("runtime_close")).toBe(2);
  expect(() => windowsPrivateRuntime(observation.path)).toThrow(
    `No native private runtime owns ${observation.path}`,
  );
});

it.each(["before admission", "while pending"])(
  "forwards snapshot cancellation once when aborted %s",
  async (timing) => {
    const controller = new AbortController();
    controller.signal.addEventListener("abort", (event) => {
      event.stopImmediatePropagation();
    });
    const failure = nativeFailure(995);
    let stop!: () => void;
    const copy = new Promise<never>((_, reject) => {
      stop = () => reject(failure);
    });
    const { runtime } = openRuntime({
      runtime_snapshot: () => copy,
      runtime_snapshot_cancel: stop,
    });
    if (timing === "before admission") controller.abort(null);
    const pending = runtime.snapshot(
      "C:\\target.bin",
      "target.bin",
      controller.signal,
    );
    try {
      if (timing === "while pending") controller.abort(null);
      expect(nativeCall).toHaveBeenCalledWith("runtime_snapshot_cancel", [
        observation.handle,
      ]);
      await expect(pending).rejects.toMatchObject({
        reason: null,
        cause: failure,
      });
      expect(
        nativeCall.mock.calls.filter(
          ([operation]) => operation === "runtime_snapshot_cancel",
        ),
      ).toHaveLength(1);
    } finally {
      stop();
      await pending.catch(() => undefined);
      await runtime.close();
    }
  },
);

it("does not cancel a later snapshot when an earlier caller aborts", async () => {
  const controller = new AbortController();
  const copied = {
    sha256: "a".repeat(64),
    source: admittedFileIdentity,
    snapshot: admittedFileIdentity,
  };
  let completeCopy!: () => void;
  let cancelCopy!: () => void;
  const nextCopy = new Promise<typeof copied>((resolve, reject) => {
    completeCopy = () => resolve(copied);
    cancelCopy = () => reject(nativeFailure(995));
  });
  nativeCall.mockImplementation(
    (operation: string, args: readonly unknown[]) => {
      if (operation === "runtime_create") return observation;
      if (operation === "runtime_snapshot")
        return args[2] === "first.bin" ? copied : nextCopy;
      if (operation === "runtime_snapshot_cancel") cancelCopy();
      return null;
    },
  );
  const runtime = WindowsPrivateRuntime.create("C:\\", "rea-");
  try {
    await expect(
      runtime.snapshot("C:\\target.bin", "first.bin", controller.signal),
    ).resolves.toEqual(copied);
    const pending = runtime.snapshot("C:\\target.bin", "second.bin");
    controller.abort(null);
    completeCopy();
    await expect(pending).resolves.toEqual(copied);
    expect(nativeCall).not.toHaveBeenCalledWith("runtime_snapshot_cancel", [
      observation.handle,
    ]);
  } finally {
    completeCopy();
    await runtime.close();
  }
});
