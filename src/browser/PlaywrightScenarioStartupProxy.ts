import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { readFile } from "node:fs/promises";
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

import WebSocket, { WebSocketServer } from "ws";

import { OwnerCancellation } from "../domain/analysisErrorCore.js";
import { BrowserObservationError } from "../domain/browserObservationError.js";
import { Deadline } from "../domain/deadline.js";
import { ellipsisExcerpt } from "../domain/excerpt.js";
import { safeParseJson } from "../domain/safeJson.js";
import { errorMessage } from "../kernel/errorMessage.js";
import { isRecord } from "../kernel/isRecord.js";
import { RetryableClose } from "../kernel/RetryableClose.js";
import {
  cleanupOwnedProcessGroup,
  cleanupWindowsProcessTree,
  type OwnedProcessGroup,
  type ProcessOwnershipBaseline,
} from "../process/ProcessOwnership.js";
import { ProcessOwnershipEvidenceOwner } from "../process/ProcessOwnershipEvidence.js";
import { waitForAbortableDelay } from "../process/ProviderDeadline.js";
import { systemProcessOwnershipHost } from "../process/ProcessOwnershipObservation.js";
import { CdpConnection } from "./CdpConnection.js";
import { PLAYWRIGHT_CLEANUP_CONFIRMATION_TIMEOUT_MS } from "./PlaywrightExecutionBoundary.js";
import { registeredCdpEvent } from "./protocol/CdpEvents.js";

const OPERATION = "capture_browser_scenario" as const;
const MAX_WEBSOCKET_PAYLOAD_BYTES = 0x7fff_ffff;
const DEVTOOLS_POLL_INTERVAL_MS = 25;
const GRACEFUL_BROWSER_CLOSE_WAIT_MS = 300;
const STDERR_DIAGNOSTIC_LINE_LIMIT = 16;
const STDERR_DIAGNOSTIC_LINE_CHARS = 2_048;

const CHROMIUM_DISABLED_FEATURES = [
  "AvoidUnnecessaryBeforeUnloadCheckSync",
  "DestroyProfileOnBrowserClose",
  "HttpsUpgrades",
  "HttpsFirstBalancedModeAutoEnable",
  "LensOverlay",
  "MediaRouter",
  "PaintHolding",
  "ThirdPartyStoragePartitioning",
  "OptimizationHints",
  "PreconnectToSearch",
] as const;

const CHROMIUM_BASE_ARGS = [
  "--disable-background-networking",
  "--disable-background-timer-throttling",
  "--disable-backgrounding-occluded-windows",
  "--disable-back-forward-cache",
  "--disable-breakpad",
  "--disable-component-extensions-with-background-pages",
  "--disable-component-update",
  "--no-default-browser-check",
  "--disable-default-apps",
  "--disable-dev-shm-usage",
  "--disable-extensions",
  `--disable-features=${CHROMIUM_DISABLED_FEATURES.join(",")}`,
  "--disable-hang-monitor",
  "--disable-ipc-flooding-protection",
  "--disable-popup-blocking",
  "--disable-prompt-on-repost",
  "--disable-renderer-backgrounding",
  "--force-color-profile=srgb",
  "--metrics-recording-only",
  "--no-first-run",
  "--password-store=basic",
  "--use-mock-keychain",
  "--no-service-autorun",
  "--disable-search-engine-choice-screen",
  "--unsafely-disable-devtools-self-xss-warnings",
  "--enable-unsafe-swiftshader",
] as const;

export interface BrowserStartupCoordinator {
  enable(): void;
  releaseTarget(targetId: string): void;
  releaseAll(): void;
}

export interface PlaywrightScenarioStartupProxy {
  readonly endpoint: string;
  readonly coordinator: BrowserStartupCoordinator;
  close(): Promise<void>;
}

type HeldSessionMessages = Map<string, [string, ...string[]]>;

interface StartupBridge {
  release(targetId?: string): void;
  terminate(): void;
}

export const parseDevToolsActivePort = (content: string): string => {
  const lines = content.replace(/(?:\r?\n)+$/u, "").split(/\r?\n/u);
  if (lines.length !== 2)
    throw new Error(
      "DevToolsActivePort must contain a port line and path line.",
    );
  const [portLine, pathLine] = lines as [string, string];
  if (!/^[1-9][0-9]*$/u.test(portLine))
    throw new Error("DevToolsActivePort port is invalid.");
  const port = Number(portLine);
  if (!Number.isSafeInteger(port) || port < 1 || port > 65535)
    throw new Error("DevToolsActivePort port is out of range.");
  if (
    !pathLine.startsWith("/devtools/browser/") ||
    pathLine.length <= "/devtools/browser/".length ||
    /\s/u.test(pathLine) ||
    [...pathLine].some((ch) => {
      const code = ch.charCodeAt(0);
      return code <= 0x1f || code === 0x7f;
    })
  )
    throw new Error("DevToolsActivePort browser path is invalid.");
  return new URL(`ws://127.0.0.1:${portLine}${pathLine}`).toString();
};

const rawDataText = (data: WebSocket.RawData): string => {
  if (typeof data === "string") return data;
  if (Array.isArray(data)) return Buffer.concat(data).toString("utf8");
  if (data instanceof ArrayBuffer) return Buffer.from(data).toString("utf8");
  return data.toString("utf8");
};

const addressPort = (
  address: ReturnType<ReturnType<typeof createServer>["address"]>,
): number => {
  if (address === null || typeof address === "string")
    throw new Error("Startup proxy did not bind a TCP loopback port.");
  return address.port;
};

const isAllowedLoopbackRequest = (
  request: IncomingMessage,
  expectedHost: string,
): boolean =>
  expectedHost.length > 0 &&
  request.headers.host === expectedHost &&
  request.headers.origin === undefined;

class StartupSessions {
  readonly #openerTargets = new Map<string, string>();
  readonly #heldByTarget = new Map<string, HeldSessionMessages>();

  #detach(sessionId: string): void {
    const targetId = this.#openerTargets.get(sessionId);
    if (targetId === undefined) return;
    this.#openerTargets.delete(sessionId);
    const held = this.#heldByTarget.get(targetId);
    held?.delete(sessionId);
    if (held?.size === 0) this.#heldByTarget.delete(targetId);
  }

  observe(text: string): void {
    const parsed = safeParseJson(text);
    if (
      !parsed.ok ||
      !isRecord(parsed.value) ||
      typeof parsed.value.method !== "string"
    )
      return;
    const event = registeredCdpEvent(parsed.value.method, parsed.value.params);
    if (event?.method === "Target.detachedFromTarget") {
      if (event.payload.sessionId !== undefined)
        this.#detach(event.payload.sessionId);
      return;
    }
    if (event?.method !== "Target.attachedToTarget") return;
    const {
      sessionId,
      targetId,
      targetType,
      waitingForDebugger,
      canAccessOpener,
    } = event.payload;
    if (sessionId === undefined || targetId === undefined) return;
    this.#detach(sessionId);
    if (
      targetType === "page" &&
      waitingForDebugger === true &&
      canAccessOpener === true
    )
      this.#openerTargets.set(sessionId, targetId);
  }

  hold(text: string, releasedTargets: ReadonlySet<string>): boolean {
    const parsed = safeParseJson(text);
    if (
      !parsed.ok ||
      !isRecord(parsed.value) ||
      typeof parsed.value.sessionId !== "string"
    )
      return false;
    const { sessionId, method } = parsed.value;
    const targetId = this.#openerTargets.get(sessionId);
    if (targetId === undefined || releasedTargets.has(targetId)) return false;
    let held = this.#heldByTarget.get(targetId);
    const messages = held?.get(sessionId);
    if (messages !== undefined) {
      messages.push(text);
      return true;
    }
    if (method !== "Runtime.runIfWaitingForDebugger") return false;
    if (held === undefined) {
      held = new Map();
      this.#heldByTarget.set(targetId, held);
    }
    held.set(sessionId, [text]);
    return true;
  }

  release(upstream: WebSocket, targetId?: string): void {
    const targets =
      targetId === undefined ? this.#heldByTarget.keys() : [targetId];
    for (const id of targets) {
      const held = this.#heldByTarget.get(id);
      if (held === undefined) continue;
      this.#heldByTarget.delete(id);
      for (const messages of held.values()) {
        for (const message of messages) upstream.send(message);
      }
    }
  }
}

export const createPlaywrightScenarioStartupProxy = async (
  upstreamWsUrl: string,
): Promise<PlaywrightScenarioStartupProxy> => {
  let mode: "forwarding" | "holding" | "closed" = "forwarding";
  const shutdown = new RetryableClose();
  const releasedTargets = new Set<string>();
  const bridges = new Set<StartupBridge>();
  const coordinator: BrowserStartupCoordinator = {
    enable: () => {
      if (mode !== "closed") mode = "holding";
    },
    releaseTarget: (targetId) => {
      if (mode === "closed") return;
      releasedTargets.add(targetId);
      for (const bridge of bridges) bridge.release(targetId);
    },
    releaseAll: () => {
      if (mode === "closed") return;
      mode = "forwarding";
      for (const bridge of bridges) bridge.release();
    },
  };

  const wsPath = `/devtools/browser/${randomUUID()}`;
  let expectedHost = "";
  let endpoint = "";
  const httpServer = createServer(
    (request: IncomingMessage, response: ServerResponse) => {
      if (!isAllowedLoopbackRequest(request, expectedHost)) {
        response.writeHead(403).end();
        return;
      }
      const requestPath = URL.parse(
        request.url ?? "/",
        "http://127.0.0.1",
      )?.pathname;
      if (request.method === "GET" && requestPath === "/json/version") {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ webSocketDebuggerUrl: endpoint }));
        return;
      }
      response.writeHead(404).end();
    },
  );
  const wss = new WebSocketServer({
    noServer: true,
    maxPayload: MAX_WEBSOCKET_PAYLOAD_BYTES,
  });

  httpServer.on("upgrade", (request, socket, head) => {
    socket.on("error", () => socket.destroy());
    if (!isAllowedLoopbackRequest(request, expectedHost)) {
      socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n", () =>
        socket.destroy(),
      );
      return;
    }
    const requestPath = URL.parse(
      request.url ?? "/",
      "http://127.0.0.1",
    )?.pathname;
    if (mode === "closed" || requestPath !== wsPath) {
      socket.destroy();
      return;
    }
    wss.handleUpgrade(request, socket, head, (client) => {
      wss.emit("connection", client, request);
    });
  });

  wss.on("connection", (client) => {
    if (mode === "closed") {
      client.terminate();
      return;
    }
    const upstream = new WebSocket(upstreamWsUrl, {
      maxPayload: MAX_WEBSOCKET_PAYLOAD_BYTES,
    });
    const sessions = new StartupSessions();
    const pendingClientMessages: string[] = [];
    const bridge: StartupBridge = {
      release(targetId) {
        if (
          client.readyState === WebSocket.OPEN &&
          upstream.readyState === WebSocket.OPEN
        )
          sessions.release(upstream, targetId);
      },
      terminate() {
        client.terminate();
        upstream.terminate();
      },
    };
    bridges.add(bridge);
    const forwardToUpstream = (text: string): void => {
      if (mode === "closed" || !bridges.has(bridge)) return;
      if (upstream.readyState === WebSocket.CONNECTING) {
        pendingClientMessages.push(text);
        return;
      }
      if (upstream.readyState !== WebSocket.OPEN) return;
      if (mode === "holding" && sessions.hold(text, releasedTargets)) return;
      upstream.send(text);
    };

    const closeBridge = (): void => {
      if (!bridges.delete(bridge)) return;
      pendingClientMessages.length = 0;
      if (
        client.readyState === WebSocket.OPEN ||
        client.readyState === WebSocket.CONNECTING
      )
        client.close();
      if (
        upstream.readyState === WebSocket.OPEN ||
        upstream.readyState === WebSocket.CONNECTING
      )
        upstream.close();
    };

    upstream.on("open", () => {
      for (const message of pendingClientMessages) forwardToUpstream(message);
      pendingClientMessages.length = 0;
    });
    client.on("message", (data) => forwardToUpstream(rawDataText(data)));
    upstream.on("message", (data) => {
      if (
        mode === "closed" ||
        !bridges.has(bridge) ||
        client.readyState !== WebSocket.OPEN
      )
        return;
      const text = rawDataText(data);
      sessions.observe(text);
      client.send(text);
    });
    client.on("close", closeBridge);
    upstream.on("close", closeBridge);
    client.on("error", closeBridge);
    upstream.on("error", closeBridge);
  });

  await new Promise<void>((resolve, reject) => {
    httpServer.once("error", reject);
    httpServer.listen(0, "127.0.0.1", () => {
      httpServer.off("error", reject);
      resolve();
    });
  });
  const port = addressPort(httpServer.address());
  expectedHost = `127.0.0.1:${String(port)}`;
  endpoint = `ws://${expectedHost}${wsPath}`;

  return {
    endpoint,
    coordinator,
    close: () =>
      shutdown.run(async () => {
        mode = "closed";
        for (const bridge of bridges) bridge.terminate();
        bridges.clear();
        await new Promise<void>((resolve) => wss.close(() => resolve()));
        await new Promise<void>((resolve) => httpServer.close(() => resolve()));
      }),
  };
};

export interface CoordinatedChromiumLaunchInput {
  readonly executablePath: string;
  readonly profilePath: string;
  readonly headless: boolean;
  readonly chromiumSandbox: boolean;
  readonly platform: NodeJS.Platform;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly commandTimeoutMs: number;
  readonly signal?: AbortSignal | undefined;
  readonly onStartupCleanup?:
    | ((cleanup: () => Promise<void>) => void)
    | undefined;
}

export interface CoordinatedChromiumInstance {
  readonly chromeWsEndpoint: string;
  readonly proxy: PlaywrightScenarioStartupProxy;
  close(): Promise<void>;
}

const sendGracefulBrowserClose = async (
  chromeWsEndpoint: string,
  timeoutMs: number,
): Promise<void> => {
  let connection: CdpConnection | undefined;
  try {
    connection = await CdpConnection.connect(
      chromeWsEndpoint,
      OPERATION,
      undefined,
      { commandTimeoutMs: timeoutMs, handshakeTimeoutMs: timeoutMs },
      (connected) => {
        connection = connected;
      },
    );
    await connection.send("Browser.close");
  } catch {
  } finally {
    await connection?.close().catch(() => undefined);
  }
};

export interface CoordinatedChromiumProcessCleanupInput {
  readonly pid: number | undefined;
  readonly runId: string;
  readonly platform: NodeJS.Platform;
  readonly evidenceOwner: ProcessOwnershipEvidenceOwner;
  readonly captureBaseline?: ProcessOwnershipBaseline | undefined;
  hasExited(): boolean;
  waitForExit(): Promise<void>;
  readonly cleanupWindowsTree?: typeof cleanupWindowsProcessTree;
  readonly cleanupPosixGroup?: typeof cleanupOwnedProcessGroup;
}

export const terminateCoordinatedChromiumProcess = async (
  input: CoordinatedChromiumProcessCleanupInput,
): Promise<void> => {
  const {
    pid,
    runId,
    platform,
    evidenceOwner,
    captureBaseline,
    hasExited,
    waitForExit,
    cleanupWindowsTree: terminateWindowsTree = cleanupWindowsProcessTree,
    cleanupPosixGroup: terminatePosixGroup = cleanupOwnedProcessGroup,
  } = input;
  if (pid === undefined) return;
  if (platform === "win32") {
    if (hasExited()) return;
    const result = await terminateWindowsTree(pid);
    if (!result.cleaned) throw new Error(result.reason);
    if (!hasExited()) await waitForExit();
    if (!hasExited())
      throw new Error(
        `Timed out waiting for launched Chromium PID ${String(pid)} to exit after termination.`,
      );
    return;
  }
  const ownership: OwnedProcessGroup = {
    runId,
    leaderPid: pid,
    processGroupId: pid,
    expectedParentPid: process.pid,
    sweepTokenOwnedProcesses: true,
    evidenceOwner,
    ...(captureBaseline === undefined ? {} : { captureBaseline }),
  };
  const result = await terminatePosixGroup(ownership);
  if (!result.cleaned) throw new Error(result.reason);
};

const throwIfCoordinatedLaunchCancelled = (
  signal: AbortSignal | undefined,
): void => {
  if (signal?.aborted === true)
    throw new BrowserObservationError(OPERATION, "cancelled", {
      cause: signal.reason,
    });
};

export const createCoordinatedClose = <Input = void>(
  message: string,
  ...steps: ((input: Input) => Promise<void>)[]
): ((input: Input) => Promise<void>) => {
  const shutdown = new RetryableClose();
  const pending = new Map(steps.entries());
  return (input) =>
    shutdown.run(async () => {
      const failures: unknown[] = [];
      for (const [index, close] of pending) {
        try {
          await close(input);
          pending.delete(index);
        } catch (cause: unknown) {
          failures.push(cause);
        }
      }
      if (failures.length === 1) throw failures[0];
      if (failures.length > 1) throw new AggregateError(failures, message);
    });
};

export const launchCoordinatedScenarioChromium = async (
  input: CoordinatedChromiumLaunchInput,
): Promise<CoordinatedChromiumInstance> => {
  const {
    executablePath,
    profilePath,
    headless,
    chromiumSandbox,
    platform,
    env,
    commandTimeoutMs,
    signal,
    onStartupCleanup,
  } = input;
  throwIfCoordinatedLaunchCancelled(signal);

  let captureBaseline: ProcessOwnershipBaseline | undefined;
  if (platform !== "win32") {
    try {
      captureBaseline =
        await systemProcessOwnershipHost.captureBaseline?.(signal);
    } catch (cause: unknown) {
      throwIfCoordinatedLaunchCancelled(signal);
      throw cause;
    }
    throwIfCoordinatedLaunchCancelled(signal);
  }

  const runId = randomUUID();
  const args = [
    ...CHROMIUM_BASE_ARGS,
    ...(headless ? ["--headless", "--hide-scrollbars", "--mute-audio"] : []),
    ...(chromiumSandbox ? [] : ["--no-sandbox"]),
    ...(platform === "android"
      ? ["--single-process", "--disable-dev-shm-usage"]
      : []),
    "--remote-debugging-port=0",
    `--user-data-dir=${profilePath}`,
    "--no-startup-window",
  ];

  const childEnv: Record<string, string | undefined> = {
    ...env,
    REA_PROCESS_RUN_ID: runId,
  };
  const child = spawn(executablePath, args, {
    env: childEnv,
    stdio: ["ignore", "ignore", "pipe"],
    detached: platform !== "win32",
    windowsHide: true,
  });

  const stderrLines: string[] = [];
  let stderrRemainder = "";
  let settled = false;
  const keepStderrLine = (line: string): void => {
    stderrLines.push(ellipsisExcerpt(line, STDERR_DIAGNOSTIC_LINE_CHARS));
    if (stderrLines.length > STDERR_DIAGNOSTIC_LINE_LIMIT) stderrLines.shift();
  };
  child.stderr?.setEncoding("utf8");
  child.stderr?.on("data", (chunk: string) => {
    if (settled) return;
    const parts = (stderrRemainder + chunk).split(/\r?\n/u);
    stderrRemainder = (parts.pop() ?? "").slice(
      0,
      STDERR_DIAGNOSTIC_LINE_CHARS + 1,
    );
    for (const line of parts) keepStderrLine(line);
  });

  let exited = false;
  let exitDetail = "";
  let spawnError: Error | undefined;
  let resolveExit: (() => void) | undefined;
  const exitPromise = new Promise<void>((resolve) => {
    resolveExit = resolve;
  });
  child.once("error", (cause) => {
    spawnError = cause;
    exited = true;
    exitDetail = errorMessage(cause);
    resolveExit?.();
  });
  child.once("exit", (code, exitSignal) => {
    exited = true;
    if (stderrRemainder.length > 0) {
      keepStderrLine(stderrRemainder);
      stderrRemainder = "";
    }
    exitDetail =
      exitSignal !== null
        ? `signal ${exitSignal}`
        : `exit code ${String(code ?? "unknown")}`;
    resolveExit?.();
  });

  const hasExited = (): boolean =>
    exited || child.exitCode !== null || child.signalCode !== null;
  const waitForExitWithin = async (milliseconds: number): Promise<void> => {
    const exitSettled = new AbortController();
    try {
      await Promise.race([
        exitPromise,
        waitForAbortableDelay(milliseconds, exitSettled.signal),
      ]);
    } finally {
      exitSettled.abort(OwnerCancellation.noLongerNeeded);
    }
  };
  const evidenceOwner = new ProcessOwnershipEvidenceOwner();
  const terminateLaunchedProcess = async (): Promise<void> =>
    terminateCoordinatedChromiumProcess({
      pid: child.pid,
      runId,
      platform,
      evidenceOwner,
      captureBaseline,
      hasExited,
      waitForExit: () =>
        waitForExitWithin(PLAYWRIGHT_CLEANUP_CONFIRMATION_TIMEOUT_MS),
    });

  let chromeWsEndpoint: string | undefined;
  let proxy: PlaywrightScenarioStartupProxy | undefined;
  const close = createCoordinatedClose(
    "Coordinated Chromium cleanup failed",
    async () => {
      await proxy?.close();
    },
    async () => {
      proxy?.coordinator.releaseAll();
      if (chromeWsEndpoint !== undefined && !hasExited()) {
        await sendGracefulBrowserClose(
          chromeWsEndpoint,
          GRACEFUL_BROWSER_CLOSE_WAIT_MS,
        );
        if (!hasExited())
          await waitForExitWithin(GRACEFUL_BROWSER_CLOSE_WAIT_MS);
      }
      await terminateLaunchedProcess();
    },
  );
  onStartupCleanup?.(close);

  try {
    chromeWsEndpoint = await pollDevToolsActivePort({
      profilePath,
      commandTimeoutMs,
      signal,
      hasExited,
      exitReason: () => ({
        spawnError,
        exitDetail,
        stderr: stderrLines.join("\n"),
      }),
    });
  } catch (cause: unknown) {
    settled = true;
    if (onStartupCleanup !== undefined) throw cause;
    try {
      await close();
    } catch (cleanupError: unknown) {
      throw new AggregateError(
        [cause, cleanupError],
        "Coordinated Chromium startup and cleanup failed",
      );
    }
    throw cause;
  }
  settled = true;

  try {
    proxy = await createPlaywrightScenarioStartupProxy(chromeWsEndpoint);
  } catch (cause: unknown) {
    if (onStartupCleanup !== undefined) throw cause;
    try {
      await close();
    } catch (cleanupError: unknown) {
      throw new AggregateError(
        [cause, cleanupError],
        "Coordinated Chromium proxy setup and cleanup failed",
      );
    }
    throw cause;
  }

  return {
    chromeWsEndpoint,
    proxy,
    close,
  };
};

const pollDevToolsActivePort = async (input: {
  readonly profilePath: string;
  readonly commandTimeoutMs: number;
  readonly signal: AbortSignal | undefined;
  readonly hasExited: () => boolean;
  readonly exitReason: () => {
    readonly spawnError: Error | undefined;
    readonly exitDetail: string;
    readonly stderr: string;
  };
}): Promise<string> => {
  const { profilePath, commandTimeoutMs, signal, hasExited, exitReason } =
    input;
  const activePortPath = join(profilePath, "DevToolsActivePort");
  const deadline = Deadline.after(commandTimeoutMs);
  for (;;) {
    if (signal?.aborted === true)
      throw new BrowserObservationError(OPERATION, "cancelled", {
        cause: signal.reason,
      });
    if (hasExited()) {
      const info = exitReason();
      if (info.spawnError !== undefined) throw info.spawnError;
      const suffix = info.stderr.length > 0 ? `: ${info.stderr}` : "";
      throw new Error(
        `Chromium exited (${info.exitDetail}) before exposing DevToolsActivePort${suffix}`,
      );
    }
    try {
      const content = await readFile(activePortPath, "utf8");
      if (content.trim().length > 0) return parseDevToolsActivePort(content);
    } catch {}
    if (deadline.expired())
      throw new BrowserObservationError(OPERATION, "protocol_error", {
        detail:
          "Launched Chromium did not expose a valid DevToolsActivePort browser socket.",
      });
    await delay(
      DEVTOOLS_POLL_INTERVAL_MS,
      undefined,
      signal === undefined ? {} : { signal },
    ).catch((cause: unknown) => {
      if (signal?.aborted === true)
        throw new BrowserObservationError(OPERATION, "cancelled", {
          cause: signal.reason,
        });
      throw cause;
    });
  }
};
