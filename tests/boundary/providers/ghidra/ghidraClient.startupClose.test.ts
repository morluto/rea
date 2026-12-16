import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { access, mkdir } from "node:fs/promises";
import { createServer } from "node:net";
import { join } from "node:path";
import { spawn } from "node:child_process";

import { afterEach, describe, expect, it, onTestFinished } from "vitest";

import { ProviderCleanupError } from "../../../../src/domain/providerCleanupError.js";
import { OwnerCancellation } from "../../../../src/domain/analysisErrorCore.js";
import { err, ok } from "../../../../src/domain/result.js";
import { GhidraClient } from "../../../../src/ghidra/GhidraClient.js";
import {
  GhidraLaunchError,
  type GhidraLauncher,
  type GhidraLaunchSession,
} from "../../../../src/ghidra/GhidraLauncher.js";
import type { GhidraTransportKind } from "../../../../src/ghidra/GhidraTransport.js";
import { withVerifierCleanup } from "../../../../scripts/lib/verifier-cleanup.mjs";
import { expectRemoved } from "../../../support/expectRemoved.js";
import { phaseArrival, phaseGate } from "../../../support/lifecycleHarness.js";
import { waitForExit as waitForChildExit } from "../../../support/process/processFixture.js";
import { waitFor } from "../../../support/testWait.js";
import {
  GhidraFixtureLauncher as FixtureLauncher,
  ghidraFixturePath as fixturePath,
} from "./ghidraClient.fixture.js";

const PROFILE_DIGEST = "a".repeat(64);
const PROVIDER_VERSION = "12.2";
const TARGET_SHA256 = createHash("sha256")
  .update(readFileSync(fixturePath))
  .digest("hex");
const HOST_TRANSPORT: GhidraTransportKind =
  process.platform === "win32" ? "authenticated-loopback-tcp" : "unix-socket";

const clients: GhidraClient[] = [];

const clientFor = (
  launcher: GhidraLauncher,
  options: {
    readonly startupTimeoutMs?: number;
    readonly transport?: GhidraTransportKind;
    readonly runId?: string;
  } = {},
): GhidraClient => {
  const client = new GhidraClient({
    launcher,
    targetPath: fixturePath,
    targetSha256: TARGET_SHA256,
    transport: options.transport ?? HOST_TRANSPORT,
    providerVersion: PROVIDER_VERSION,
    profileDigest: PROFILE_DIGEST,
    startupTimeoutMs: options.startupTimeoutMs ?? 10_000,
    ...(options.runId === undefined ? {} : { runId: options.runId }),
  });
  clients.push(client);
  return client;
};

afterEach(async () => {
  await Promise.all(clients.splice(0).map((client) => client.close()));
});

describe("GhidraClient startup/close coordination characterization", () => {
  it("shares one clean failed startup across concurrent starters and retries on the next start", async () => {
    const launchGate = phaseGate();
    const fixture = new FixtureLauncher();
    let launchCalls = 0;
    const launcher: GhidraLauncher = {
      async launch(session) {
        launchCalls += 1;
        if (launchCalls === 1) {
          await launchGate.hold();
          return err(new GhidraLaunchError("transient launch refusal"));
        }
        return fixture.launch(session);
      },
    };
    const client = clientFor(launcher);
    const first = client.start();
    const second = client.start();
    try {
      await launchGate.reached(Promise.race([first, second]), "shared launch");
      launchGate.release();
      const [r1, r2] = await Promise.all([first, second]);
      expect(r1).toMatchObject({ ok: false, error: { kind: "start" } });
      expect(r2).toMatchObject({ ok: false, error: { kind: "start" } });
      if (!r1.ok && !r2.ok) expect(r1.error).toBe(r2.error);
      expect(launchCalls).toBe(1);
      expect(client.isReady()).toBe(false);

      await expect(client.start()).resolves.toMatchObject({ ok: true });
      expect(launchCalls).toBe(2);
      expect(client.isReady()).toBe(true);
    } finally {
      launchGate.release();
      await Promise.allSettled([first, second]);
    }
  });

  it.each([0, 1])(
    "preserves an explicit opaque abort reason when waiter %s cancels while its peer succeeds",
    async (cancelledIndex) => {
      const launchGate = phaseGate();
      const fixture = new FixtureLauncher();
      const client = clientFor({
        async launch(session) {
          await launchGate.hold();
          return fixture.launch(session);
        },
      });
      const controllers = [new AbortController(), new AbortController()];
      const waits = controllers.map(({ signal }) => client.start(signal));
      const reason = { source: "ghidra-waiter", index: cancelledIndex };
      try {
        await launchGate.reached(Promise.race(waits), "shared Ghidra launch");
        let cancelled: Awaited<ReturnType<GhidraClient["start"]>> | undefined;
        void waits[cancelledIndex]?.then((result) => {
          cancelled = result;
        });
        controllers[cancelledIndex]?.abort(reason);
        await waitFor(() =>
          expect(cancelled).toMatchObject({
            ok: false,
            error: { kind: "cancelled" },
          }),
        );
        if (cancelled === undefined || cancelled.ok)
          throw new Error("Expected cancelled waiter result");
        expect(cancelled.error.cause).toBe(reason);
        expect(cancelled.error.cancellation).toEqual({ reason });
        expect(fixture.processes).toHaveLength(0);

        launchGate.release();
        await expect(waits[1 - cancelledIndex]).resolves.toMatchObject({
          ok: true,
        });
        expect(fixture.processes).toHaveLength(1);
        expect(client.isReady()).toBe(true);
      } finally {
        launchGate.release();
        await Promise.allSettled(waits);
      }
    },
  );

  it("retains failed cleanup when the final waiter cancels, blocks a retry waiter, and recovers on close retry", async () => {
    const fixture = new FixtureLauncher();
    const cleanupGate = phaseGate();
    let allowCleanup = false;
    let cleanupCalls = 0;
    const controller = new AbortController();
    const cancelReason = { source: "final-waiter-cancel" };
    const client = clientFor({
      async launch(session) {
        const launched = await fixture.launch(session);
        if (!launched.ok) return launched;
        if (fixture.processes.length === 1) controller.abort(cancelReason);
        return ok({
          ...launched.value,
          cleanup: async () => {
            cleanupCalls += 1;
            if (cleanupCalls === 1) await cleanupGate.hold();
            if (!allowCleanup)
              return {
                cleaned: false as const,
                reason: "fixture process stop denied",
              };
            const child = launched.value.process;
            if (child.exitCode === null && child.signalCode === null)
              child.kill("SIGKILL");
            await waitForChildExit(child, 5_000);
            return { cleaned: true as const, signaled: true };
          },
        });
      },
    });
    onTestFinished(async () => {
      allowCleanup = true;
      cleanupGate.release();
      await client.close();
    });

    const first = client.start(controller.signal);
    await cleanupGate.reached(first, "final waiter cleanup");
    // A retry caller joining while the aborted startup is cleaning up must
    // wait for settlement and observe the retained cleanup failure.
    const retryWhileCleaning = client.start();
    cleanupGate.release();

    const [firstResult, retryResult] = await Promise.all([
      first,
      retryWhileCleaning,
    ]);
    expect(firstResult).toMatchObject({
      ok: false,
      error: {
        kind: "cancelled",
        cleanupFailure: { cleanupIncomplete: true },
      },
    });
    if (firstResult.ok || retryResult.ok)
      throw new Error("Expected retained failed cleanup");
    expect(firstResult.error.cancellation).toEqual({ reason: cancelReason });
    expect(retryResult.error).toBe(firstResult.error);
    expect(fixture.processes).toHaveLength(1);
    const runtimeRoot = fixture.runtimeRoots[0];
    if (runtimeRoot === undefined) throw new Error("Missing runtime root");
    await access(runtimeRoot);

    // Subsequent start still sees the cached failed attempt until close retries.
    const blocked = await client.start();
    if (blocked.ok) throw new Error("Expected replacement startup to block");
    expect(blocked.error).toBe(firstResult.error);
    expect(fixture.processes).toHaveLength(1);

    allowCleanup = true;
    await expect(client.close()).resolves.toEqual({ ok: true, value: null });
    expect(firstResult.error.cleanupFailure?.cleanupIncomplete).toBe(false);
    await expectRemoved(runtimeRoot);

    await expect(client.start()).resolves.toMatchObject({ ok: true });
    expect(fixture.processes).toHaveLength(2);
    expect(client.isReady()).toBe(true);
  });

  it("retries automatically under a new caller after an abandoned startup finishes clean cleanup", async () => {
    const fixture = new FixtureLauncher();
    const cleanupGate = phaseGate();
    let cleanupCalls = 0;
    const firstController = new AbortController();
    const client = clientFor({
      async launch(session) {
        const launched = await fixture.launch(session);
        if (!launched.ok) return launched;
        const isFirst = fixture.processes.length === 1;
        if (isFirst) firstController.abort("first caller left");
        return ok({
          ...launched.value,
          cleanup: async () => {
            cleanupCalls += 1;
            if (isFirst) await cleanupGate.hold();
            const child = launched.value.process;
            if (child.exitCode === null && child.signalCode === null)
              child.kill("SIGKILL");
            await waitForChildExit(child, 5_000);
            return { cleaned: true as const, signaled: true };
          },
        });
      },
    });
    onTestFinished(() => {
      cleanupGate.release();
    });

    const first = client.start(firstController.signal);
    await cleanupGate.reached(first, "clean abandoned startup cleanup");
    const retry = client.start();
    cleanupGate.release();

    await expect(first).resolves.toMatchObject({
      ok: false,
      error: { kind: "cancelled" },
    });
    await expect(retry).resolves.toMatchObject({ ok: true });
    expect(cleanupCalls).toBe(1);
    expect(fixture.processes).toHaveLength(2);
    expect(client.isReady()).toBe(true);
    await expectRemoved(fixture.runtimeRoots[0]);
  });

  it("serializes a restart requested while a successful close is in progress", async () => {
    const fixture = new FixtureLauncher();
    const closeGate = phaseGate();
    let gateFirstClose = true;
    const client = clientFor({
      async launch(session) {
        const launched = await fixture.launch(session);
        if (!launched.ok) return launched;
        return ok({
          ...launched.value,
          cleanup: async () => {
            if (gateFirstClose) {
              gateFirstClose = false;
              await closeGate.hold();
            }
            const child = launched.value.process;
            if (child.exitCode === null && child.signalCode === null)
              child.kill("SIGKILL");
            await waitForChildExit(child, 5_000);
            return { cleaned: true as const, signaled: true };
          },
        });
      },
    });
    onTestFinished(() => {
      closeGate.release();
    });

    await expect(client.start()).resolves.toMatchObject({ ok: true });
    const closing = client.close();
    await closeGate.reached(closing, "Ghidra graceful close cleanup");
    const restarting = client.start();
    expect(fixture.processes).toHaveLength(1);

    closeGate.release();
    await expect(closing).resolves.toEqual({ ok: true, value: null });
    await expect(restarting).resolves.toMatchObject({ ok: true });
    expect(fixture.processes).toHaveLength(2);
    expect(client.isReady()).toBe(true);
    await expectRemoved(fixture.runtimeRoots[0]);
  });

  it("cancels a startup waiting on an in-flight close with the caller's opaque reason without interrupting close", async () => {
    const fixture = new FixtureLauncher();
    const closeGate = phaseGate();
    let gateFirstClose = true;
    const client = clientFor({
      async launch(session) {
        const launched = await fixture.launch(session);
        if (!launched.ok) return launched;
        return ok({
          ...launched.value,
          cleanup: async () => {
            if (gateFirstClose) {
              gateFirstClose = false;
              await closeGate.hold();
            }
            const child = launched.value.process;
            if (child.exitCode === null && child.signalCode === null)
              child.kill("SIGKILL");
            await waitForChildExit(child, 5_000);
            return { cleaned: true as const, signaled: true };
          },
        });
      },
    });
    onTestFinished(() => {
      closeGate.release();
    });

    await expect(client.start()).resolves.toMatchObject({ ok: true });
    const closing = client.close();
    await closeGate.reached(closing, "in-flight close");

    const controller = new AbortController();
    const reason = { source: "cancelled-during-close-wait" };
    const waitingStart = client.start(controller.signal);
    controller.abort(reason);

    const startResult = await waitingStart;
    expect(startResult).toMatchObject({
      ok: false,
      error: {
        kind: "cancelled",
        message: "Ghidra startup wait was cancelled",
      },
    });
    if (startResult.ok) throw new Error("Expected startup wait cancellation");
    expect(startResult.error.cause).toBe(reason);
    expect(startResult.error.cancellation).toEqual({ reason });

    closeGate.release();
    await expect(closing).resolves.toEqual({ ok: true, value: null });
    expect(fixture.processes).toHaveLength(1);
    await expectRemoved(fixture.runtimeRoots[0]);
  });

  it("returns a new Ghidra cleanup-incomplete session error when start waits on a failed close, then recovers on cleanup retry", async () => {
    const fixture = new FixtureLauncher();
    const closeGate = phaseGate();
    let allowCleanup = false;
    let firstCleanup = true;
    const client = clientFor({
      async launch(session) {
        const launched = await fixture.launch(session);
        if (!launched.ok) return launched;
        return ok({
          ...launched.value,
          cleanup: async () => {
            if (firstCleanup) {
              firstCleanup = false;
              await closeGate.hold();
            }
            if (!allowCleanup)
              return {
                cleaned: false as const,
                reason: "fixture close stop denied",
              };
            const child = launched.value.process;
            if (child.exitCode === null && child.signalCode === null)
              child.kill("SIGKILL");
            await waitForChildExit(child, 5_000);
            return { cleaned: true as const, signaled: true };
          },
        });
      },
    });
    onTestFinished(async () => {
      allowCleanup = true;
      closeGate.release();
      await client.close();
    });

    await expect(client.start()).resolves.toMatchObject({ ok: true });
    const runtimeRoot = fixture.runtimeRoots[0];
    if (runtimeRoot === undefined) throw new Error("Missing runtime root");

    const closing = client.close();
    await closeGate.reached(closing, "failed close cleanup");
    const waitingStart = client.start();
    closeGate.release();

    const [closedResult, startResult] = await Promise.all([
      closing,
      waitingStart,
    ]);
    expect(closedResult).toMatchObject({
      ok: false,
      error: {
        _tag: "ProviderAdapterError",
        cleanupIncomplete: true,
      },
    });
    if (!closedResult.ok)
      expect(closedResult.error).toBeInstanceOf(ProviderCleanupError);
    expect(startResult).toMatchObject({
      ok: false,
      error: {
        kind: "process",
        message: "Ghidra cleanup remains incomplete",
        cleanupFailure: {
          _tag: "ProviderAdapterError",
          cleanupIncomplete: true,
        },
      },
    });
    if (!startResult.ok)
      expect(startResult.error.cleanupFailure).toBeInstanceOf(
        ProviderCleanupError,
      );
    expect(fixture.processes).toHaveLength(1);
    expect(client.isReady()).toBe(false);
    await access(runtimeRoot);

    // Retry close after restoring cleanup: clears earlier cleanup markers and allows restart.
    allowCleanup = true;
    await expect(client.close()).resolves.toEqual({ ok: true, value: null });
    if (!closedResult.ok)
      expect(closedResult.error.cleanupIncomplete).toBe(false);
    if (!startResult.ok)
      expect(startResult.error.cleanupFailure?.cleanupIncomplete).toBe(false);
    await expectRemoved(runtimeRoot);

    await expect(client.start()).resolves.toMatchObject({ ok: true });
    expect(fixture.processes).toHaveLength(2);
    expect(client.isReady()).toBe(true);
  });

  it.each(["final-waiter-cancel", "owner-close"] as const)(
    "rejects a late valid wire ping handshake completed after %s and leaves no ready session",
    async (trigger) => {
      const pingReceived = phaseArrival();
      const pingRelease = phaseGate();
      let capturedSession: GhidraLaunchSession | undefined;
      const server = createServer((socket) => {
        let buffer = "";
        socket.setEncoding("utf8");
        socket.on("data", (chunk: string) => {
          buffer += chunk;
          const newline = buffer.indexOf("\n");
          if (newline === -1) return;
          const line = buffer.slice(0, newline);
          buffer = buffer.slice(newline + 1);
          const parsed: unknown = JSON.parse(line);
          if (
            typeof parsed !== "object" ||
            parsed === null ||
            !("id" in parsed) ||
            typeof parsed.id !== "number" ||
            !("method" in parsed) ||
            typeof parsed.method !== "string"
          )
            return;
          const request = { id: parsed.id, method: parsed.method };
          if (request.method === "shutdown") {
            socket.write(
              `${JSON.stringify({ id: request.id, ok: true, result: { status: "shutting_down" } })}\n`,
            );
            return;
          }
          if (request.method !== "ping") return;
          pingReceived.arrive();
          void pingRelease.hold().then(() => {
            if (socket.destroyed || capturedSession === undefined) return;
            const reply = {
              id: request.id,
              ok: true,
              result: {
                provider: "ghidra",
                provider_version: capturedSession.providerVersion,
                run_id: capturedSession.runId,
                profile_digest: capturedSession.profileDigest,
                target_sha256: capturedSession.targetSha256,
                read_only: true,
                existing_project: false,
                analysis_timed_out: false,
                target: {
                  format: "pe",
                  architecture: "x86-64",
                  image_base: "0x140000000",
                },
                capabilities: ["list_strings"],
              },
            };
            socket.write(`${JSON.stringify(reply)}\n`);
          });
        });
      });
      await new Promise<void>((resolve) => {
        server.listen(0, "127.0.0.1", () => resolve());
      });
      const addr = server.address();
      if (addr === null || typeof addr === "string")
        throw new Error("Expected TCP server address");
      const { port } = addr;
      const children: ReturnType<typeof spawn>[] = [];
      const launcher: GhidraLauncher = {
        async launch(session) {
          capturedSession = session;
          const projectRoot = join(session.runtimeRoot, "project");
          await mkdir(projectRoot, { recursive: true });
          const { writeFile } = await import("node:fs/promises");
          await writeFile(
            session.endpointPath,
            `${JSON.stringify({ host: "127.0.0.1", port })}\n`,
            { encoding: "utf8", mode: 0o600 },
          );
          const child = spawn(
            process.execPath,
            ["-e", "setInterval(() => undefined, 1000)"],
            { stdio: ["ignore", "pipe", "pipe"] },
          );
          children.push(child);
          return ok({
            process: child,
            ownsProcessLifetime: true as const,
            projectRoot,
            ghidraLogPath: join(session.runtimeRoot, "ghidra.log"),
            scriptLogPath: join(session.runtimeRoot, "script.log"),
            cleanup: async () => {
              if (child.exitCode === null && child.signalCode === null)
                child.kill("SIGKILL");
              await waitForChildExit(child, 5_000);
              return { cleaned: true as const, signaled: true };
            },
          });
        },
      };
      const client = clientFor(launcher, {
        transport: "authenticated-loopback-tcp",
        startupTimeoutMs: 10_000,
      });
      const controller = new AbortController();
      const cancelReason = { source: "late-handshake-cancel" };
      const starting = client.start(controller.signal);
      await withVerifierCleanup(async () => {
        await pingReceived.reached(starting, "late ping handshake request");
        const closing = trigger === "owner-close" ? client.close() : undefined;
        if (trigger === "final-waiter-cancel") controller.abort(cancelReason);
        // Release the valid ping handshake reply AFTER interruption fired.
        pingRelease.release();

        const result = await starting;
        if (trigger === "final-waiter-cancel") {
          expect(result).toMatchObject({
            ok: false,
            error: { kind: "cancelled" },
          });
          if (!result.ok) expect(result.error.cause).toBe(cancelReason);
        } else {
          // During ping handshake, GhidraClientStartup classifies owner close
          // as kind "cancelled" carrying OwnerCancellation.startupOwnerClosed.
          expect(result).toMatchObject({
            ok: false,
            error: {
              kind: "cancelled",
              cancellation: { reason: OwnerCancellation.startupOwnerClosed },
            },
          });
          if (!result.ok)
            expect(result.error.cause).toBe(
              OwnerCancellation.startupOwnerClosed,
            );
          await expect(closing).resolves.toEqual({ ok: true, value: null });
          expect(controller.signal.aborted).toBe(false);
        }
        expect(client.isReady()).toBe(false);
        const child = children[0];
        if (child === undefined) throw new Error("Expected launched child");
        await expect(waitForChildExit(child, 5_000)).resolves.toBe(true);
        if (capturedSession !== undefined)
          await expectRemoved(capturedSession.runtimeRoot);
      }, [
        () => pingRelease.release(),
        async () => {
          await client.close();
        },
        () =>
          new Promise<void>((resolve) => {
            server.close(() => resolve());
          }),
      ]);
    },
  );
});
