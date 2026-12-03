import { EventEmitter } from "node:events";
import { open, writeFile, type FileHandle } from "node:fs/promises";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { projectAnalysisError } from "../domain/analysisErrorProjection.js";
import { ProviderCleanupError } from "../domain/providerCleanupError.js";
import { NativeMacOSProvider } from "./NativeMacOSProvider.js";
import {
  NativeCommandFailure,
  XcrunCommandRunner,
} from "../providers/NativeCommandRunner.js";
import { ProviderProcessSupervisor } from "../process/ProviderProcess.js";
import { err } from "../domain/result.js";
import { primaryAnalysisError } from "../domain/analysisErrorBase.js";
import { decodeLimit } from "../domain/parseFailure.js";
import {
  NativeFixtureRunner,
  nativeMachoTargetForFile,
} from "../../tests/fixtures/nativeCommands.js";
import { createTestTempDirectory } from "../../tests/fixtures/temporaryDirectory.js";
import { inspectionImage } from "./NativeMachoInspection.fixture.js";

const commandBudgetFailure = () =>
  decodeLimit("macho", "Controlled load-command record allowance", {
    name: "macho_load_command_records",
    maximum: 23,
  });

const control = vi.hoisted(() => ({
  read: undefined as undefined | (() => Promise<never>),
}));

it.each(
  (["inspect_macho", "list_architectures"] as const).flatMap((operation) =>
    [false, true].map((cancelDuringClose) => ({
      operation,
      cancelDuringClose,
    })),
  ),
)(
  "retains verified $operation evidence through close retry (late cancellation: $cancelDuringClose)",
  async ({ operation, cancelDuringClose }) => {
    const root = await createTestTempDirectory("rea-macho-completed-close-");
    const path = join(root, "fixture.macho");
    await writeFile(path, inspectionImage());
    const target = await nativeMachoTargetForFile(path);
    const probe = await open(path, "r");
    const prototype = Object.getPrototypeOf(probe) as FileHandle;
    await probe.close();
    const client = new NativeMacOSProvider(
      {},
      new NativeFixtureRunner({
        lipo: `Non-fat file: ${path} is architecture: arm64\n`,
      }),
      "darwin",
    ).createClient(target);
    const controller = new AbortController();
    const reason = new Error("cancelled during descriptor close");
    const state = { failing: true, attempts: 0 };
    const original = prototype.stat;
    const stat = vi
      .spyOn(prototype, "stat")
      .mockImplementationOnce(async function (
        this: FileHandle,
        ...args: Parameters<FileHandle["stat"]>
      ) {
        const close = this.close.bind(this);
        this.close = async () => {
          state.attempts += 1;
          if (state.failing) {
            if (cancelDuringClose) controller.abort(reason);
            throw new Error("controlled descriptor close failure");
          }
          await close();
        };
        return Reflect.apply(original, this, args);
      });
    onTestFinished(async () => {
      stat.mockRestore();
      state.failing = false;
      await client.close();
    });
    const result = await client.execute(
      operation,
      { native_command_timeout_ms: 5000 },
      { signal: controller.signal },
    );
    if (result.ok) throw new Error("Expected cleanup failure");
    expect(result.error).toBeInstanceOf(ProviderCleanupError);
    if (!(result.error instanceof ProviderCleanupError))
      throw new Error("Expected provider cleanup failure");
    expect(result.error.cleanupIncomplete).toBe(true);
    expect(result.error.cleanupResources).toEqual([path]);
    expect(result.error.partialObservation).toMatchObject({
      operation,
      parameters: { native_command_timeout_ms: 5000 },
      subject: { local_path: path, identity: { sha256: target.sha256 } },
      normalized_result: { provenance: expect.any(Array) },
      locations: expect.any(Array),
    });
    if (cancelDuringClose) {
      expect(result.error.completedObservation).toBeUndefined();
      expect(result.error.cleanupPrimary).toMatchObject({
        _tag: "AnalysisCancelledError",
        cause: reason,
        partialObservation: result.error.partialObservation,
      });
      expect(result.error.diagnostics?.previous_error).not.toHaveProperty(
        "details.partial_observation",
      );
    } else {
      expect(result.error.cleanupPrimary).toBeUndefined();
      expect(result.error.completedObservation).toEqual(
        result.error.partialObservation,
      );
    }
    expect(
      projectAnalysisError(result.error).details?.partial_observation,
    ).toEqual(result.error.partialObservation);
    state.failing = false;
    expect((await client.close()).ok).toBe(true);
    expect(state.attempts).toBe(2);
    expect(result.error.cleanupIncomplete).toBe(false);
    expect(result.error.partialObservation).toBeDefined();
    if (cancelDuringClose)
      expect(result.error.cleanupPrimary?.partialObservation).toEqual(
        result.error.partialObservation,
      );
  },
);

it.each(
  (["inspect_macho", "list_architectures"] as const).flatMap((operation) =>
    [false, true].map((producerFails) => ({ operation, producerFails })),
  ),
)(
  "retains the $operation producer outcome when cancellation arrives during successful close (producer fails: $producerFails)",
  async ({ operation, producerFails }) => {
    const root = await createTestTempDirectory("rea-macho-cancel-close-");
    const path = join(root, "fixture.macho");
    await writeFile(path, inspectionImage());
    const target = await nativeMachoTargetForFile(path);
    const probe = await open(path, "r");
    const prototype = Object.getPrototypeOf(probe) as FileHandle;
    await probe.close();
    const client = new NativeMacOSProvider(
      {},
      new NativeFixtureRunner({
        lipo: producerFails
          ? "unrecognized producer output\n"
          : `Non-fat file: ${path} is architecture: arm64\n`,
      }),
      "darwin",
    ).createClient(target);
    const controller = new AbortController();
    const reason = new Error("cancelled during successful close");
    const original = prototype.stat;
    const stat = vi
      .spyOn(prototype, "stat")
      .mockImplementationOnce(async function (
        this: FileHandle,
        ...args: Parameters<FileHandle["stat"]>
      ) {
        const close = this.close.bind(this);
        this.close = async () => {
          controller.abort(reason);
          await close();
        };
        return Reflect.apply(original, this, args);
      });
    onTestFinished(async () => {
      stat.mockRestore();
      await client.close();
    });
    const result = await client.execute(
      operation,
      {},
      { signal: controller.signal },
    );
    if (result.ok) throw new Error("Expected cancellation");
    expect(result.error).toMatchObject({
      _tag: "AnalysisCancelledError",
      cause: reason,
      cleanupIncomplete: false,
    });
    if (producerFails) {
      expect(result.error.partialObservation).toBeUndefined();
      expect(projectAnalysisError(result.error)).toMatchObject({
        details: {
          diagnostics: {
            previous_error: {
              code: "unreadable_output",
              details: {
                captured_output: { stdout: "unrecognized producer output\n" },
              },
            },
          },
        },
      });
    } else {
      expect(result.error.partialObservation).toMatchObject({
        operation,
        subject: { local_path: path, identity: { sha256: target.sha256 } },
        normalized_result: { provenance: expect.any(Array) },
      });
    }
    expect((await client.close()).ok).toBe(true);
  },
);
vi.mock("../domain/apple/machoCommandNames.js", async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import("../domain/apple/machoCommandNames.js")
    >();
  return {
    ...actual,
    readMachoCommandNames: (
      ...args: Parameters<typeof actual.readMachoCommandNames>
    ) =>
      control.read === undefined
        ? actual.readMachoCommandNames(...args)
        : control.read(),
  };
});

it("reports the projected load-command allowance for a bounded Mach-O read", async () => {
  const root = await createTestTempDirectory("rea-macho-projection-limit-");
  const path = join(root, "fixture.macho");
  const sections = 50_000;
  const segment = new Uint8Array(72 + 80 * sections);
  const header = new DataView(segment.buffer);
  header.setUint32(0, 0x19, true); // LC_SEGMENT_64
  header.setUint32(4, segment.length, true);
  header.setUint32(64, sections, true);
  await writeFile(path, inspectionImage({ commands: [segment] }));
  const target = await nativeMachoTargetForFile(path);
  const client = new NativeMacOSProvider(
    {},
    new NativeFixtureRunner({
      lipo: `Non-fat file: ${path} is architecture: arm64\n`,
    }),
    "darwin",
  ).createClient(target);
  onTestFinished(async () => {
    await client.close();
  });

  const result = await client.execute("inspect_macho", {});
  if (result.ok) throw new Error("Expected a Mach-O capacity refusal");
  expect(projectAnalysisError(result.error)).toMatchObject({
    code: "resource_constraint",
    retryable: false,
    details: {
      operation: "inspect_macho",
      resource: "memory",
      reason:
        "Mach-O load-command projected bytes exceed the retained output budget",
      reported_limits: {
        boundary: "macho_load_command_projected_bytes",
        maximum: 64 * 1024 * 1024,
      },
    },
  });
  expect(result.error.cleanupIncomplete).toBe(false);
});

it("reports target mutation after a throwing binary reader and retains the producer failure", async () => {
  const root = await createTestTempDirectory("rea-macho-target-mutation-");
  const path = join(root, "fixture.macho");
  await writeFile(path, "selected source bytes");
  const client = new NativeMacOSProvider(
    {},
    new NativeFixtureRunner({
      lipo: `Non-fat file: ${path} is architecture: arm64\n`,
    }),
    "darwin",
  ).createClient(await nativeMachoTargetForFile(path));
  control.read = async () => {
    // A different size: a same-size rewrite within one file-system timestamp
    // tick keeps the stat identity, so detection would depend on timing.
    await writeFile(path, "changed selected source bytes");
    throw commandBudgetFailure();
  };
  try {
    const result = await client.execute("inspect_macho", {});
    if (result.ok) throw new Error("Expected target mutation refusal");
    expect(result.error._tag).toBe("AnalysisArtifactChangedError");
    expect(projectAnalysisError(result.error)).toMatchObject({
      details: {
        diagnostics: {
          previous_error: {
            code: "resource_constraint",
            details: { operation: "inspect_macho" },
          },
        },
      },
    });
    expect(result.error.cleanupIncomplete).toBe(false);
  } finally {
    control.read = undefined;
    await client.close();
  }
});

it("retains cancellation and a throwing reader's failure through final verification", async () => {
  const root = await createTestTempDirectory("rea-macho-reader-cancel-");
  const path = join(root, "fixture.macho");
  await writeFile(path, "selected source bytes");
  const client = new NativeMacOSProvider(
    {},
    new NativeFixtureRunner({
      lipo: `Non-fat file: ${path} is architecture: arm64\n`,
    }),
    "darwin",
  ).createClient(await nativeMachoTargetForFile(path));
  const controller = new AbortController();
  const reason = new Error("cancel after reader failure");
  control.read = async () => {
    controller.abort(reason);
    throw commandBudgetFailure();
  };
  try {
    const result = await client.execute(
      "inspect_macho",
      {},
      { signal: controller.signal },
    );
    if (result.ok) throw new Error("Expected cancellation");
    expect(result.error._tag).toBe("AnalysisCancelledError");
    expect(projectAnalysisError(result.error)).toMatchObject({
      details: {
        diagnostics: { previous_error: { code: "resource_constraint" } },
      },
    });
    expect(result.error.cleanupIncomplete).toBe(false);
  } finally {
    control.read = undefined;
    await client.close();
  }
});

it("retains mutation and reader failure while descriptor cleanup is retried", async () => {
  const root = await createTestTempDirectory("rea-macho-reader-close-");
  const path = join(root, "fixture.macho");
  await writeFile(path, "selected source bytes");
  const target = await nativeMachoTargetForFile(path);
  const probe = await open(path, "r");
  const prototype = Object.getPrototypeOf(probe) as FileHandle;
  await probe.close();
  const client = new NativeMacOSProvider(
    {},
    new NativeFixtureRunner({
      lipo: `Non-fat file: ${path} is architecture: arm64\n`,
    }),
    "darwin",
  ).createClient(target);
  const state = { failing: true, attempts: 0 };
  const original = prototype.stat;
  const stat = vi
    .spyOn(prototype, "stat")
    .mockImplementationOnce(async function (
      this: FileHandle,
      ...args: Parameters<FileHandle["stat"]>
    ) {
      const close = this.close.bind(this);
      this.close = async () => {
        state.attempts += 1;
        if (state.failing)
          throw new Error("controlled Mach-O descriptor close failure");
        await close();
      };
      return Reflect.apply(original, this, args);
    });
  control.read = async () => {
    // A different size: a same-size rewrite within one file-system timestamp
    // tick keeps the stat identity, so detection would depend on timing.
    await writeFile(path, "changed selected source bytes");
    throw commandBudgetFailure();
  };
  onTestFinished(async () => {
    control.read = undefined;
    stat.mockRestore();
    state.failing = false;
    await client.close();
  });
  const result = await client.execute("inspect_macho", {});
  if (result.ok) throw new Error("Expected cleanup failure");
  expect(result.error.cleanupIncomplete).toBe(true);
  expect(result.error.cleanupResources).toEqual([path]);
  expect(result.error.cleanupPrimary?._tag).toBe(
    "AnalysisArtifactChangedError",
  );
  expect(result.error.cleanupPrimary?.diagnostics).toMatchObject({
    previous_error: { code: "resource_constraint" },
  });
  expect(state.attempts).toBe(1);
  state.failing = false;
  expect((await client.close()).ok).toBe(true);
  expect(result.error.cleanupIncomplete).toBe(false);
  expect(state.attempts).toBe(2);
});

it("retains a returned command failure and captured output when close fails", async () => {
  const root = await createTestTempDirectory("rea-macho-command-close-");
  const path = join(root, "fixture.macho");
  await writeFile(path, "selected source bytes");
  const target = await nativeMachoTargetForFile(path);
  const probe = await open(path, "r");
  const prototype = Object.getPrototypeOf(probe) as FileHandle;
  await probe.close();
  const client = new NativeMacOSProvider(
    {},
    new NativeFixtureRunner({ lipo: "unrecognized producer output\n" }),
    "darwin",
  ).createClient(target);
  const state = { failing: true, attempts: 0 };
  const original = prototype.stat;
  const stat = vi
    .spyOn(prototype, "stat")
    .mockImplementationOnce(async function (
      this: FileHandle,
      ...args: Parameters<FileHandle["stat"]>
    ) {
      const close = this.close.bind(this);
      this.close = async () => {
        state.attempts += 1;
        if (state.failing)
          throw new Error("controlled Mach-O descriptor close failure");
        await close();
      };
      return Reflect.apply(original, this, args);
    });
  onTestFinished(async () => {
    stat.mockRestore();
    state.failing = false;
    await client.close();
  });
  const result = await client.execute("inspect_macho", {});
  if (result.ok) throw new Error("Expected cleanup failure");
  expect(result.error.cleanupIncomplete).toBe(true);
  expect(result.error.cleanupResources).toEqual([path]);
  expect(result.error.cleanupPrimary).toMatchObject({
    _tag: "AnalysisOutputError",
    capturedOutput: { stdout: "unrecognized producer output\n", exit_code: 0 },
  });
  expect(projectAnalysisError(result.error)).toMatchObject({
    details: { diagnostics: { previous_error: { code: "unreadable_output" } } },
  });
  expect(state.attempts).toBe(1);
  state.failing = false;
  expect((await client.close()).ok).toBe(true);
  expect(result.error.cleanupIncomplete).toBe(false);
  expect(state.attempts).toBe(2);
});

it("preserves a returned command failure and late cancellation through close retry", async () => {
  const root = await createTestTempDirectory("rea-macho-command-cancel-close-");
  const path = join(root, "fixture.macho");
  await writeFile(path, "selected source bytes");
  const target = await nativeMachoTargetForFile(path);
  const probe = await open(path, "r");
  const prototype = Object.getPrototypeOf(probe) as FileHandle;
  await probe.close();
  const client = new NativeMacOSProvider(
    {},
    new NativeFixtureRunner({ lipo: "unrecognized producer output\n" }),
    "darwin",
  ).createClient(target);
  const controller = new AbortController();
  const cancelReason = new Error("cancelled during descriptor close");
  const state = { failing: true };
  const original = prototype.stat;
  const stat = vi
    .spyOn(prototype, "stat")
    .mockImplementationOnce(async function (
      this: FileHandle,
      ...args: Parameters<FileHandle["stat"]>
    ) {
      const close = this.close.bind(this);
      this.close = async () => {
        if (state.failing) {
          controller.abort(cancelReason);
          throw new Error("controlled Mach-O descriptor close failure");
        }
        await close();
      };
      return Reflect.apply(original, this, args);
    });
  onTestFinished(async () => {
    stat.mockRestore();
    state.failing = false;
    await client.close();
  });
  const result = await client.execute(
    "inspect_macho",
    {},
    { signal: controller.signal },
  );
  if (result.ok) throw new Error("Expected cleanup failure");
  expect(result.error.cleanupIncomplete).toBe(true);
  expect(result.error.cleanupPrimary).toMatchObject({
    _tag: "AnalysisOutputError",
    capturedOutput: { stdout: "unrecognized producer output\n" },
  });
  expect(projectAnalysisError(result.error)).toMatchObject({
    details: {
      diagnostics: {
        previous_error: { code: "unreadable_output" },
        completion_cancellation: { code: "cancelled" },
      },
    },
  });
  state.failing = false;
  expect((await client.close()).ok).toBe(true);
  expect(result.error.cleanupIncomplete).toBe(false);
});

it.each([
  ["truncated fixed fields", "Mach-O fixed command fields are truncated", 1],
  ["invalid string offset", "Mach-O command string offset is invalid", 2],
] as const)(
  "reports malformed binary %s as a malformed target with its reason",
  async (_case, reason, mode) => {
    const { machoImage, dylibCommand, LC } =
      await import("../artifacts/apple/MachoImage.fixture.js");
    const command =
      mode === 1
        ? new Uint8Array([2, 0, 0, 0, 8, 0, 0, 0])
        : dylibCommand(LC.LOAD_DYLIB, "lib");
    if (mode === 2)
      new DataView(command.buffer).setUint32(8, command.length, true);
    const root = await createTestTempDirectory("rea-malformed-macho-");
    const path = join(root, "fixture.macho");
    await writeFile(path, machoImage({ commands: [command] }));
    const client = new NativeMacOSProvider(
      {},
      new NativeFixtureRunner({
        lipo: `Non-fat file: ${path} is architecture: arm64\n`,
      }),
      "darwin",
    ).createClient(await nativeMachoTargetForFile(path));
    try {
      const result = await client.execute("inspect_macho", {});
      if (result.ok) throw new Error("Expected malformed target refusal");
      expect(result.error).toMatchObject({
        _tag: "AnalysisTargetFailureError",
        operation: "inspect_macho",
        path,
        failure: { kind: "malformed", detail: reason },
      });
    } finally {
      await client.close();
    }
  },
);

it.each(
  (["inspect_macho", "list_architectures"] as const).flatMap((operation) => [
    ...[false, true].flatMap((cancelDuringClose) =>
      [false, true].map((failDescriptorClose) => ({
        operation,
        cancelDuringClose,
        failDescriptorClose,
        changeTarget: false,
      })),
    ),
    {
      operation,
      cancelDuringClose: false,
      failDescriptorClose: false,
      changeTarget: true,
    },
  ]),
)(
  "keeps $operation command cleanup live through finalization (cancel: $cancelDuringClose, failed close: $failDescriptorClose, changed target: $changeTarget)",
  async ({
    operation,
    cancelDuringClose,
    failDescriptorClose,
    changeTarget,
  }) => {
    const root = await createTestTempDirectory("rea-macho-command-owner-");
    const path = join(root, "fixture.macho");
    await writeFile(path, inspectionImage());
    const target = await nativeMachoTargetForFile(path);
    // The exited event handle and cleanup callback are inert; no process starts.
    const process = Object.assign(new EventEmitter(), {
      exitCode: 1,
      signalCode: null,
      stdout: null,
      stderr: null,
      kill: () => {
        throw new Error("Exited fixture must not be signalled");
      },
    });
    let mayClean = false;
    let cleanupAttempts = 0;
    const owner = new ProviderProcessSupervisor({
      process,
      ownsProcessLifetime: true,
      cleanup: async () => {
        cleanupAttempts++;
        return mayClean
          ? { cleaned: true, signaled: false }
          : { cleaned: false, reason: "worker remains owned" };
      },
    });
    process.emit("close", 1, null);
    const physical = new Error("physical command read failure");
    const failure = new NativeCommandFailure(
      "lipo",
      "io",
      1,
      { cause: physical, cleanupOwner: owner },
      {
        stdout: "partial native output",
        stderr: "read failed",
        stdoutBytes: 21,
        stderrBytes: 11,
        exitCode: 1,
        signal: null,
        truncated: false,
      },
      "worker remains owned",
      ["native-command-process"],
    );
    const runner = new XcrunCommandRunner({}, async () => {
      if (changeTarget) await writeFile(path, "changed Mach-O source bytes");
      return err(failure);
    });
    const client = new NativeMacOSProvider({}, runner, "darwin").createClient(
      target,
    );
    const controller = new AbortController();
    const reason = { request: "cancel during descriptor close" };
    let descriptorCloseFails = failDescriptorClose;
    const probe = await open(path, "r");
    const prototype = Object.getPrototypeOf(probe) as FileHandle;
    await probe.close();
    const original = prototype.stat;
    const stat = vi
      .spyOn(prototype, "stat")
      .mockImplementationOnce(async function (
        this: FileHandle,
        ...args: Parameters<FileHandle["stat"]>
      ) {
        const close = this.close.bind(this);
        this.close = async () => {
          if (cancelDuringClose) controller.abort(reason);
          if (descriptorCloseFails) throw new Error("descriptor remains owned");
          await close();
        };
        return Reflect.apply(original, this, args);
      });
    onTestFinished(async () => {
      stat.mockRestore();
      descriptorCloseFails = false;
      mayClean = true;
      expect((await client.close()).ok).toBe(true);
    });
    const result = await client.execute(
      operation,
      {},
      { signal: controller.signal },
    );
    if (result.ok) throw new Error("Expected command failure");
    expect(result.error._tag).toBe("ProviderAdapterError");
    const primary = primaryAnalysisError(result.error);
    if (changeTarget) {
      expect(primary._tag).toBe("AnalysisArtifactChangedError");
      expect(primary.diagnostics).toMatchObject({
        previous_error: {
          details: {
            captured_output: {
              stdout: "partial native output",
              stderr: "read failed",
            },
          },
        },
      });
    } else {
      expect(primary.cause).toBeInstanceOf(NativeCommandFailure);
      if (!(primary.cause instanceof NativeCommandFailure))
        throw new Error("Expected the runner's physical command failure");
      expect(primary.cause.cause).toBe(failure);
      expect(primary.capturedOutput).toMatchObject({
        stdout: "partial native output",
        stderr: "read failed",
      });
    }
    expect(result.error.cleanupIncomplete).toBe(true);
    expect(result.error.cleanupResources.toSorted()).toEqual(
      [...(failDescriptorClose ? [path] : []), "native-command-process"].sort(),
    );
    expect(primary.secondaryFailures).toEqual(
      cancelDuringClose
        ? [
            expect.objectContaining({
              _tag: "AnalysisCancelledError",
              cause: reason,
            }),
          ]
        : [],
    );
    descriptorCloseFails = false;
    const blocked = await client.close();
    expect(blocked.ok).toBe(false);
    expect(result.error.cleanupIncomplete).toBe(true);
    expect(result.error.cleanupResources).toEqual(["native-command-process"]);
    expect(cleanupAttempts).toBe(1);
    mayClean = true;
    expect((await client.close()).ok).toBe(true);
    expect(cleanupAttempts).toBe(2);
    expect(result.error.cleanupIncomplete).toBe(false);
    expect(result.error.cleanupResources).toEqual([]);
  },
);
