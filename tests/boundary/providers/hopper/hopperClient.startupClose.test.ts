import { spawn, type ChildProcess } from "node:child_process";
import { access, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { describe, expect, it, onTestFinished } from "vitest";

import { ProviderCleanupError } from "../../../../src/domain/providerCleanupError.js";
import { err, ok } from "../../../../src/domain/result.js";
import {
  HopperCancelledError,
  HopperStartError,
} from "../../../../src/hopper/HopperErrors.js";
import type {
  BridgeLaunch,
  BridgeLauncher,
  BridgeSession,
} from "../../../../src/hopper/BridgeLauncher.js";
import {
  HopperClient,
  type HopperClientOptions,
} from "../../../../src/hopper/HopperClient.js";
import { expectRemoved } from "../../../support/expectRemoved.js";
import { phaseGate } from "../../../support/lifecycleHarness.js";
import { stopProviderProcessFixture } from "../../../fixtures/providerProcess.js";
import { waitFor } from "../../../support/testWait.js";

class ControlledHopperLauncher implements BridgeLauncher {
  readonly sessions: BridgeSession[] = [];
  readonly processes: ChildProcess[] = [];
  readonly signals: (AbortSignal | undefined)[] = [];
  launchCalls = 0;
  cleanupCalls = 0;
  allowCleanup = true;
  beforeLaunch?: (
    callIndex: number,
    session: BridgeSession,
    signal: AbortSignal | undefined,
  ) => Promise<"proceed" | "fail-clean">;
  beforeCleanup?: (callIndex: number) => Promise<void>;
  launcherCleanupHook?: () => Promise<void>;

  constructor() {
    onTestFinished(async () => {
      for (const child of this.processes)
        await stopProviderProcessFixture(child);
      for (const session of this.sessions)
        await rm(session.directory, { recursive: true, force: true });
    });
  }

  async launch(
    session: BridgeSession,
    options?: { readonly signal?: AbortSignal },
  ) {
    this.launchCalls += 1;
    const callIndex = this.launchCalls;
    this.sessions.push(session);
    this.signals.push(options?.signal);
    if (this.beforeLaunch !== undefined) {
      const decision = await this.beforeLaunch(
        callIndex,
        session,
        options?.signal,
      );
      if (decision === "fail-clean")
        return err(
          new HopperStartError({
            userMessage: `controlled launch refusal #${String(callIndex)}`,
          }),
        );
    }
    const preparedImagePath = join(session.directory, "image.macho");
    await writeFile(preparedImagePath, "owned prepared backing image");
    const child = spawn(
      process.execPath,
      ["-e", "setInterval(() => undefined, 1000)"],
      { stdio: "ignore" },
    );
    this.processes.push(child);
    const launch: BridgeLaunch = {
      process: child,
      ownsProcessLifetime: true,
      providerLifetime: "launcher-process",
      shutdownMode: "process-cleanup",
      preparedImagePath,
      cleanup: async () => {
        this.cleanupCalls += 1;
        if (this.beforeCleanup !== undefined)
          await this.beforeCleanup(this.cleanupCalls);
        if (!this.allowCleanup)
          return {
            cleaned: false,
            reason: "fixture transient cleanup denial",
          };
        await stopProviderProcessFixture(child);
        return { cleaned: true, signaled: true };
      },
    };
    return ok(launch);
  }

  async cleanup() {
    if (this.launcherCleanupHook !== undefined)
      await this.launcherCleanupHook();
    return ok(null);
  }
}

const createClient = (options: HopperClientOptions) => {
  const client = new HopperClient({ startupTimeoutMs: 10_000, ...options });
  onTestFinished(async () => {
    await client.close();
  });
  return client;
};

describe("HopperClient startup/close coordination characterization", () => {
  it("shares one startup attempt across concurrent starters on clean failure and retries on the next start", async () => {
    const launchGate = phaseGate();
    const launcher = new ControlledHopperLauncher();
    launcher.beforeLaunch = async (callIndex) => {
      if (callIndex === 1) await launchGate.hold();
      return "fail-clean";
    };
    const client = createClient({ launcher });

    const first = client.start();
    const second = client.start();
    try {
      await launchGate.reached(Promise.race([first, second]), "shared launch");
      expect(launcher.launchCalls).toBe(1);
      expect(client.operationHealth()).toMatchObject({
        state: "busy",
        stage: "launch",
      });

      launchGate.release();
      const [r1, r2] = await Promise.all([first, second]);
      expect(r1).toMatchObject({
        ok: false,
        error: { _tag: "HopperStartError", cleanupIncomplete: false },
      });
      expect(r2).toMatchObject({
        ok: false,
        error: { _tag: "HopperStartError", cleanupIncomplete: false },
      });
      if (!r1.ok && !r2.ok) expect(r1.error).toBe(r2.error);
      expect(launcher.launchCalls).toBe(1);
      expect(client.isReady()).toBe(false);
      await expectRemoved(launcher.sessions[0]?.directory);

      // Next start initiates attempt #2 because cleanup was clean.
      const third = await client.start();
      expect(third).toMatchObject({
        ok: false,
        error: { _tag: "HopperStartError" },
      });
      expect(launcher.launchCalls).toBe(2);
    } finally {
      launchGate.release();
      await Promise.allSettled([first, second]);
    }
  });

  it.each([0, 1])(
    "cancels direct start waiter %s with its opaque reason while keeping the shared launch active for its peer",
    async (cancelledIndex) => {
      const launchGate = phaseGate();
      const launcher = new ControlledHopperLauncher();
      launcher.beforeLaunch = async () => {
        await launchGate.hold();
        return "fail-clean";
      };
      const client = createClient({ launcher });
      const controllers = [new AbortController(), new AbortController()];
      const waits = controllers.map(({ signal }) => client.start(signal));
      const reason = { source: "hopper-waiter", index: cancelledIndex };
      try {
        await launchGate.reached(Promise.race(waits), "shared Hopper launch");
        let cancelled: Awaited<ReturnType<HopperClient["start"]>> | undefined;
        void waits[cancelledIndex]?.then((result) => {
          cancelled = result;
        });

        controllers[cancelledIndex]?.abort(reason);
        await waitFor(() =>
          expect(cancelled).toMatchObject({
            ok: false,
            error: { _tag: "HopperCancelledError" },
          }),
        );
        if (cancelled === undefined || cancelled.ok)
          throw new Error("Expected cancelled waiter");
        expect(cancelled.error).toBeInstanceOf(HopperCancelledError);
        expect(cancelled.error.cause).toBe(reason);
        expect(launcher.signals[0]?.aborted).toBe(false);
        expect(launcher.launchCalls).toBe(1);

        launchGate.release();
        const peerResult = await waits[1 - cancelledIndex];
        expect(peerResult).toMatchObject({
          ok: false,
          error: { _tag: "HopperStartError" },
        });
        expect(controllers[1 - cancelledIndex]?.signal.aborted).toBe(false);
        expect(launcher.launchCalls).toBe(1);
      } finally {
        launchGate.release();
        await Promise.allSettled(waits);
      }
    },
  );

  it("cancels a retry waiter during abandoned startup cleanup without interrupting the first attempt's cleanup", async () => {
    const cleanupGate = phaseGate();
    const firstController = new AbortController();
    const launcher = new ControlledHopperLauncher();
    launcher.beforeLaunch = async (callIndex) => {
      if (callIndex === 1) firstController.abort("first caller cancelled");
      return "proceed";
    };
    launcher.beforeCleanup = async (callIndex) => {
      if (callIndex === 1) await cleanupGate.hold();
    };
    const client = createClient({ launcher });

    const first = client.start(firstController.signal);
    try {
      await cleanupGate.reached(first, "abandoned Hopper cleanup");
      const retryController = new AbortController();
      const retryReason = { source: "retry-waiter-cancelled" };
      const retry = client.start(retryController.signal);
      retryController.abort(retryReason);

      const retryResult = await retry;
      expect(retryResult).toMatchObject({
        ok: false,
        error: { _tag: "HopperCancelledError" },
      });
      if (retryResult.ok) throw new Error("Expected retry waiter cancellation");
      expect(retryResult.error.cause).toBe(retryReason);
      expect(launcher.launchCalls).toBe(1);

      cleanupGate.release();
      await expect(first).resolves.toMatchObject({
        ok: false,
        error: { _tag: "HopperCancelledError", cleanupIncomplete: false },
      });
      await expectRemoved(launcher.sessions[0]?.directory);
    } finally {
      cleanupGate.release();
      await Promise.allSettled([first]);
    }
  });

  it("retries automatically under a new caller after an abandoned startup finishes clean cleanup", async () => {
    const cleanupGate = phaseGate();
    const firstController = new AbortController();
    const launcher = new ControlledHopperLauncher();
    launcher.beforeLaunch = async (callIndex) => {
      if (callIndex === 1) {
        firstController.abort("first caller left");
        return "proceed";
      }
      return "fail-clean";
    };
    launcher.beforeCleanup = async (callIndex) => {
      if (callIndex === 1) await cleanupGate.hold();
    };
    const client = createClient({ launcher });

    const first = client.start(firstController.signal);
    try {
      await cleanupGate.reached(first, "clean abandoned Hopper cleanup");
      const retry = client.start();
      expect(launcher.launchCalls).toBe(1);

      cleanupGate.release();
      const [firstResult, retryResult] = await Promise.all([first, retry]);
      expect(firstResult).toMatchObject({
        ok: false,
        error: { _tag: "HopperCancelledError", cleanupIncomplete: false },
      });
      expect(retryResult).toMatchObject({
        ok: false,
        error: { _tag: "HopperStartError" },
      });
      expect(launcher.launchCalls).toBe(2);
      await expectRemoved(launcher.sessions[0]?.directory);
    } finally {
      cleanupGate.release();
      await Promise.allSettled([first]);
    }
  });

  it("returns the retained failure without relaunching when an abandoned startup fails cleanup", async () => {
    const cleanupGate = phaseGate();
    const firstController = new AbortController();
    const launcher = new ControlledHopperLauncher();
    launcher.allowCleanup = false;
    launcher.beforeLaunch = async (callIndex) => {
      if (callIndex === 1) firstController.abort("final waiter cancelled");
      return "proceed";
    };
    launcher.beforeCleanup = async (callIndex) => {
      if (callIndex === 1) await cleanupGate.hold();
    };
    const client = createClient({ launcher });

    const first = client.start(firstController.signal);
    try {
      await cleanupGate.reached(first, "failing abandoned Hopper cleanup");
      const retryWhileCleaning = client.start();
      cleanupGate.release();

      const [firstResult, retryResult] = await Promise.all([
        first,
        retryWhileCleaning,
      ]);
      expect(firstResult).toMatchObject({
        ok: false,
        error: { _tag: "ProviderAdapterError", cleanupIncomplete: true },
      });
      if (firstResult.ok || retryResult.ok)
        throw new Error("Expected retained Hopper cleanup failure");
      expect(retryResult.error).toBe(firstResult.error);
      expect(launcher.launchCalls).toBe(1);
      // Hopper clears #startupAttempt on failure so health reports failure, not busy.
      expect(client.operationHealth().state).not.toBe("busy");

      // A later start still observes the retained failure via #startupFailureResult.
      const blocked = await client.start();
      if (blocked.ok) throw new Error("Expected replacement startup to block");
      expect(blocked.error).toBe(firstResult.error);
      expect(launcher.launchCalls).toBe(1);

      launcher.allowCleanup = true;
      await expect(client.close()).resolves.toEqual({ ok: true, value: null });
      expect(firstResult.error.cleanupIncomplete).toBe(false);
      await expectRemoved(launcher.sessions[0]?.directory);
    } finally {
      launcher.allowCleanup = true;
      cleanupGate.release();
      await Promise.allSettled([first]);
    }
  });

  it("cancels a startup waiting on an in-flight close with the caller's opaque reason while close succeeds", async () => {
    const closeGate = phaseGate();
    let gateNextCleanup = false;
    const launcher = new ControlledHopperLauncher();
    launcher.launcherCleanupHook = async () => {
      if (!gateNextCleanup) return;
      gateNextCleanup = false;
      await closeGate.hold();
    };
    const client = createClient({ launcher });

    gateNextCleanup = true;
    const closing = client.close();
    try {
      await closeGate.reached(closing, "in-flight Hopper close");
      const controller = new AbortController();
      const reason = { source: "hopper-cancel-during-close" };
      const waitingStart = client.start(controller.signal);
      controller.abort(reason);

      const startResult = await waitingStart;
      expect(startResult).toMatchObject({
        ok: false,
        error: { _tag: "HopperCancelledError" },
      });
      if (startResult.ok) throw new Error("Expected cancelled start wait");
      expect(startResult.error.cause).toBe(reason);

      closeGate.release();
      await expect(closing).resolves.toEqual({ ok: true, value: null });
      expect(launcher.launchCalls).toBe(0);
    } finally {
      closeGate.release();
      await closing.catch(() => undefined);
    }
  });

  it("returns the exact failed close result when start waits on a failed close, then recovers on cleanup retry", async () => {
    const closeGate = phaseGate();
    const launcher = new ControlledHopperLauncher();
    launcher.allowCleanup = false;
    const client = createClient({ launcher, startupTimeoutMs: 100 });

    // Trigger a failed startup that retains owned process + runtime root.
    const initial = await client.start();
    expect(initial).toMatchObject({
      ok: false,
      error: { _tag: "ProviderAdapterError", cleanupIncomplete: true },
    });
    const sessionDir = launcher.sessions[0]?.directory;
    if (sessionDir === undefined) throw new Error("Missing runtime directory");
    await access(sessionDir);

    let gateCloseAttempt = true;
    launcher.beforeCleanup = async () => {
      if (!gateCloseAttempt) return;
      gateCloseAttempt = false;
      await closeGate.hold();
    };

    const closing = client.close();
    try {
      await closeGate.reached(closing, "in-flight failing Hopper close");
      const waitingStart = client.start();
      closeGate.release();

      const [closedResult, startResult] = await Promise.all([
        closing,
        waitingStart,
      ]);
      expect(closedResult).toMatchObject({
        ok: false,
        error: { _tag: "ProviderAdapterError", cleanupIncomplete: true },
      });
      if (closedResult.ok || startResult.ok)
        throw new Error("Expected failed close and blocked start");
      expect(closedResult.error).toBeInstanceOf(ProviderCleanupError);
      // Hopper returns the close result itself, unlike Ghidra's wrapper error.
      expect(startResult).toBe(closedResult);
      expect(startResult.error).toBe(closedResult.error);
      expect(launcher.launchCalls).toBe(1);
      expect(client.operationHealth().state).not.toBe("busy");

      launcher.allowCleanup = true;
      await expect(client.close()).resolves.toEqual({ ok: true, value: null });
      expect(closedResult.error.cleanupIncomplete).toBe(false);
      if (!initial.ok) expect(initial.error.cleanupIncomplete).toBe(false);
      await expectRemoved(sessionDir);

      // Next start launches fresh attempt #2.
      launcher.beforeLaunch = async () => "fail-clean";
      const next = await client.start();
      expect(next).toMatchObject({
        ok: false,
        error: { _tag: "HopperStartError" },
      });
      expect(launcher.launchCalls).toBe(2);
    } finally {
      launcher.allowCleanup = true;
      closeGate.release();
      await closing.catch(() => undefined);
    }
  });

  it.each(["final-waiter-cancel", "owner-close"] as const)(
    "cleans up a late launcher completion that arrives after %s and leaves the client not ready",
    async (trigger) => {
      const launchGate = phaseGate();
      const launcher = new ControlledHopperLauncher();
      launcher.beforeLaunch = async () => {
        // Deliberately ignore signal so the launch resolves AFTER interruption.
        await launchGate.hold();
        return "proceed";
      };
      const client = createClient({ launcher });
      const controller = new AbortController();
      const reason = { source: "late-hopper-launch-cancel" };
      const starting = client.start(controller.signal);
      try {
        await launchGate.reached(starting, "late Hopper launch");
        const closing = trigger === "owner-close" ? client.close() : undefined;
        if (trigger === "final-waiter-cancel") controller.abort(reason);
        launchGate.release();

        const result = await starting;
        if (trigger === "final-waiter-cancel") {
          expect(result).toMatchObject({
            ok: false,
            error: { _tag: "HopperCancelledError", cleanupIncomplete: false },
          });
          if (!result.ok) expect(result.error.cause).toBe(reason);
        } else {
          expect(result).toMatchObject({
            ok: false,
            error: {
              _tag: "HopperProtocolError",
              message: "Hopper session closed during startup",
              cleanupIncomplete: false,
            },
          });
          await expect(closing).resolves.toEqual({ ok: true, value: null });
          expect(controller.signal.aborted).toBe(false);
        }
        expect(client.isReady()).toBe(false);
        expect(launcher.processes).toHaveLength(1);
        const child = launcher.processes[0];
        if (child === undefined) throw new Error("Expected launched child");
        expect(child.exitCode !== null || child.signalCode !== null).toBe(true);
        await expectRemoved(launcher.sessions[0]?.directory);
      } finally {
        launchGate.release();
        await Promise.allSettled([starting]);
      }
    },
  );
});
