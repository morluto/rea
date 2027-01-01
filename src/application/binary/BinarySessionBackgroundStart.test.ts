import { describe, expect, it, onTestFinished } from "vitest";

import { createSessionExecutable } from "../../../tests/fixtures/sessionExecutable.js";
import {
  availableFixtureProvider,
  noProviderEffects,
  supportedFixtureTarget,
} from "../../../tests/fixtures/analysisExecution.js";
import { createAnalysisProfile } from "../../domain/analysisProfile.js";
import { ProviderAdapterError } from "../../domain/providerAdapterError.js";
import { err, ok, type Result } from "../../domain/result.js";
import type { AnalysisError } from "../../domain/analysisErrorBase.js";
import { createAnalysisExecution } from "../../ports/AnalysisProvider.js";
import type {
  AnalysisClient,
  AnalysisProviderCandidate,
  ProviderIdentity,
} from "../../ports/AnalysisProvider.js";
import { DeferredAnalysisClient } from "../../providers/DeferredAnalysisClient.js";
import { SharedStartupAttempt } from "../../process/SharedStartupAttempt.js";
import { openBinaryInputSchema } from "../../contracts/sessionLifecycleInputs.js";
import { awaitAcknowledgement } from "../../../tests/fixtures/lifecycleAcknowledgement.js";
import { AnalysisProviderRegistry } from "./AnalysisProviderRegistry.js";
import { BinarySession } from "./BinarySession.js";
import { SessionProviderRouter } from "./SessionProviderRouter.js";

const ghidraIdentity = {
  id: "ghidra",
  name: "Ghidra",
  version: "12.2",
} as const satisfies ProviderIdentity;

class FakeGhidraClient implements AnalysisClient {
  constructor(private readonly identity: ProviderIdentity) {}
  starts = 0;
  closed = 0;
  startSignal: AbortSignal | undefined;
  #attempt: SharedStartupAttempt<Result<null, AnalysisError>> | undefined;
  #release: (() => void) | undefined;
  #fail: ((error: Error) => void) | undefined;
  failNextStart = false;
  dead = false;
  healthState: "idle" | "busy" | "exited" | "unreachable" | undefined;
  healthProbes = 0;
  reuseBlocked = false;
  executeGate: Promise<void> | undefined;
  onExecuteEntered: (() => void) | undefined;
  closeGate: Promise<void> | undefined;
  onCloseEntered: (() => void) | undefined;
  #resets = 0;

  releaseStart(): void {
    this.#release?.();
  }

  resetProgram(): void {
    this.#resets += 1;
    this.#attempt = undefined;
    this.#release = undefined;
    this.#fail = undefined;
  }

  sessionResets: NonNullable<AnalysisClient["sessionResets"]> = () =>
    this.#resets === 0
      ? []
      : [
          {
            provider_id: "ghidra",
            reason: "active_request_cancelled",
            count: this.#resets,
            remediation: "Check the current Program before reapplying edits.",
          },
        ];

  failStart(): void {
    this.#fail?.(new Error("analysis exploded"));
  }

  operationHealthSnapshot: NonNullable<
    AnalysisClient["operationHealthSnapshot"]
  > = () =>
    this.healthState === undefined
      ? undefined
      : {
          state: this.healthState,
          stage: null,
          retryAction:
            this.healthState === "exited" ||
            this.healthState === "unreachable"
              ? "restart_provider"
              : this.healthState === "busy"
                ? "wait"
                : null,
          exitCode: this.healthState === "exited" ? 1 : null,
          requests: [],
        };

  async #start(
    signal: AbortSignal | undefined,
  ): Promise<Result<null, AnalysisError>> {
    if (this.#attempt === undefined) {
      this.starts += 1;
      const fail = this.failNextStart;
      this.failNextStart = false;
      this.#attempt = new SharedStartupAttempt(async (ownerSignal) => {
        this.startSignal = ownerSignal;
        try {
          await new Promise<void>((resolve, reject) => {
            this.#release = resolve;
            this.#fail = reject;
            ownerSignal.addEventListener(
              "abort",
              () => reject(new Error("startup aborted")),
              { once: true },
            );
            if (fail) reject(new Error("analysis exploded"));
          });
          return ok(null);
        } catch (cause) {
          return err(new ProviderAdapterError("ghidra", "health", { cause }));
        }
      });
      const attempt = this.#attempt;
      void attempt.promise.then((result) => {
        if (!result.ok && this.#attempt === attempt) this.#attempt = undefined;
      });
    }
    const waited = await this.#attempt.wait(signal);
    if (waited.status === "completed") return waited.value;
    if (waited.status === "stopped") return waited.value;
    return err(new ProviderAdapterError("ghidra", "health"));
  }

  prepareAnalysis: NonNullable<AnalysisClient["prepareAnalysis"]> = (options) =>
    this.#start(options?.signal);

  reuseReadiness: NonNullable<AnalysisClient["reuseReadiness"]> = () =>
    this.reuseBlocked ? "blocked" : "unknown";

  execute: AnalysisClient["execute"] = async (
    operation,
    _parameters,
    options,
  ) => {
    if (this.dead) return err(new ProviderAdapterError("ghidra", operation));
    if ((operation as string) === "health") {
      this.healthProbes += 1;
      return ok(createAnalysisExecution(null, this.identity));
    }
    const started = await this.#start(options?.signal);
    if (!started.ok) return started;
    this.onExecuteEntered?.();
    await this.executeGate;
    return ok(
      createAnalysisExecution(
        operation === "health" ? null : `fake:${operation}`,
        this.identity,
      ),
    );
  };

  close: AnalysisClient["close"] = async () => {
    this.onCloseEntered?.();
    await this.closeGate;
    this.closed += 1;
    this.#attempt?.close();
    await this.#attempt?.promise.catch(() => undefined);
    return ok(null);
  };
}

const createSession = (
  identity: ProviderIdentity & { readonly version: string } = ghidraIdentity,
) => {
  const clients: FakeGhidraClient[] = [];
  const candidate: AnalysisProviderCandidate = {
    identity: () => identity,
    capabilities: () => [
      {
        provider: identity,
        operation: "address_name",
        available: true,
        reason: null,
        effects: noProviderEffects(),
        limitations: [],
      },
    ],
    inspectAvailability: availableFixtureProvider,
    inspectTargetSupport: supportedFixtureTarget,
    resolveAnalysisProfile: () =>
      Promise.resolve(
        ok({
          profile: createAnalysisProfile(identity, { fixture: true }),
        }),
      ),
    createClient: () =>
      new DeferredAnalysisClient(async () => {
        const client = new FakeGhidraClient(identity);
        clients.push(client);
        return client;
      }, identity.id),
  };
  const session = new BinarySession(
    SessionProviderRouter.selectable(
      new AnalysisProviderRegistry([candidate]),
      [],
    ),
  );
  onTestFinished(async () => {
    await session.dispose();
  });
  return { session, clients };
};

const analysisStart = async (session: BinarySession) => {
  const status = (await session.status()) as Record<string, unknown>;
  return status["analysis_start"] as
    | {
        state: string;
        error?: {
          code: string;
          message: string;
          remediation: { action: string };
          retry_class?: string;
          details?: Record<string, unknown>;
        };
      }
    | undefined;
};

const settle = () => new Promise((resolve) => setTimeout(resolve, 10));

describe("background analysis start", () => {
  it("accepts analysis_mode in the open_binary input", () => {
    const parsed = openBinaryInputSchema.parse({
      path: "/tmp/target",
      analysis_mode: "background",
    });
    expect(parsed.analysis_mode).toBe("background");
  });

  it("keeps default opens lazy and reports no background attempt", async () => {
    const { session, clients } = createSession();
    const target = await createSessionExecutable();
    const opened = await session.open(target);
    expect(opened.ok, opened.ok ? undefined : opened.error.message).toBe(true);
    expect(clients).toHaveLength(0);
    expect(await analysisStart(session)).toBeUndefined();
  });

  it("returns from open while startup is preparing, then reports ready", async () => {
    const { session, clients } = createSession();
    const target = await createSessionExecutable();
    const opened = await session.open(target, { analysisMode: "background" });
    expect(opened.ok, opened.ok ? undefined : opened.error.message).toBe(true);
    await settle();
    expect(clients).toHaveLength(1);
    expect(clients[0]?.starts).toBe(1);
    expect((await analysisStart(session))?.state).toBe("preparing");
    clients[0]?.releaseStart();
    await settle();
    expect((await analysisStart(session))?.state).toBe("ready");
    const executed = await session.execute("address_name", {});
    expect(executed.ok, executed.ok ? undefined : executed.error.message).toBe(
      true,
    );
    expect(clients[0]?.starts).toBe(1);
  });

  it("releases a cancelled waiter and joins the same attempt later", async () => {
    const { session, clients } = createSession();
    const target = await createSessionExecutable();
    expect(
      (await session.open(target, { analysisMode: "background" })).ok,
    ).toBe(true);
    await settle();
    const controller = new AbortController();
    const waiting = session.execute(
      "address_name",
      {},
      {
        signal: controller.signal,
      },
    );
    await settle();
    controller.abort();
    const cancelled = await waiting;
    expect(cancelled.ok).toBe(false);
    expect(clients[0]?.startSignal?.aborted).toBe(false);
    expect((await analysisStart(session))?.state).toBe("preparing");
    clients[0]?.releaseStart();
    await settle();
    const joined = await session.execute("address_name", {});
    expect(joined.ok, joined.ok ? undefined : joined.error.message).toBe(true);
    expect(clients[0]?.starts).toBe(1);
    expect((await analysisStart(session))?.state).toBe("ready");
  });

  it("reports a failed attempt and retries on a later explicit start", async () => {
    const { session, clients } = createSession();
    const target = await createSessionExecutable();
    expect(
      (await session.open(target, { analysisMode: "background" })).ok,
    ).toBe(true);
    await settle();
    clients[0]?.failStart();
    await settle();
    const failed = await analysisStart(session);
    expect(failed?.state).toBe("failed");
    expect(failed?.error?.message).toContain("ghidra");
    expect(failed?.error?.code).toBeTruthy();
    expect(failed?.error?.remediation.action).toBeTruthy();
    expect(
      (await session.open(target, { analysisMode: "background" })).ok,
    ).toBe(true);
    await settle();
    expect(clients).toHaveLength(2);
    expect(clients[0]?.closed).toBe(1);
    expect(clients[1]?.starts).toBe(1);
    expect((await analysisStart(session))?.state).toBe("preparing");
    clients[1]?.releaseStart();
    await settle();
    expect((await analysisStart(session))?.state).toBe("ready");
  });

  it("probes a retained lazy client before opting into background start", async () => {
    const { session, clients } = createSession();
    const target = await createSessionExecutable();
    expect((await session.open(target)).ok).toBe(true);
    const waiting = session.execute("address_name", {});
    await settle();
    clients[0]?.releaseStart();
    expect((await waiting).ok).toBe(true);
    if (clients[0] !== undefined) clients[0].dead = true;
    expect(
      (await session.open(target, { analysisMode: "background" })).ok,
    ).toBe(true);
    await settle();
    expect(clients).toHaveLength(2);
    expect(clients[0]?.closed).toBe(1);
    expect(clients[1]?.starts).toBe(1);
    expect((await analysisStart(session))?.state).toBe("preparing");
    clients[1]?.releaseStart();
    await settle();
    expect((await analysisStart(session))?.state).toBe("ready");
  });

  it("restarts preparation on the restored client after a cancelled switch", async () => {
    const { session, clients } = createSession();
    const target = await createSessionExecutable();
    const other = await createSessionExecutable();
    expect(
      (await session.open(target, { analysisMode: "background" })).ok,
    ).toBe(true);
    await settle();
    let releaseClose: (() => void) | undefined;
    let signalCloseEntered: (() => void) | undefined;
    const closeEntered = new Promise<void>((resolve) => {
      signalCloseEntered = resolve;
    });
    if (clients[0] !== undefined) {
      clients[0].closeGate = new Promise<void>((resolve) => {
        releaseClose = resolve;
      });
      clients[0].onCloseEntered = () => signalCloseEntered?.();
    }
    const controller = new AbortController();
    const switching = session.open(other, { signal: controller.signal });
    let switched: Awaited<typeof switching> | undefined;
    try {
      await awaitAcknowledgement(
        closeEntered,
        switching,
        "retired client close",
      );
      controller.abort();
    } finally {
      releaseClose?.();
      switched = await switching;
    }
    expect(switched?.ok).toBe(false);
    await settle();
    expect(session.activeTarget()?.path).toBe(target);
    expect(clients).toHaveLength(2);
    expect(clients[1]?.starts).toBe(1);
    expect((await analysisStart(session))?.state).toBe("preparing");
    clients[1]?.releaseStart();
    await settle();
    expect((await analysisStart(session))?.state).toBe("ready");
  });

  it("restarts background preparation after a provider Program reset", async () => {
    const { session, clients } = createSession();
    const target = await createSessionExecutable();
    expect(
      (await session.open(target, { analysisMode: "background" })).ok,
    ).toBe(true);
    await settle();
    clients[0]?.releaseStart();
    await settle();
    expect((await analysisStart(session))?.state).toBe("ready");
    expect(clients[0]?.starts).toBe(1);
    clients[0]?.resetProgram();
    const reopened = await session.open(target, {
      analysisMode: "background",
    });
    expect(reopened.ok).toBe(true);
    if (reopened.ok) expect(reopened.analysisStart?.state).toBe("preparing");
    await settle();
    expect(clients).toHaveLength(1);
    expect(clients[0]?.starts).toBe(2);
    expect((await analysisStart(session))?.state).toBe("preparing");
    clients[0]?.releaseStart();
    await settle();
    expect((await analysisStart(session))?.state).toBe("ready");
    const again = await session.open(target, { analysisMode: "background" });
    expect(again.ok).toBe(true);
    if (again.ok) expect(again.analysisStart?.state).toBe("ready");
    await settle();
    expect(clients[0]?.starts).toBe(2);
    expect((await analysisStart(session))?.state).toBe("ready");
  });

  it("does not report ready in session status after a provider Program reset", async () => {
    const { session, clients } = createSession();
    const target = await createSessionExecutable();
    expect(
      (await session.open(target, { analysisMode: "background" })).ok,
    ).toBe(true);
    await settle();
    clients[0]?.releaseStart();
    await settle();
    expect((await analysisStart(session))?.state).toBe("ready");
    clients[0]?.resetProgram();
    expect(await analysisStart(session)).toBeUndefined();
    let releaseExecute: (() => void) | undefined;
    let signalExecuteEntered: (() => void) | undefined;
    const executeEntered = new Promise<void>((resolve) => {
      signalExecuteEntered = resolve;
    });
    if (clients[0] !== undefined) {
      clients[0].executeGate = new Promise<void>((resolve) => {
        releaseExecute = resolve;
      });
      clients[0].onExecuteEntered = () => signalExecuteEntered?.();
    }
    const executing = session.execute("address_name", {});
    let executed: Awaited<typeof executing> | undefined;
    try {
      await settle();
      expect(clients[0]?.starts).toBe(2);
      expect(await analysisStart(session)).toBeUndefined();
      clients[0]?.releaseStart();
      await awaitAcknowledgement(executeEntered, executing, "gated execution");
      expect(await analysisStart(session)).toBeUndefined();
    } finally {
      clients[0]?.releaseStart();
      releaseExecute?.();
      executed = await executing;
    }
    expect(executed?.ok).toBe(true);
    expect((await analysisStart(session))?.state).toBe("ready");
  });

  it("does not report ready in session status after the transport dies", async () => {
    const { session, clients } = createSession();
    const target = await createSessionExecutable();
    expect(
      (await session.open(target, { analysisMode: "background" })).ok,
    ).toBe(true);
    await settle();
    clients[0]?.releaseStart();
    await settle();
    expect((await analysisStart(session))?.state).toBe("ready");
    if (clients[0] !== undefined) clients[0].healthState = "busy";
    expect((await analysisStart(session))?.state).toBe("ready");
    if (clients[0] !== undefined) {
      clients[0].healthState = "exited";
      clients[0].dead = true;
    }
    const status = (await session.status()) as Record<string, unknown>;
    expect(status["analysis_start"]).toBeUndefined();
    expect(status["provider_operation_health"]).toMatchObject({
      state: "exited",
    });
    const reopened = await session.open(target, {
      analysisMode: "background",
    });
    expect(reopened.ok).toBe(true);
    if (reopened.ok) expect(reopened.analysisStart?.state).toBe("preparing");
    await settle();
    expect(clients).toHaveLength(2);
    expect(clients[0]?.closed).toBe(1);
    expect(clients[1]?.starts).toBe(1);
    clients[1]?.releaseStart();
    await settle();
    expect((await analysisStart(session))?.state).toBe("ready");
  });

  it("retains a preparing startup on a lazy same-target reopen", async () => {
    const { session, clients } = createSession();
    const target = await createSessionExecutable();
    expect(
      (await session.open(target, { analysisMode: "background" })).ok,
    ).toBe(true);
    await settle();
    expect((await analysisStart(session))?.state).toBe("preparing");
    if (clients[0] !== undefined) clients[0].reuseBlocked = true;
    const probes = clients[0]?.healthProbes;
    const reopened = await session.open(target);
    expect(reopened.ok).toBe(true);
    await settle();
    expect(clients).toHaveLength(1);
    expect(clients[0]?.closed).toBe(0);
    expect(clients[0]?.healthProbes).toBe(probes);
    expect(clients[0]?.starts).toBe(1);
    expect((await analysisStart(session))?.state).toBe("preparing");
    clients[0]?.releaseStart();
    await settle();
    expect((await analysisStart(session))?.state).toBe("ready");
  });

  it("does not let a late result acknowledge a newer Program reset", async () => {
    const { session, clients } = createSession();
    const target = await createSessionExecutable();
    expect(
      (await session.open(target, { analysisMode: "background" })).ok,
    ).toBe(true);
    await settle();
    clients[0]?.releaseStart();
    await settle();
    expect((await analysisStart(session))?.state).toBe("ready");
    let releaseExecute: (() => void) | undefined;
    let signalExecuteEntered: (() => void) | undefined;
    const executeEntered = new Promise<void>((resolve) => {
      signalExecuteEntered = resolve;
    });
    if (clients[0] !== undefined) {
      clients[0].executeGate = new Promise<void>((resolve) => {
        releaseExecute = resolve;
      });
      clients[0].onExecuteEntered = () => signalExecuteEntered?.();
    }
    const executing = session.execute("address_name", {});
    try {
      await awaitAcknowledgement(executeEntered, executing, "gated execution");
      clients[0]?.resetProgram();
    } finally {
      releaseExecute?.();
    }
    expect((await executing).ok).toBe(true);
    const reopened = await session.open(target, {
      analysisMode: "background",
    });
    expect(reopened.ok).toBe(true);
    if (reopened.ok) expect(reopened.analysisStart?.state).toBe("preparing");
    await settle();
    expect(clients).toHaveLength(1);
    expect(clients[0]?.starts).toBe(2);
    clients[0]?.releaseStart();
    await settle();
    expect((await analysisStart(session))?.state).toBe("ready");
  });

  it("close_binary stops and cleans up a preparing attempt", async () => {
    const { session, clients } = createSession();
    const target = await createSessionExecutable();
    expect(
      (await session.open(target, { analysisMode: "background" })).ok,
    ).toBe(true);
    await settle();
    const closed = await session.close();
    expect(closed.ok).toBe(true);
    expect(clients[0]?.closed).toBe(1);
    expect(clients[0]?.startSignal?.aborted).toBe(true);
    const status = (await session.status()) as Record<string, unknown>;
    expect(status["open"]).toBe(false);
  });

  it("dispose stops and cleans up a preparing attempt", async () => {
    const { session, clients } = createSession();
    const target = await createSessionExecutable();
    expect(
      (await session.open(target, { analysisMode: "background" })).ok,
    ).toBe(true);
    await settle();
    const disposed = await session.dispose();
    expect(disposed.ok).toBe(true);
    expect(clients[0]?.closed).toBe(1);
    expect(clients[0]?.startSignal?.aborted).toBe(true);
  });

  it("switching target stops the preparing attempt", async () => {
    const { session, clients } = createSession();
    const target = await createSessionExecutable();
    const other = await createSessionExecutable();
    expect(
      (await session.open(target, { analysisMode: "background" })).ok,
    ).toBe(true);
    await settle();
    expect((await session.open(other)).ok).toBe(true);
    expect(clients[0]?.closed).toBe(1);
    expect(clients[0]?.startSignal?.aborted).toBe(true);
    expect(await analysisStart(session)).toBeUndefined();
  });

  it("refuses background start for a non-Ghidra provider without dropping the session", async () => {
    const identity = {
      id: "fixture",
      name: "Fixture",
      version: "1",
    };
    const { session } = createSession(identity);
    const target = await createSessionExecutable();
    expect((await session.open(target)).ok).toBe(true);
    const refused = await session.open(target, {
      analysisMode: "background",
    });
    expect(refused.ok).toBe(false);
    expect(session.activeTarget()?.path).toBe(target);
  });
});
