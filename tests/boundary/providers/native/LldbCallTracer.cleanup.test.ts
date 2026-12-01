import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { access, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";

import { AnalysisCancelledError } from "../../../../src/domain/analysisErrorCore.js";
import { ProviderCleanupError } from "../../../../src/domain/providerCleanupError.js";
import { ok } from "../../../../src/domain/result.js";
import { cleanupOwnedProcessGroup } from "../../../../src/process/ProcessOwnership.js";
import { observeProcessStartIdentity } from "../../../../src/process/ProcessOwnershipObservation.js";
import {
  ProviderProcessSupervisor,
  spawnOwnedProviderProcess,
  type ProviderProcessHandle,
} from "../../../../src/process/ProviderProcess.js";
import { stopTestChild } from "../../../support/process/stopTestChild.js";
import type { NativeCallTracer } from "../../../../src/native/LldbCallTracer.js";
import { LldbCallTracer } from "../../../../src/native/LldbCallTracer.js";
import { NativeMacOSProvider } from "../../../../src/native/NativeMacOSProvider.js";
import {
  NativeFixtureRunner,
  nativeMachoTarget,
} from "../../../fixtures/nativeCommands.js";
import { expectProcessRunning } from "../../../support/process/observePosixProcess.js";

const request: Parameters<NativeCallTracer["trace"]>[0] = {
  executable: "/fixture/target",
  architecture: "arm64",
  expectedSha256: "0".repeat(64),
  input: {
    breakpoints: [{ kind: "function", name: "main" }],
    arguments: [],
    environment: {},
    duration_ms: 100,
    max_events: 1,
    argument_registers: 0,
    backtrace_frames: 0,
  },
};
const tool = {
  invocationPath: process.execPath,
  resolvedPath: process.execPath,
  sha256: "0".repeat(64),
};

const createTracer = (
  launch?: ConstructorParameters<typeof LldbCallTracer>[1],
): LldbCallTracer =>
  new LldbCallTracer(process.env, launch, async () => ok(tool));

const createClient = (tracer: NativeCallTracer) =>
  new NativeMacOSProvider(
    {},
    new NativeFixtureRunner(),
    "darwin",
    () => tracer,
  ).createClient(nativeMachoTarget(request.executable));

const runtimeRoot = (error: ProviderCleanupError): string => {
  const root = error.cleanupResources.find((resource) =>
    resource.startsWith(`${tmpdir()}/rea-lldb-`),
  );
  if (root === undefined) throw new Error("Expected retained runtime root");
  return root;
};

const liveChild = async () => {
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
    stdio: "ignore",
  });
  await once(child, "spawn");
  if (child.pid === undefined) throw new Error("Fixture process had no PID");
  return { child, pid: child.pid };
};

const stopChild = async (child: ReturnType<typeof spawn>) => {
  if (child.exitCode === null && child.signalCode === null) {
    const exited = once(child, "exit");
    child.kill("SIGKILL");
    await exited;
  }
};

it.skipIf(process.platform === "win32")(
  "retains a real LLDB process owner and runtime until a later cleanup retry succeeds",
  async () => {
    let cleanupFailures = 2;
    let ownedPid: number | undefined;
    let targetPid: number | undefined;
    let ownedProcess: ProviderProcessHandle | undefined;
    const tracer = createTracer(async (_exe, _args, options) => {
      const target = spawn(process.execPath, ["-e", "process.exit(0)"], {
        stdio: "ignore",
      });
      await once(target, "exit");
      if (target.pid === undefined)
        throw new Error("Fixture target had no PID");
      await writeFile(options.pidPath, String(target.pid));
      targetPid = target.pid;
      const launched = await spawnOwnedProviderProcess({
        command: process.execPath,
        arguments: ["-e", "setInterval(() => {}, 1000)"],
        runId: randomUUID(),
        hostEnvironment: options.environment,
      });
      ownedProcess = launched.process;
      ownedPid = launched.process.pid;
      const supervisor = new ProviderProcessSupervisor({
        ...launched,
        ownsProcessLifetime: true,
        cleanup: async () => {
          if (cleanupFailures-- > 0)
            return {
              cleaned: false,
              reason: "fixture transient cleanup failure",
            };
          return cleanupOwnedProcessGroup(launched.ownership);
        },
      });
      const stopped = await supervisor.stop();
      return {
        kind: "exited" as const,
        targetLaunched: true,
        exitCode: null,
        output: "",
        targetIdentity: undefined,
        cleanupFailure:
          stopped.status === "incomplete" ? stopped.reason : undefined,
        ...(stopped.status === "incomplete"
          ? { cleanupOwner: supervisor }
          : {}),
      };
    });
    const client = createClient(tracer);

    try {
      const trace = await tracer.trace(request);
      if (trace.ok) throw new Error("Expected incomplete cleanup");
      expect(trace.error).toBeInstanceOf(ProviderCleanupError);
      if (!(trace.error instanceof ProviderCleanupError)) return;
      expect(trace.error.cleanupResources).toContain("lldb-process-group");
      const root = runtimeRoot(trace.error);
      await expect(access(root)).resolves.toBeUndefined();
      if (ownedPid === undefined) throw new Error("Expected owned process PID");
      // The partial observation names the selected target and its process.
      expect(trace.error.partialObservation).toMatchObject({
        kind: "native-call-observation",
        target: { path: "/fixture/target" },
        process: { pid: targetPid },
        coverage: { status: "partial", reason: "cleanup-failure" },
      });
      const pid = ownedPid;
      await expectProcessRunning(pid);
      expect((await client.close()).ok).toBe(false);
      await expectProcessRunning(pid);
      await expect(access(root)).resolves.toBeUndefined();
      expect((await client.close()).ok).toBe(true);
      expect(() => process.kill(pid, 0)).toThrow(
        expect.objectContaining({ code: "ESRCH" }),
      );
      await expect(access(root)).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      if (ownedProcess !== undefined) await stopTestChild(ownedProcess);
      await client.close();
    }
  },
);

it.skipIf(process.platform === "win32")(
  "does not retain a target when cancellation proves LLDB never launched",
  async () => {
    const controller = new AbortController();
    const cancelledTracer = new LldbCallTracer(
      process.env,
      undefined,
      async () => {
        controller.abort();
        return ok(tool);
      },
    );
    const result = await cancelledTracer.trace(request, controller.signal);
    if (result.ok) throw new Error("Expected cancelled trace");
    expect(result.error).toBeInstanceOf(AnalysisCancelledError);
    expect((await cancelledTracer.close()).ok).toBe(true);
  },
);

it.skipIf(process.platform === "win32")(
  "retains an unidentified debuggee and runtime until exit can be confirmed",
  async () => {
    const { child, pid } = await liveChild();
    const tracer = createTracer(async (_exe, _args, options) => {
      await writeFile(options.pidPath, String(pid));
      return {
        kind: "exited",
        targetLaunched: true,
        exitCode: 0,
        output: "",
        targetIdentity: undefined,
        cleanupFailure: undefined,
      };
    });
    const client = createClient(tracer);

    try {
      const trace = await tracer.trace(request);
      if (trace.ok) throw new Error("Expected unverified target cleanup");
      expect(trace.error).toBeInstanceOf(ProviderCleanupError);
      if (!(trace.error instanceof ProviderCleanupError)) return;
      expect(trace.error.cleanupResources).toContain(`native-target:${pid}`);
      const root = runtimeRoot(trace.error);
      await expect(access(root)).resolves.toBeUndefined();
      await expectProcessRunning(pid);
      expect((await client.close()).ok).toBe(false);
      await expectProcessRunning(pid);
      await expect(access(root)).resolves.toBeUndefined();
      await stopChild(child);
      expect((await client.close()).ok).toBe(true);
      await expect(access(root)).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      await stopChild(child);
      await client.close();
    }
  },
);

it.skipIf(process.platform === "win32")(
  "rejects malformed PID authority and retries after the target exits",
  async () => {
    const { child, pid } = await liveChild();
    const identity = await observeProcessStartIdentity(pid);
    if (identity?.state !== "readable")
      throw new Error("Host could not read fixture process identity");
    const tracer = createTracer(async (_exe, _args, options) => {
      await writeFile(options.pidPath, `${pid}junk`);
      return {
        kind: "exited",
        targetLaunched: true,
        exitCode: 0,
        output: "",
        targetIdentity: identity.identity,
        cleanupFailure: undefined,
      };
    });
    const client = createClient(tracer);

    try {
      const trace = await tracer.trace(request);
      if (trace.ok) throw new Error("Expected malformed PID cleanup failure");
      expect(trace.error).toBeInstanceOf(ProviderCleanupError);
      if (!(trace.error instanceof ProviderCleanupError)) return;
      expect(trace.error.cleanupResources).toContain("native-target:unknown");
      await expectProcessRunning(pid);
      const root = runtimeRoot(trace.error);
      await stopChild(child);
      await writeFile(join(root, "pid"), String(pid));
      expect((await client.close()).ok).toBe(true);
    } finally {
      await stopChild(child);
      await client.close();
    }
  },
);

it.skipIf(process.platform === "win32")(
  "counts a killed target that its parent has not reaped yet as terminated",
  async () => {
    // The shell replaces itself with a parent that never waits, like a
    // debugserver that has not reaped its killed debuggee yet.
    const parent = spawn(
      "/bin/sh",
      ["-c", "sleep 60 & echo $!; exec sleep 60"],
      { detached: true, stdio: ["ignore", "pipe", "ignore"] },
    );
    try {
      const [line] = (await once(parent.stdout!, "data")) as [Buffer];
      const pid = Number(line.toString("utf8").trim());
      const identity = await observeProcessStartIdentity(pid);
      if (identity?.state !== "readable")
        throw new Error("Host could not read fixture process identity");
      const tracer = createTracer(async (_exe, _args, options) => {
        await writeFile(options.pidPath, String(pid));
        return {
          kind: "exited",
          targetLaunched: true,
          exitCode: 0,
          output: "",
          targetIdentity: identity.identity,
          cleanupFailure: undefined,
        };
      });
      const client = createClient(tracer);
      try {
        const trace = await tracer.trace(request);
        if (trace.ok) throw new Error("Expected a missing tracer result");
        expect(trace.error).not.toBeInstanceOf(ProviderCleanupError);
        expect(trace.error.message).not.toContain("SIGKILL");
        // The PID still answers kill(pid, 0), but its start identity has exited.
        expect(() => process.kill(pid, 0)).not.toThrow();
        expect(await observeProcessStartIdentity(pid)).toBeUndefined();
        expect((await client.close()).ok).toBe(true);
      } finally {
        await client.close();
      }
    } finally {
      // The unreaped parent still holds its process group, so this stops the
      // background target too even when setup failed before the tracer ran.
      if (parent.exitCode === null && parent.signalCode === null)
        process.kill(-parent.pid!, "SIGKILL");
      await stopChild(parent);
    }
  },
);
