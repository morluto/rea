import { EventEmitter } from "node:events";

import { expect, it, onTestFinished, vi } from "vitest";

import { browserScenarioSchema } from "../domain/browserScenario.js";
import { projectAnalysisError } from "../domain/analysisErrorProjection.js";
import { BrowserObservationError } from "../domain/browserObservationError.js";
import { waitFor } from "../../tests/support/testWait.js";
import { resolveScenarioSecrets } from "../../tests/fixtures/browserScenarioSecrets.js";
import { CdpCommandRejection } from "./CdpCommandRejection.js";
import {
  admitCdpReply,
  type CdpCommand,
  type CdpCommandParams,
  type CdpCommandResult,
} from "./protocol/CdpCommands.js";
import { receiveCdpEvent, type CdpReceivedEvent } from "./CdpConnection.js";
import type { BrowserStartupCoordinator } from "./PlaywrightScenarioStartupProxy.js";
import {
  PlaywrightScenarioStorage,
  type StorageBrowserConnection,
} from "./PlaywrightScenarioStorage.js";

class FakeCdp extends EventEmitter {
  readonly calls: { readonly method: string; readonly params?: unknown }[] = [];
  targetId = "root-target";
  storageKey = "https://storage.example.test";
  frameTree: unknown = {
    frame: { id: "root-frame", securityOrigin: "https://storage.example.test" },
  };
  failDetachCount = 0;
  holdDetach = false;
  resolveDetach: (() => void) | undefined;
  holdMethod: string | undefined;
  heldReply: (() => void) | undefined;
  autoReplyNested = false;
  readonly pendingNested: {
    readonly sessionId: string;
    readonly id: number;
    readonly method: string;
    readonly params?: unknown;
  }[] = [];
  detachCalls = 0;

  async send(method: string, params?: unknown): Promise<unknown> {
    this.calls.push({ method, params });
    if (method === "Target.sendMessageToTarget") {
      const { sessionId, message } = params as {
        sessionId: string;
        message: string;
      };
      const command = JSON.parse(message) as {
        id: number;
        method: string;
        params?: unknown;
      };
      this.pendingNested.push({ sessionId, ...command });
      if (this.autoReplyNested)
        this.replyNested(sessionId, command.id, this.resultFor(command.method));
    }
    const result = this.resultFor(method);
    if (method === this.holdMethod) {
      return new Promise((resolve) => {
        this.heldReply = () => resolve(result);
      });
    }
    return result;
  }

  private resultFor(method: string): object {
    if (method === "Target.getTargetInfo")
      return { targetInfo: { targetId: this.targetId } };
    if (method === "Debugger.setBreakpointByUrl")
      return { breakpointId: "breakpoint" };
    if (method === "Page.addScriptToEvaluateOnNewDocument")
      return { identifier: "script" };
    if (method === "Storage.getStorageKey")
      return { storageKey: this.storageKey };
    if (method === "Page.getFrameTree") return { frameTree: this.frameTree };
    if (method === "Debugger.evaluateOnCallFrame")
      return { result: { type: "undefined" } };
    return {};
  }

  async detach(): Promise<void> {
    this.detachCalls += 1;
    if (this.failDetachCount > 0) {
      this.failDetachCount -= 1;
      throw new Error("one-shot CDP detach failure");
    }
    if (this.holdDetach)
      await new Promise<void>((resolve) => {
        this.resolveDetach = resolve;
      });
  }

  releaseHeldReply(): void {
    this.heldReply?.();
    this.heldReply = undefined;
    this.holdMethod = undefined;
  }

  releaseDetach(): void {
    this.holdDetach = false;
    this.resolveDetach?.();
    this.resolveDetach = undefined;
  }

  replyNested(sessionId: string, id: number, result = {}): void {
    queueMicrotask(() => this.emitNested(sessionId, { id, result }));
  }

  emitNested(sessionId: string, message: object): void {
    this.emit("Target.receivedMessageFromTarget", {
      sessionId,
      message: JSON.stringify(message),
    });
  }
}

const scenario = () =>
  browserScenarioSchema.parse({
    browser: {
      mode: "connect",
      cdp_endpoint: "http://127.0.0.1:9222",
      target_id: "root-target",
    },
    start_url: { url: "https://storage.example.test/" },
    actions: [{ step_id: "wait", action: "wait_for_timeout", duration_ms: 1 }],
    storage: {
      local_storage: [
        {
          origin: "https://storage.example.test",
          entries: [
            {
              name: "local-seed",
              value: { source: "literal", value: "local-value" },
            },
          ],
        },
      ],
      session_storage: [
        {
          origin: "https://storage.example.test",
          entries: [
            {
              name: "session-seed",
              value: { source: "literal", value: "session-value" },
            },
          ],
        },
      ],
    },
  });

const launchScenario = () =>
  browserScenarioSchema.parse({
    ...scenario(),
    browser: { mode: "launch", executable_path: process.execPath },
  });

class FakePage extends EventEmitter {
  readonly cdp = new FakeCdp();
  constructor(targetId: string) {
    super();
    this.cdp.targetId = targetId;
  }
}

const fixture = (
  cdp: FakeCdp,
  resolveCdp?: (page: EventEmitter) => Promise<FakeCdp>,
) => {
  const page = new EventEmitter();
  const context = new EventEmitter();
  const browser = new EventEmitter();
  return {
    page,
    context,
    browser,
    contextApi: Object.assign(context, {
      browser: () => browser,
      newCDPSession: async (opened: EventEmitter) =>
        resolveCdp === undefined
          ? opened instanceof FakePage
            ? opened.cdp
            : cdp
          : resolveCdp(opened),
    }),
  };
};

const waitForCall = (cdp: FakeCdp, method: string) =>
  waitFor(
    () => expect(cdp.calls.map((call) => call.method)).toContain(method),
    { interval: 1 },
  );

const storageCleanupDeadlineMs = 1_000;

const useStorageClock = () => {
  vi.useFakeTimers();
  onTestFinished(() => void vi.useRealTimers());
};

const createInitializedStorage = async (
  context: ReturnType<typeof fixture>["contextApi"],
  page: ReturnType<typeof fixture>["page"],
  input = scenario(),
  options: { readonly signal?: AbortSignal } = {},
) => {
  const owner = await PlaywrightScenarioStorage.create(
    { context: context as never, page: page as never },
    input,
    resolveScenarioSecrets(input, {}),
    options,
  );
  await owner?.initialize(page as never, context as never);
  return owner;
};

const emitSeedPause = (
  cdp: FakeCdp,
  origin = "https://storage.example.test",
  sessionId?: string,
): void => {
  const addScript = cdp.calls.find(
    ({ method }) => method === "Page.addScriptToEvaluateOnNewDocument",
  );
  if (addScript === undefined)
    throw new Error("Storage seed script is missing");
  const sourceUrl = (addScript.params as { readonly worldName: string })
    .worldName;
  const emit = (method: string, params: object): void => {
    if (sessionId === undefined) cdp.emit(method, params);
    else cdp.emitNested(sessionId, { method, params });
  };
  emit("Runtime.executionContextCreated", {
    context: {
      id: 4,
      origin,
      name: sourceUrl,
      auxData: { frameId: "root-frame" },
    },
  });
  emit("Debugger.scriptParsed", {
    scriptId: "seed-script",
    executionContextId: 4,
    url: sourceUrl,
  });
  emit("Debugger.paused", {
    callFrames: [
      {
        callFrameId: "seed-frame",
        location: { scriptId: "seed-script" },
      },
    ],
  });
};

it("seeds each local partition and each top-level session before resuming its script", async () => {
  const cdp = new FakeCdp();
  const { page, contextApi } = fixture(cdp);
  const base = scenario();
  const origin = "https://storage.example.test";
  const sessionOnly = "https://session.example.test";
  const input = browserScenarioSchema.parse({
    ...base,
    storage: {
      ...base.storage,
      session_storage: [
        ...base.storage.session_storage,
        ...base.storage.session_storage.map((seed) => ({
          ...seed,
          origin: sessionOnly,
        })),
      ],
    },
  });
  const owner = await createInitializedStorage(contextApi, page, input);
  if (owner === undefined) throw new Error("Expected storage owner");
  const attach = (type: string, sessionId = type): void => {
    cdp.emit("Target.attachedToTarget", {
      sessionId,
      targetInfo: { type, targetId: `${sessionId}-target` },
    });
  };
  attach("iframe", "navigated-away-iframe");
  await waitForCall(cdp, "Target.sendMessageToTarget");
  cdp.emit("Target.detachedFromTarget", { sessionId: "navigated-away-iframe" });
  await owner.settle();
  cdp.autoReplyNested = true;

  cdp.emit("Debugger.paused", {
    callFrames: [
      { callFrameId: "caller-frame", location: { scriptId: "caller-script" } },
    ],
  });
  await owner.settle();
  const rootWrites = () =>
    cdp.calls.filter(({ method }) => method === "Debugger.evaluateOnCallFrame");
  const resumes = () =>
    cdp.calls.filter(({ method }) => method === "Debugger.resume");
  expect(rootWrites()).toEqual([]);
  expect(resumes()).toEqual([]);

  for (const key of [
    origin,
    origin,
    `${origin}/^0https://top-level.example`,
    sessionOnly,
  ]) {
    cdp.storageKey = key;
    emitSeedPause(cdp, key === sessionOnly ? sessionOnly : origin);
    await owner.settle();
  }
  const local = '"local":[["local-seed","local-value"]]';
  const session = '"session":[["session-seed","session-value"]]';
  expect(rootWrites().map(({ params }) => params)).toMatchObject([
    {
      callFrameId: "seed-frame",
      expression: expect.stringContaining(`${local},${session}`),
    },
    {
      callFrameId: "seed-frame",
      expression: expect.stringContaining(`${local},${session}`),
    },
    {
      callFrameId: "seed-frame",
      expression: expect.stringContaining(`"local":[],${session}`),
    },
  ]);
  expect(
    cdp.calls.findIndex(
      ({ method }) => method === "Debugger.evaluateOnCallFrame",
    ),
  ).toBeLessThan(
    cdp.calls.findIndex(({ method }) => method === "Debugger.resume"),
  );

  cdp.storageKey = origin;
  for (const type of ["iframe", "page"]) {
    attach(type);
    await owner.settle();
    emitSeedPause(cdp, origin, type);
    await owner.settle();
  }
  expect(
    cdp.pendingNested.filter(
      ({ method }) => method === "Debugger.evaluateOnCallFrame",
    ),
  ).toMatchObject([
    {
      sessionId: "page",
      params: { expression: expect.stringContaining(`"local":[],${session}`) },
    },
  ]);
  await owner.close();
  expect(cdp.detachCalls).toBe(1);
});

it.each([
  {
    label: "inherited origin",
    frameTree: {
      frame: {
        id: "other-frame",
        securityOrigin: "https://other.example.test",
      },
      childFrames: [
        {
          frame: {
            id: "root-frame",
            url: "about:blank",
            securityOrigin: "https://storage.example.test",
          },
        },
      ],
    },
    methods: [
      "Page.getFrameTree",
      "Storage.getStorageKey",
      "Debugger.evaluateOnCallFrame",
      "Debugger.resume",
    ],
  },
  {
    label: "unseeded origin",
    origin: "https://unseeded.example.test",
    methods: ["Debugger.resume"],
  },
  ...[
    {
      label: "wrong frame",
      frameTree: {
        frame: {
          id: "other-frame",
          securityOrigin: "https://storage.example.test",
        },
      },
    },
    {
      label: "URL alone",
      frameTree: {
        frame: { id: "root-frame", url: "https://storage.example.test/" },
      },
    },
    {
      label: "empty security origin",
      frameTree: { frame: { id: "root-frame", securityOrigin: "" } },
    },
    {
      label: "malformed tree",
      frameTree: undefined,
      message:
        "CDP Page.getFrameTree returned a malformed result at /frameTree",
    },
  ].map((row) => ({
    ...row,
    fails: true,
    methods: ["Page.getFrameTree", "Debugger.resume"],
  })),
])("resolves storage applicability for $label before resuming", async (row) => {
  const cdp = new FakeCdp();
  if ("frameTree" in row) cdp.frameTree = row.frameTree;
  const { page, contextApi } = fixture(cdp);
  const owner = await createInitializedStorage(contextApi, page);
  if (owner === undefined) throw new Error("Expected storage owner");
  const beforePause = cdp.calls.length;
  emitSeedPause(cdp, "origin" in row ? row.origin : "");
  if ("fails" in row) {
    const error = await owner.settle().catch((cause: unknown) => cause);
    if (!(error instanceof BrowserObservationError))
      throw new Error("Expected a storage protocol failure");
    expect(error.reason).toBe("protocol_error");
    if (row.message !== undefined)
      expect(projectAnalysisError(error).message).toContain(row.message);
  } else await owner.settle();
  expect(cdp.calls.slice(beforePause).map(({ method }) => method)).toEqual(
    row.methods,
  );
  await owner.close();
});

it("retains unknown popup seed coverage in connect mode without claiming root failure", async () => {
  const cdp = new FakeCdp();
  const { page, contextApi } = fixture(cdp);
  const owner = await createInitializedStorage(contextApi, page, scenario());
  emitSeedPause(cdp);
  await owner?.settle();
  expect(owner?.limitations()).toEqual([]);
  contextApi.emit("page", new EventEmitter());
  expect(owner?.limitations()).toEqual([]);
  page.emit("popup", new EventEmitter());
  expect(owner?.limitations()).toEqual([
    expect.stringContaining("unknown for discovered popup top-level contexts"),
  ]);
  await owner?.close();
  expect(owner?.limitations()).toHaveLength(1);
  expect(contextApi.listenerCount("page")).toBe(0);
  expect(page.listenerCount("popup")).toBe(0);
});
it("retries the owning CDP detach after a failed attempt", async () => {
  const cdp = new FakeCdp();
  const { page, contextApi } = fixture(cdp);
  const owner = await createInitializedStorage(contextApi, page);
  cdp.failDetachCount = 1;

  await expect(owner?.close(true)).rejects.toMatchObject({
    _tag: "BrowserObservationError",
    reason: "cleanup_failed",
  });
  expect(cdp.detachCalls).toBe(1);
  expect(cdp.listenerCount("Debugger.paused")).toBe(1);

  await expect(owner?.close(true)).resolves.toEqual({
    loadingStopped: true,
  });
  await expect(owner?.close(true)).resolves.toEqual({ loadingStopped: true });
  expect(cdp.detachCalls).toBe(2);
  expect(cdp.listenerCount("Debugger.paused")).toBe(0);
  expect(
    cdp.calls.filter(({ method }) => method === "Page.stopLoading"),
  ).toHaveLength(1);
});

it("reports an unconfirmed stop when root initialization is still pending", async () => {
  const cdp = new FakeCdp();
  cdp.holdMethod = "Target.getTargetInfo";
  const { page, contextApi } = fixture(cdp);
  const input = scenario();
  const owner = await PlaywrightScenarioStorage.create(
    { context: contextApi as never, page: page as never },
    input,
    resolveScenarioSecrets(input, {}),
  );
  const initialization = owner?.initialize(page as never, contextApi as never);
  await waitForCall(cdp, "Target.getTargetInfo");

  const closing = owner?.close(true);
  cdp.releaseHeldReply();
  await expect(initialization).resolves.toBeUndefined();
  await expect(closing).resolves.toEqual({ loadingStopped: false });
  expect(
    cdp.calls.filter(({ method }) => method === "Page.stopLoading"),
  ).toHaveLength(0);
  expect(cdp.detachCalls).toBe(1);
});

it("does not create storage instrumentation when there are no storage seeds", async () => {
  const cdp = new FakeCdp();
  const { page, contextApi } = fixture(cdp);
  const empty = browserScenarioSchema.parse({
    browser: { mode: "launch", executable_path: process.execPath },
    start_url: { url: "https://storage.example.test/" },
    actions: [{ step_id: "wait", action: "wait_for_timeout", duration_ms: 1 }],
  });
  expect(
    await PlaywrightScenarioStorage.create(
      { context: contextApi as never, page: page as never },
      empty,
      resolveScenarioSecrets(empty, {}),
    ),
  ).toBeUndefined();
  expect(cdp.calls).toEqual([]);
});

it("detaches after setup cancellation even while script installation is pending", async () => {
  const cdp = new FakeCdp();
  cdp.holdMethod = "Page.addScriptToEvaluateOnNewDocument";
  const { page, contextApi } = fixture(cdp);
  const input = scenario();
  const controller = new AbortController();
  const owner = await PlaywrightScenarioStorage.create(
    { context: contextApi as never, page: page as never },
    input,
    resolveScenarioSecrets(input, {}),
    { signal: controller.signal },
  );
  const initialization = owner?.initialize(page as never, contextApi as never);
  await waitForCall(cdp, "Page.addScriptToEvaluateOnNewDocument");
  controller.abort();
  await expect(initialization).rejects.toMatchObject({
    _tag: "AnalysisCancelledError",
  });

  useStorageClock();
  const closing = owner?.close();
  await vi.advanceTimersByTimeAsync(storageCleanupDeadlineMs);
  expect(cdp.detachCalls).toBe(1);
  await closing;
  expect(
    cdp.calls.some(
      ({ method }) => method === "Page.removeScriptToEvaluateOnNewDocument",
    ),
  ).toBe(false);
  cdp.releaseHeldReply();
});

it("cancels a pending storage-key reply and still releases its CDP owner", async () => {
  const cdp = new FakeCdp();
  const { page, contextApi } = fixture(cdp);
  const input = scenario();
  const controller = new AbortController();
  const owner = await createInitializedStorage(contextApi, page, input, {
    signal: controller.signal,
  });
  cdp.holdMethod = "Storage.getStorageKey";
  emitSeedPause(cdp);
  const settling = owner?.settle();
  await waitForCall(cdp, "Storage.getStorageKey");
  controller.abort();
  await expect(settling).rejects.toMatchObject({
    _tag: "AnalysisCancelledError",
  });

  cdp.releaseHeldReply();
  await owner?.close();
  expect(cdp.detachCalls).toBe(1);
});

it.each(["command", "cleanup"] as const)(
  "bounds a stalled child reply by the %s deadline",
  async (phase) => {
    const cdp = new FakeCdp();
    const { page, contextApi } = fixture(cdp);
    const input = browserScenarioSchema.parse({
      ...scenario(),
      ...(phase === "command" ? { command_timeout_ms: 40 } : {}),
    });
    const owner = await createInitializedStorage(contextApi, page, input);
    if (owner === undefined) throw new Error("Expected storage owner");
    useStorageClock();
    cdp.emit("Target.attachedToTarget", {
      sessionId: "iframe-session",
      targetInfo: { type: "iframe", targetId: "iframe-target" },
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(cdp.pendingNested).toHaveLength(1);
    if (phase === "command") {
      const settling = owner.settle().catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(40);
      const resume = cdp.pendingNested[1];
      if (resume === undefined)
        throw new Error("Expected debugger resume after command timeout");
      cdp.replyNested(resume.sessionId, resume.id);
      expect(await settling).toMatchObject({
        _tag: "BrowserObservationError",
        operation: "capture_browser_scenario",
        reason: "timeout",
        userMessage: expect.stringContaining(
          "CDP command Page.enable exceeded its 40 ms command_timeout_ms",
        ),
        remediationAction: expect.stringContaining(
          "Set command_timeout_ms in the capture-browser-scenario JSON above 40",
        ),
      });
      await owner.close();
      return;
    }
    const closing = owner.close();
    await vi.advanceTimersByTimeAsync(storageCleanupDeadlineMs - 1);
    expect(cdp.detachCalls).toBe(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(cdp.detachCalls).toBe(1);
    await closing;
  },
);

it("retains the exact in-flight detach after the bounded wait expires", async () => {
  const cdp = new FakeCdp();
  const { page, contextApi } = fixture(cdp);
  const owner = await createInitializedStorage(contextApi, page);
  cdp.holdDetach = true;

  useStorageClock();
  const first = owner?.close().catch((error: unknown) => error);
  await vi.advanceTimersByTimeAsync(0);
  expect(cdp.detachCalls).toBe(1);
  await vi.advanceTimersByTimeAsync(storageCleanupDeadlineMs);
  expect(
    await Promise.race([first, Promise.resolve("still pending")]),
  ).toMatchObject({
    _tag: "BrowserObservationError",
    reason: "cleanup_failed",
  });
  const retry = owner?.close();
  await vi.advanceTimersByTimeAsync(0);
  expect(cdp.detachCalls).toBe(1);
  cdp.releaseDetach();
  await retry;
  expect(cdp.detachCalls).toBe(1);
});

it.each([
  [
    "Runtime.executionContextCreated",
    { context: { id: 4, origin: "https://storage.example.test", name: 7 } },
  ],
  [
    "Runtime.executionContextCreated",
    {
      context: {
        id: 4,
        origin: "https://storage.example.test",
        name: "seed",
        auxData: { frameId: 3 },
      },
    },
  ],
  ["Runtime.executionContextDestroyed", { executionContextId: "4" }],
  ["Debugger.scriptParsed", { scriptId: "seed-script", url: "seed" }],
  ["Debugger.paused", { callFrames: [{ callFrameId: "frame" }] }],
  ["Target.detachedFromTarget", {}],
] as const)(
  "records a malformed %s payload as a protocol failure",
  async (method, params) => {
    const cdp = new FakeCdp();
    const { page, contextApi } = fixture(cdp);
    const owner = await createInitializedStorage(contextApi, page);
    cdp.emit(method, params);
    await expect(owner?.settle()).rejects.toMatchObject({
      reason: "protocol_error",
    });
    await owner?.close();
  },
);

class FakeBrowserCdp implements StorageBrowserConnection {
  readonly calls: {
    readonly method: string;
    readonly params?: unknown;
    readonly sessionId?: string | undefined;
  }[] = [];
  readonly #eventListeners = new Set<(event: CdpReceivedEvent) => void>();
  readonly #disconnectListeners = new Set<
    (error: BrowserObservationError) => void
  >();
  readonly #protocolFailureListeners = new Set<
    (error: BrowserObservationError) => void
  >();
  storageKey = "https://storage.example.test";
  frameTree: unknown = {
    frame: { id: "root-frame", securityOrigin: "https://storage.example.test" },
  };
  evaluateException: unknown;
  skipInitialAttach = false;
  readonly initialContextSessions = new Set<string>();
  failCloseCount = 0;
  holdClose = false;
  resolveClose: (() => void) | undefined;
  holdMethod: string | undefined;
  heldReplies: (() => void)[] = [];
  rejectOnce:
    | {
        readonly sessionId: string;
        readonly method: string;
        readonly error: Error;
      }
    | undefined;
  cleanupGraceCalls: number[] = [];
  closeCalls = 0;

  async send<M extends CdpCommand>(
    method: M,
    params?: CdpCommandParams<M>,
    sessionId?: string,
  ): Promise<CdpCommandResult<M>> {
    this.calls.push({ method, params, sessionId });
    if (
      this.rejectOnce !== undefined &&
      this.rejectOnce.sessionId === sessionId &&
      this.rejectOnce.method === method
    ) {
      const error = this.rejectOnce.error;
      this.rejectOnce = undefined;
      throw error;
    }
    if (
      method === "Target.setAutoAttach" &&
      sessionId === undefined &&
      !this.skipInitialAttach
    ) {
      this.emitEvent("Target.attachedToTarget", {
        sessionId: "root-session",
        waitingForDebugger: false,
        targetInfo: {
          targetId: "root-target",
          type: "page",
          browserContextId: "ctx-1",
        },
      });
    }
    if (
      method === "Runtime.enable" &&
      sessionId !== undefined &&
      this.initialContextSessions.has(sessionId)
    ) {
      this.emitEvent(
        "Runtime.executionContextCreated",
        {
          context: {
            id: 2,
            origin: "",
            name: "",
            auxData: { frameId: `${sessionId}-frame` },
          },
        },
        sessionId,
      );
    }
    const result = admitCdpReply(
      method,
      this.resultFor(method, params),
      "capture_browser_scenario",
    );
    if (method === this.holdMethod) {
      return await new Promise<CdpCommandResult<M>>((resolve) => {
        this.heldReplies.push(() => resolve(result));
      });
    }
    return result;
  }

  private resultFor(method: CdpCommand, params?: unknown): unknown {
    if (method === "Page.addScriptToEvaluateOnNewDocument")
      return { identifier: "script" };
    if (method === "Page.createIsolatedWorld") return { executionContextId: 9 };
    if (method === "Storage.getStorageKey")
      return { storageKey: this.storageKey };
    if (method === "Page.getFrameTree") return { frameTree: this.frameTree };
    if (
      method === "Debugger.evaluateOnCallFrame" ||
      method === "Runtime.evaluate"
    ) {
      const expression =
        params !== undefined &&
        params !== null &&
        typeof params === "object" &&
        "expression" in params
          ? String((params as { readonly expression: unknown }).expression)
          : "";
      const isStorageWrite =
        method === "Debugger.evaluateOnCallFrame" ||
        expression.includes("localStorage.setItem") ||
        expression.includes("sessionStorage.setItem");
      return {
        result: { type: "undefined" },
        ...(isStorageWrite && this.evaluateException !== undefined
          ? { exceptionDetails: this.evaluateException }
          : {}),
      };
    }
    return {};
  }

  onEvent(listener: (event: CdpReceivedEvent) => void): () => void {
    this.#eventListeners.add(listener);
    return () => this.#eventListeners.delete(listener);
  }

  onDisconnect(listener: (error: BrowserObservationError) => void): () => void {
    this.#disconnectListeners.add(listener);
    return () => this.#disconnectListeners.delete(listener);
  }

  onProtocolFailure(
    listener: (error: BrowserObservationError) => void,
  ): () => void {
    this.#protocolFailureListeners.add(listener);
    return () => this.#protocolFailureListeners.delete(listener);
  }

  beginCleanupGrace(timeoutMs: number): void {
    this.cleanupGraceCalls.push(timeoutMs);
  }

  async close(): Promise<void> {
    this.closeCalls += 1;
    if (this.failCloseCount > 0) {
      this.failCloseCount -= 1;
      throw new Error("one-shot browser CDP close failure");
    }
    if (this.holdClose)
      await new Promise<void>((resolve) => {
        this.resolveClose = resolve;
      });
  }

  releaseHeldReplies(): void {
    const callbacks = this.heldReplies.splice(0);
    this.holdMethod = undefined;
    for (const cb of callbacks) cb();
  }

  releaseClose(): void {
    this.holdClose = false;
    this.resolveClose?.();
    this.resolveClose = undefined;
  }

  emitEvent(method: string, params: unknown, sessionId?: string): void {
    const received = receiveCdpEvent({ method, params, sessionId });
    for (const listener of this.#eventListeners) listener(received);
  }

  emitDisconnect(
    error = new BrowserObservationError(
      "capture_browser_scenario",
      "disconnected",
    ),
  ): void {
    for (const listener of this.#disconnectListeners) listener(error);
  }

  emitProtocolFailure(
    error = new BrowserObservationError(
      "capture_browser_scenario",
      "protocol_error",
    ),
  ): void {
    for (const listener of this.#protocolFailureListeners) listener(error);
  }
}

const createLaunchedStorage = async (
  browserCdp: FakeBrowserCdp,
  input = launchScenario(),
  options: {
    readonly signal?: AbortSignal;
    readonly retainCleanup?: (lease: never) => void;
    readonly endpoint?: string | undefined;
    readonly coordinator?: BrowserStartupCoordinator | undefined;
    readonly resolveCdp?: (page: EventEmitter) => Promise<FakeCdp>;
  } = {},
) => {
  const { page, contextApi } = fixture(new FakeCdp(), options.resolveCdp);
  const endpoint =
    "endpoint" in options
      ? options.endpoint
      : "ws://127.0.0.1:42424/devtools/browser/test";
  const owner = await PlaywrightScenarioStorage.create(
    {
      context: contextApi as never,
      page: page as never,
      storageCdpEndpoint: endpoint,
      ...(options.coordinator === undefined
        ? {}
        : { storageStartupCoordinator: options.coordinator }),
    },
    input,
    resolveScenarioSecrets(input, {}),
    {
      ...(options.signal === undefined ? {} : { signal: options.signal }),
      ...(options.retainCleanup === undefined
        ? {}
        : { retainCleanup: options.retainCleanup as never }),
      connectBrowserCdp: async () => browserCdp,
    },
  );
  await owner?.initialize(page as never, contextApi as never);
  return { owner, page, contextApi };
};

const emitFlatSeedPause = (
  browserCdp: FakeBrowserCdp,
  sessionId: string,
  origin: string,
  frameId = `${sessionId}-frame`,
): void => {
  const addScript = browserCdp.calls.find(
    (call) =>
      call.method === "Page.addScriptToEvaluateOnNewDocument" &&
      call.sessionId === sessionId,
  );
  if (addScript === undefined)
    throw new Error(`Missing seed script for session ${sessionId}`);
  const sourceUrl = (addScript.params as { readonly worldName: string })
    .worldName;
  browserCdp.emitEvent(
    "Runtime.executionContextCreated",
    {
      context: {
        id: 7,
        origin,
        name: sourceUrl,
        auxData: { frameId },
      },
    },
    sessionId,
  );
  browserCdp.emitEvent(
    "Debugger.scriptParsed",
    { scriptId: "seed-script", executionContextId: 7, url: sourceUrl },
    sessionId,
  );
  browserCdp.emitEvent(
    "Debugger.paused",
    {
      callFrames: [
        { callFrameId: "seed-frame", location: { scriptId: "seed-script" } },
      ],
    },
    sessionId,
  );
};

it("seeds launch-mode popups and their OOPIFs before their first script with pipelined resume", async () => {
  const browserCdp = new FakeBrowserCdp();
  const rootOrigin = "https://storage.example.test";
  const crossOrigin = "https://popup.example.test";
  const input = browserScenarioSchema.parse({
    ...launchScenario(),
    storage: {
      local_storage: [
        {
          origin: rootOrigin,
          entries: [
            {
              name: "probe",
              value: { source: "literal", value: "root-local" },
            },
          ],
        },
        {
          origin: crossOrigin,
          entries: [
            {
              name: "probe",
              value: { source: "literal", value: "cross-local" },
            },
          ],
        },
      ],
      session_storage: [
        {
          origin: rootOrigin,
          entries: [
            {
              name: "probe",
              value: { source: "literal", value: "root-session" },
            },
          ],
        },
        {
          origin: crossOrigin,
          entries: [
            {
              name: "probe",
              value: { source: "literal", value: "cross-session" },
            },
          ],
        },
      ],
    },
  });
  const { owner, contextApi } = await createLaunchedStorage(browserCdp, input);
  if (owner === undefined) throw new Error("Expected storage owner");

  expect(
    browserCdp.calls.some((c) => c.method === "Debugger.setBreakpointByUrl"),
  ).toBe(false);

  // Root page seeds both local and session.
  browserCdp.storageKey = rootOrigin;
  emitFlatSeedPause(browserCdp, "root-session", rootOrigin);
  await owner.settle();

  // Cross-origin popup must pipeline Page.enable..Target.setAutoAttach AND Runtime.runIfWaitingForDebugger together.
  browserCdp.holdMethod = "Page.enable";
  browserCdp.emitEvent("Target.attachedToTarget", {
    sessionId: "cross-popup-session",
    waitingForDebugger: true,
    targetInfo: {
      targetId: "cross-popup-target",
      type: "page",
      browserContextId: "ctx-1",
    },
  });
  contextApi.emit("page", new FakePage("cross-popup-target"));
  expect(
    browserCdp.calls.some(
      (c) =>
        c.sessionId === "cross-popup-session" &&
        c.method === "Runtime.runIfWaitingForDebugger",
    ),
  ).toBe(true);
  browserCdp.releaseHeldReplies();
  await owner.settle();

  browserCdp.storageKey = crossOrigin;
  emitFlatSeedPause(browserCdp, "cross-popup-session", crossOrigin);
  await owner.settle();

  // Reloading cross-origin popup (same targetId/storageKey) does NOT re-seed even after clear().
  emitFlatSeedPause(browserCdp, "cross-popup-session", crossOrigin);
  await owner.settle();

  // Same-origin popup gets NO local overwrite, but DOES get its own fresh sessionStorage seed.
  browserCdp.emitEvent("Target.attachedToTarget", {
    sessionId: "same-popup-session",
    waitingForDebugger: true,
    targetInfo: {
      targetId: "same-popup-target",
      type: "page",
      browserContextId: "ctx-1",
    },
  });
  contextApi.emit("page", new FakePage("same-popup-target"));
  await owner.settle();
  browserCdp.storageKey = rootOrigin;
  emitFlatSeedPause(browserCdp, "same-popup-session", rootOrigin);
  await owner.settle();

  // OOPIF inside same-origin popup with partitioned storageKey gets its own local + session seed.
  browserCdp.emitEvent(
    "Target.attachedToTarget",
    {
      sessionId: "popup-oopif-session",
      waitingForDebugger: true,
      targetInfo: {
        targetId: "popup-oopif-target",
        type: "iframe",
        browserContextId: "ctx-1",
      },
    },
    "same-popup-session",
  );
  await owner.settle();
  browserCdp.storageKey = `${crossOrigin}/^0${rootOrigin}`;
  emitFlatSeedPause(browserCdp, "popup-oopif-session", crossOrigin);
  await owner.settle();

  const evals = browserCdp.calls.filter(
    (c) => c.method === "Debugger.evaluateOnCallFrame",
  );
  expect(
    evals.map((c) => ({
      sessionId: c.sessionId,
      expression: (c.params as { expression: string }).expression,
    })),
  ).toEqual([
    {
      sessionId: "root-session",
      expression: expect.stringContaining(
        '"local":[["probe","root-local"]],"session":[["probe","root-session"]]',
      ),
    },
    {
      sessionId: "cross-popup-session",
      expression: expect.stringContaining(
        '"local":[["probe","cross-local"]],"session":[["probe","cross-session"]]',
      ),
    },
    {
      sessionId: "same-popup-session",
      expression: expect.stringContaining(
        '"local":[],"session":[["probe","root-session"]]',
      ),
    },
    {
      sessionId: "popup-oopif-session",
      expression: expect.stringContaining(
        '"local":[["probe","cross-local"]],"session":[["probe","cross-session"]]',
      ),
    },
  ]);
  expect(owner.limitations()).toEqual([]);

  await owner.close();
  expect(browserCdp.cleanupGraceCalls).toEqual([1_000]);
  expect(browserCdp.closeCalls).toBe(1);
});

it("reports unknown popup coverage in launch mode when a popup is unintercepted and ignores foreign contexts", async () => {
  const browserCdp = new FakeBrowserCdp();
  const { owner, contextApi } = await createLaunchedStorage(browserCdp);
  if (owner === undefined) throw new Error("Expected storage owner");

  // Foreign browserContextId target is resumed without instrumenting and does not affect scenario coverage.
  browserCdp.emitEvent("Target.attachedToTarget", {
    sessionId: "foreign-session",
    waitingForDebugger: true,
    targetInfo: {
      targetId: "foreign-target",
      type: "page",
      browserContextId: "other-ctx",
    },
  });
  await owner.settle();
  expect(
    browserCdp.calls.filter((c) => c.sessionId === "foreign-session"),
  ).toEqual([
    {
      method: "Runtime.runIfWaitingForDebugger",
      params: undefined,
      sessionId: "foreign-session",
    },
  ]);
  expect(owner.limitations()).toEqual([]);

  // Popup attached with waitingForDebugger: false marks coverage unknown immediately.
  browserCdp.emitEvent("Target.attachedToTarget", {
    sessionId: "late-popup-session",
    waitingForDebugger: false,
    targetInfo: {
      targetId: "late-popup-target",
      type: "page",
      browserContextId: "ctx-1",
    },
  });
  contextApi.emit("page", new EventEmitter());
  await owner.settle();
  expect(owner.limitations()).toEqual([
    expect.stringContaining("unknown for at least one discovered popup"),
  ]);
  await owner.close();
});

it("marks launch storage coverage unknown when context.page fires without an intercepted browser target", async () => {
  const browserCdp = new FakeBrowserCdp();
  const { owner, contextApi } = await createLaunchedStorage(browserCdp);
  contextApi.emit("page", new EventEmitter());
  expect(owner?.limitations()).toEqual([
    expect.stringContaining("unknown for at least one discovered popup"),
  ]);
  await owner?.close();
});

it.each([false, true])(
  "matches popup target identities instead of counts (covered %s)",
  async (covered) => {
    const browserCdp = new FakeBrowserCdp();
    const { owner, contextApi } = await createLaunchedStorage(browserCdp);
    if (owner === undefined) throw new Error("Expected storage owner");
    browserCdp.emitEvent("Target.attachedToTarget", {
      sessionId: "unseen-session",
      waitingForDebugger: true,
      targetInfo: {
        targetId: "unseen-target",
        type: "page",
        browserContextId: "ctx-1",
      },
    });
    await owner.settle();
    browserCdp.emitEvent("Target.detachedFromTarget", {
      sessionId: "unseen-session",
    });
    const popup = new FakePage("discovered-target");
    contextApi.emit("page", popup);
    if (covered)
      browserCdp.emitEvent("Target.attachedToTarget", {
        sessionId: "discovered-session",
        waitingForDebugger: true,
        targetInfo: {
          targetId: "discovered-target",
          type: "page",
          browserContextId: "ctx-1",
        },
      });
    await owner.settle();
    expect(owner.limitations()).toHaveLength(covered ? 0 : 1);
    expect(popup.cdp.detachCalls).toBe(1);
    await owner.close();
  },
);

it("retains a failed popup identity detach and retries the same session", async () => {
  const browserCdp = new FakeBrowserCdp();
  const popup = new FakePage("cleanup-target");
  popup.cdp.failDetachCount = 2;
  let acquisitions = 0;
  const { owner, contextApi } = await createLaunchedStorage(
    browserCdp,
    launchScenario(),
    {
      resolveCdp: async () => {
        acquisitions += 1;
        return popup.cdp;
      },
    },
  );
  if (owner === undefined) throw new Error("Expected storage owner");
  contextApi.emit("page", popup);
  await owner.settle();
  await expect(owner.close()).rejects.toMatchObject({
    reason: "cleanup_failed",
  });
  expect(browserCdp.closeCalls).toBe(1);
  await expect(owner.close()).resolves.toEqual({ loadingStopped: false });
  expect(popup.cdp.detachCalls).toBe(3);
  expect(acquisitions).toBe(1);
});

it("owns popup identity acquisition that arrives after cancellation and close", async () => {
  useStorageClock();
  const browserCdp = new FakeBrowserCdp();
  const popup = new FakePage("late-identity-target");
  const controller = new AbortController();
  let resolveAcquisition!: (session: FakeCdp) => void;
  let acquisitions = 0;
  const { owner, contextApi } = await createLaunchedStorage(
    browserCdp,
    launchScenario(),
    {
      signal: controller.signal,
      resolveCdp: () => {
        acquisitions += 1;
        return new Promise((resolve) => {
          resolveAcquisition = resolve;
        });
      },
    },
  );
  if (owner === undefined) throw new Error("Expected storage owner");
  contextApi.emit("page", popup);
  await vi.advanceTimersByTimeAsync(0);
  expect(acquisitions).toBe(1);
  controller.abort(new Error("cancelled"));
  const firstClose = expect(owner.close()).rejects.toMatchObject({
    reason: "cleanup_failed",
  });
  await vi.advanceTimersByTimeAsync(storageCleanupDeadlineMs);
  await firstClose;
  resolveAcquisition(popup.cdp);
  await vi.advanceTimersByTimeAsync(0);
  await expect(owner.close()).resolves.toEqual({ loadingStopped: false });
  expect(popup.cdp.detachCalls).toBe(1);
  expect(acquisitions).toBe(1);
});

it("fails launch storage explicitly when storage access is denied or transport fails", async () => {
  const browserCdp = new FakeBrowserCdp();
  browserCdp.evaluateException = { text: "SecurityError: storage denied" };
  const { owner } = await createLaunchedStorage(browserCdp);
  emitFlatSeedPause(browserCdp, "root-session", "https://storage.example.test");
  await expect(owner?.settle()).rejects.toMatchObject({
    _tag: "BrowserObservationError",
    reason: "protocol_error",
  });
  await owner?.close();

  const failingTransport = new FakeBrowserCdp();
  const { owner: disconnectedOwner } =
    await createLaunchedStorage(failingTransport);
  failingTransport.emitDisconnect();
  await expect(disconnectedOwner?.settle()).rejects.toMatchObject({
    _tag: "BrowserObservationError",
    reason: "disconnected",
  });
  await disconnectedOwner?.close();
});

it("ignores gone-session errors on short-lived popups and retries launch close/stopLoading cleanly", async () => {
  const browserCdp = new FakeBrowserCdp();
  const { owner } = await createLaunchedStorage(browserCdp);
  browserCdp.rejectOnce = {
    sessionId: "ephemeral-popup",
    method: "Page.enable",
    error: new CdpCommandRejection(
      "capture_browser_scenario",
      "Page.enable",
      -32_001,
      "Session with given id not found.",
    ),
  };
  browserCdp.emitEvent("Target.attachedToTarget", {
    sessionId: "ephemeral-popup",
    waitingForDebugger: true,
    targetInfo: {
      targetId: "ephemeral-target",
      type: "page",
      browserContextId: "ctx-1",
    },
  });
  await expect(owner?.settle()).resolves.toBeUndefined();

  browserCdp.failCloseCount = 1;
  await expect(owner?.close(true)).rejects.toMatchObject({
    _tag: "BrowserObservationError",
    reason: "cleanup_failed",
  });
  await expect(owner?.close(true)).resolves.toEqual({ loadingStopped: true });
  expect(
    browserCdp.calls.filter(
      (c) => c.method === "Page.stopLoading" && c.sessionId === "root-session",
    ),
  ).toHaveLength(1);
  expect(browserCdp.closeCalls).toBe(2);
});

it("retains a late launch browser CDP cleanup lease when connection handshake aborts", async () => {
  const browserCdp = new FakeBrowserCdp();
  const retained: { release(): Promise<void> }[] = [];
  const { page, contextApi } = fixture(new FakeCdp());
  const controller = new AbortController();
  let resolveConnect!: (value: FakeBrowserCdp) => void;
  const creating = PlaywrightScenarioStorage.create(
    {
      context: contextApi as never,
      page: page as never,
      storageCdpEndpoint: "ws://127.0.0.1:42424/devtools/browser/test",
    },
    launchScenario(),
    resolveScenarioSecrets(launchScenario(), {}),
    {
      signal: controller.signal,
      retainCleanup: (lease) => retained.push(lease),
      connectBrowserCdp: async (_ep, _t, _s, onConnected) => {
        onConnected(browserCdp);
        return await new Promise<FakeBrowserCdp>((resolve) => {
          resolveConnect = resolve;
        });
      },
    },
  );
  await waitFor(() => expect(resolveConnect).toBeTypeOf("function"), {
    interval: 1,
  });
  controller.abort();
  await expect(creating).rejects.toMatchObject({
    _tag: "AnalysisCancelledError",
  });
  expect(retained).toHaveLength(1);
  await retained[0]!.release();
  expect(browserCdp.closeCalls).toBe(1);
});

it("fails closed in launch mode if storageCdpEndpoint is missing", async () => {
  await expect(
    createLaunchedStorage(new FakeBrowserCdp(), launchScenario(), {
      endpoint: undefined,
    }),
  ).rejects.toMatchObject({
    _tag: "BrowserObservationError",
    reason: "protocol_error",
  });
});

it.each([false, true])(
  "seeds canAccessOpener initial about:blank via isolated world before coordinator release and supports later navigation pauses (early context: %s)",
  async (earlyContext) => {
    const origin = "https://storage.example.test";
    const browserCdp = new FakeBrowserCdp();
    if (earlyContext)
      browserCdp.initialContextSessions.add("wopen-popup-session");
    browserCdp.frameTree = {
      frame: { id: "wopen-popup-session-frame", securityOrigin: origin },
    };
    const eventsOrder: string[] = [];
    const coordinator: BrowserStartupCoordinator = {
      enable: vi.fn(() => eventsOrder.push("enable")),
      releaseTarget: vi.fn((targetId) => {
        eventsOrder.push(`releaseTarget:${targetId}`);
      }),
      releaseAll: vi.fn(() => eventsOrder.push("releaseAll")),
    };
    const { owner, contextApi } = await createLaunchedStorage(
      browserCdp,
      launchScenario(),
      { coordinator },
    );
    if (owner === undefined) throw new Error("Expected storage owner");
    expect(coordinator.enable).toHaveBeenCalledOnce();

    browserCdp.emitEvent("Target.attachedToTarget", {
      sessionId: "wopen-popup-session",
      waitingForDebugger: true,
      targetInfo: {
        targetId: "wopen-popup-target",
        type: "page",
        browserContextId: "ctx-1",
        canAccessOpener: true,
      },
    });
    contextApi.emit("page", new FakePage("wopen-popup-target"));
    await owner.settle();

    const popupMethods = browserCdp.calls
      .filter((c) => c.sessionId === "wopen-popup-session")
      .map((c) => c.method);
    expect(popupMethods).toContain("Page.createIsolatedWorld");
    expect(popupMethods).toContain("Runtime.evaluate");
    expect(popupMethods.indexOf("Page.createIsolatedWorld")).toBeLessThan(
      popupMethods.indexOf("Runtime.evaluate"),
    );
    expect(popupMethods.indexOf("Runtime.evaluate")).toBeLessThan(
      popupMethods.indexOf("Page.addScriptToEvaluateOnNewDocument"),
    );
    expect(
      popupMethods.indexOf("Page.addScriptToEvaluateOnNewDocument"),
    ).toBeLessThan(popupMethods.indexOf("Runtime.runIfWaitingForDebugger"));
    // The initial-document exemption names that document, so a reused window's
    // later document still pauses for its own seed.
    const popupParams = (method: string) =>
      browserCdp.calls.find(
        (c) => c.sessionId === "wopen-popup-session" && c.method === method,
      )?.params as Record<string, unknown> | undefined;
    const marker = popupParams("Runtime.evaluate")?.expression;
    expect(marker).toMatch(
      /^globalThis\["__reaStorageSeededDocument_\w+"\] = document;$/,
    );
    const guardedSource = popupParams(
      "Page.addScriptToEvaluateOnNewDocument",
    )?.source;
    expect(guardedSource).toContain(
      `${String(marker).slice(0, -" = document;".length)} === document) return;`,
    );
    expect(coordinator.releaseTarget).toHaveBeenCalledWith(
      "wopen-popup-target",
    );
    expect(owner.limitations()).toEqual([]);

    // Reusing the same named window across origins triggers the installed new-document script.
    const secondOrigin = "https://reused-opener.example.test";
    const reusedInput = browserScenarioSchema.parse({
      browser: { mode: "launch", executable_path: process.execPath },
      start_url: { url: `${secondOrigin}/` },
      actions: [
        { step_id: "wait", action: "wait_for_timeout", duration_ms: 1 },
      ],
      storage: {
        session_storage: [
          {
            origin: secondOrigin,
            entries: [
              { name: "probe", value: { source: "literal", value: "reused" } },
            ],
          },
        ],
      },
    });
    const reusedCdp = new FakeBrowserCdp();
    reusedCdp.initialContextSessions.add("reused-popup");
    reusedCdp.frameTree = {
      frame: { id: "reused-popup-frame", securityOrigin: origin },
    };
    const { owner: reusedOwner } = await createLaunchedStorage(
      reusedCdp,
      reusedInput,
    );
    reusedCdp.emitEvent("Target.attachedToTarget", {
      sessionId: "reused-popup",
      waitingForDebugger: true,
      targetInfo: {
        targetId: "reused-popup-target",
        type: "page",
        browserContextId: "ctx-1",
        canAccessOpener: true,
      },
    });
    await reusedOwner?.settle();
    reusedCdp.storageKey = secondOrigin;
    emitFlatSeedPause(reusedCdp, "reused-popup", secondOrigin);
    await reusedOwner?.settle();
    expect(
      reusedCdp.calls.some(
        (c) =>
          c.sessionId === "reused-popup" &&
          c.method === "Debugger.evaluateOnCallFrame",
      ),
    ).toBe(true);
    await reusedOwner?.close();
    await owner.close();

    const deniedCdp = new FakeBrowserCdp();
    if (earlyContext)
      deniedCdp.initialContextSessions.add("denied-wopen-session");
    deniedCdp.frameTree = {
      frame: { id: "denied-wopen-session-frame", securityOrigin: origin },
    };
    deniedCdp.evaluateException = { text: "SecurityError: storage denied" };
    const deniedCoordinator: BrowserStartupCoordinator = {
      enable: vi.fn(),
      releaseTarget: vi.fn(),
      releaseAll: vi.fn(),
    };
    const { owner: deniedOwner } = await createLaunchedStorage(
      deniedCdp,
      launchScenario(),
      { coordinator: deniedCoordinator },
    );
    deniedCdp.emitEvent("Target.attachedToTarget", {
      sessionId: "denied-wopen-session",
      waitingForDebugger: true,
      targetInfo: {
        targetId: "denied-wopen-target",
        type: "page",
        browserContextId: "ctx-1",
        canAccessOpener: true,
      },
    });
    const denied = await deniedOwner?.settle().catch((cause: unknown) => cause);
    expect(denied).toMatchObject({
      _tag: "BrowserObservationError",
      reason: "protocol_error",
      diagnostics: {
        browser_storage: {
          stage: "initial_opener_seed",
          session_id: "denied-wopen-session",
          execution_context_id: 9,
          frame_id: "denied-wopen-session-frame",
        },
      },
    });
    if (!(denied instanceof BrowserObservationError)) throw denied;
    expect(projectAnalysisError(denied).details?.diagnostics).toEqual(
      denied.diagnostics,
    );
    expect(deniedCoordinator.releaseTarget).toHaveBeenCalledWith(
      "denied-wopen-target",
    );
    expect(
      deniedCdp.calls.some(
        (c) =>
          c.sessionId === "denied-wopen-session" &&
          c.method === "Runtime.runIfWaitingForDebugger",
      ),
    ).toBe(true);
    await deniedOwner?.close();
    expect(deniedCoordinator.releaseAll).toHaveBeenCalled();
  },
);

it("keeps popup coverage marked unknown when a popup is discovered after close begins", async () => {
  const browserCdp = new FakeBrowserCdp();
  browserCdp.holdClose = true;
  const { owner } = await createLaunchedStorage(browserCdp);
  if (owner === undefined) throw new Error("Expected storage owner");
  const closing = owner.close();
  owner.recordDiscoveredPopup(new FakePage("late-drain-popup") as never);
  browserCdp.releaseClose();
  await closing;
  expect(owner.limitations()).toEqual([
    expect.stringContaining("unknown for at least one discovered popup"),
  ]);
});

it("does not count an intercepted popup as covered when close begins before it is instrumented", async () => {
  const browserCdp = new FakeBrowserCdp();
  const { owner, contextApi } = await createLaunchedStorage(browserCdp);
  if (owner === undefined) throw new Error("Expected storage owner");
  browserCdp.holdMethod = "Page.enable";
  browserCdp.emitEvent("Target.attachedToTarget", {
    sessionId: "held-popup-session",
    waitingForDebugger: true,
    targetInfo: {
      targetId: "held-popup-target",
      type: "page",
      browserContextId: "ctx-1",
      canAccessOpener: false,
    },
  });
  const popup = new FakePage("held-popup-target");
  contextApi.emit("page", popup);
  await waitFor(() => expect(popup.cdp.detachCalls).toBe(1));
  const closing = owner.close();
  for (const release of browserCdp.heldReplies.splice(0)) release();
  await closing;
  expect(owner.limitations()).toEqual([
    expect.stringContaining("unknown for at least one discovered popup"),
  ]);
});

it("keeps a popup identity resolved after close begins as uncovered evidence", async () => {
  const browserCdp = new FakeBrowserCdp();
  browserCdp.holdClose = true;
  const popup = new FakePage("late-identity-popup");
  let resolveAcquisition!: (session: FakeCdp) => void;
  const { owner, contextApi } = await createLaunchedStorage(
    browserCdp,
    launchScenario(),
    {
      resolveCdp: () =>
        new Promise((resolve) => {
          resolveAcquisition = resolve;
        }),
    },
  );
  if (owner === undefined) throw new Error("Expected storage owner");
  contextApi.emit("page", popup);
  await waitFor(() => expect(resolveAcquisition).toBeDefined());
  const closing = owner.close();
  resolveAcquisition(popup.cdp);
  await waitFor(() => expect(popup.cdp.detachCalls).toBe(1));
  browserCdp.releaseClose();
  await closing;
  expect(owner.limitations()).toEqual([
    expect.stringContaining("unknown for at least one discovered popup"),
  ]);
});

it("releases a popup identity session that closes itself during lookup", async () => {
  const browserCdp = new FakeBrowserCdp();
  const popup = new FakePage("closed-popup-target");
  vi.spyOn(popup.cdp, "send").mockImplementationOnce(async () => {
    popup.cdp.emit("close");
    throw new Error("identity lookup ended with target closure");
  });
  const { owner, contextApi } = await createLaunchedStorage(browserCdp);
  if (owner === undefined) throw new Error("Expected storage owner");
  contextApi.emit("page", popup);
  await owner.settle();
  expect(owner.limitations()).toHaveLength(1);
  await expect(owner.close()).resolves.toEqual({ loadingStopped: false });
  expect(popup.cdp.detachCalls).toBe(0);
});

it("retains safe command identity without replacing a typed CDP rejection", async () => {
  const browserCdp = new FakeBrowserCdp();
  const { owner } = await createLaunchedStorage(browserCdp);
  const rejection = new CdpCommandRejection(
    "capture_browser_scenario",
    "Page.enable",
    -32602,
    "fixture rejection",
  );
  browserCdp.rejectOnce = {
    sessionId: "rejected-popup-session",
    method: "Page.enable",
    error: rejection,
  };
  browserCdp.emitEvent("Target.attachedToTarget", {
    sessionId: "rejected-popup-session",
    waitingForDebugger: true,
    targetInfo: {
      targetId: "rejected-popup-target",
      type: "page",
      browserContextId: "ctx-1",
      canAccessOpener: false,
    },
  });
  try {
    const failure = await owner?.settle().catch((cause: unknown) => cause);
    expect(failure).toBe(rejection);
    expect(projectAnalysisError(rejection).details?.diagnostics).toEqual({
      browser_storage: {
        stage: "target_command",
        method: "Page.enable",
        session_id: "rejected-popup-session",
        target_id: "rejected-popup-target",
      },
    });
  } finally {
    await owner?.close();
  }
});
