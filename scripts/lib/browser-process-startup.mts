import type { ChildProcess } from "node:child_process";
import { readFile } from "node:fs/promises";
import { ProviderStartupDeadline } from "../../src/process/ProviderDeadline.js";

type TerminalState =
  | { readonly failure: "spawn-error"; readonly cause: unknown }
  | { readonly failure: "disconnected" | "exited" | "signalled" | "timeout" };

export type BrowserStartupFailure = TerminalState["failure"];

export class BrowserStartupError extends Error {
  readonly _tag = "BrowserStartupError" as const;
  readonly failure: BrowserStartupFailure;
  readonly executable: string;
  readonly elapsedMs: number;
  readonly startupTimeoutMs: number;
  readonly exitCode: number | null;
  readonly signalCode: NodeJS.Signals | null;
  readonly stderr: string;

  constructor(
    diagnostics: {
      readonly failure: BrowserStartupFailure;
      readonly executable: string;
      readonly elapsedMs: number;
      readonly startupTimeoutMs: number;
      readonly exitCode: number | null;
      readonly signalCode: NodeJS.Signals | null;
      readonly stderr: string;
    },
    options?: ErrorOptions,
  ) {
    super(browserStartupMessage(diagnostics.failure, diagnostics), options);
    this.failure = diagnostics.failure;
    this.executable = diagnostics.executable;
    this.elapsedMs = diagnostics.elapsedMs;
    this.startupTimeoutMs = diagnostics.startupTimeoutMs;
    this.exitCode = diagnostics.exitCode;
    this.signalCode = diagnostics.signalCode;
    this.stderr = diagnostics.stderr;
  }
}

export const BROWSER_DEVTOOLS_STARTUP_TIMEOUT_MS = 60_000;

interface BrowserConnection {
  isConnected(): boolean;
  once(event: "disconnected", listener: () => void): void;
  off(event: "disconnected", listener: () => void): void;
}

export type BrowserStartupOptions = {
  readonly executable: string;
  readonly activePortPath: string;
  readonly timeoutMs?: number;
  readonly pollIntervalMs?: number;
} & (
  | {
      readonly child: ChildProcess;
      readonly stderr: () => string;
      readonly browser?: never;
    }
  | {
      readonly browser: BrowserConnection;
      readonly child?: never;
      readonly stderr?: never;
    }
);

export const waitForBrowserDevtoolsPort = async (
  options: BrowserStartupOptions,
): Promise<number> => {
  const timeoutMs = options.timeoutMs ?? BROWSER_DEVTOOLS_STARTUP_TIMEOUT_MS;
  const pollIntervalMs = options.pollIntervalMs ?? 25;
  const startedAt = performance.now();
  const termination = new AbortController();
  const deadline = new ProviderStartupDeadline(timeoutMs, termination.signal);
  const stop = (state: TerminalState): void => {
    if (!deadline.signal.aborted)
      termination.abort(startupError(options, startedAt, timeoutMs, state));
  };
  const unwatch = watchBrowser(options, stop);
  try {
    while (deadline.interruption === undefined) {
      const port = await readDevtoolsPort(
        options.activePortPath,
        deadline.signal,
      );
      if (deadline.interruption !== undefined) break;
      if (port !== null) return port;
      await deadline.wait(pollIntervalMs);
    }
  } catch (cause: unknown) {
    if (deadline.interruption === undefined) throw cause;
  } finally {
    unwatch();
    deadline.dispose();
  }
  if (deadline.interruption === "cancelled") deadline.signal.throwIfAborted();
  throw startupError(options, startedAt, timeoutMs, { failure: "timeout" });
};

const watchBrowser = (
  options: BrowserStartupOptions,
  stop: (state: TerminalState) => void,
): (() => void) => {
  if (options.browser !== undefined) {
    const { browser } = options;
    const onDisconnect = () => stop({ failure: "disconnected" });
    browser.once("disconnected", onDisconnect);
    if (!browser.isConnected()) onDisconnect();
    return () => browser.off("disconnected", onDisconnect);
  }
  const { child } = options;
  const onError = (cause: unknown) => stop({ failure: "spawn-error", cause });
  const onExit = () =>
    stop({ failure: child.signalCode === null ? "exited" : "signalled" });
  child.once("error", onError);
  child.once("exit", onExit);
  if (child.exitCode !== null || child.signalCode !== null) onExit();
  return () => {
    child.off("error", onError);
    child.off("exit", onExit);
  };
};

const startupError = (
  options: BrowserStartupOptions,
  startedAt: number,
  startupTimeoutMs: number,
  state: TerminalState,
): BrowserStartupError =>
  new BrowserStartupError(
    {
      failure: state.failure,
      executable: options.executable,
      elapsedMs: Math.max(0, Math.round(performance.now() - startedAt)),
      startupTimeoutMs,
      exitCode: options.child?.exitCode ?? null,
      signalCode: options.child?.signalCode ?? null,
      stderr: options.stderr?.() ?? "",
    },
    state.failure === "spawn-error" ? { cause: state.cause } : undefined,
  );

const readDevtoolsPort = async (
  path: string,
  signal: AbortSignal,
): Promise<number | null> => {
  try {
    const contents = await readFile(path, { encoding: "utf8", signal });
    const line = /^([0-9]{1,5})\r?\n/u.exec(contents)?.[1];
    if (line === undefined) return null;
    const port = Number(line);
    return port > 0 && port <= 65_535 ? port : null;
  } catch (cause: unknown) {
    if (cause instanceof Error && "code" in cause && cause.code === "ENOENT")
      return null;
    throw cause;
  }
};

const browserStartupMessage = (
  failure: BrowserStartupFailure,
  diagnostics: {
    readonly executable: string;
    readonly elapsedMs: number;
    readonly startupTimeoutMs: number;
    readonly exitCode: number | null;
    readonly signalCode: NodeJS.Signals | null;
    readonly stderr: string;
  },
): string =>
  `Chrome CDP startup ${failure}; executable=${diagnostics.executable}; elapsed_ms=${String(diagnostics.elapsedMs)}; timeoutMs=${String(diagnostics.startupTimeoutMs)} (DevToolsActivePort wait; omitted means ${String(BROWSER_DEVTOOLS_STARTUP_TIMEOUT_MS)} ms); exit_code=${diagnostics.exitCode === null ? "null" : String(diagnostics.exitCode)}; signal=${diagnostics.signalCode ?? "null"}; stderr=${diagnostics.stderr.length === 0 ? "<empty>" : diagnostics.stderr}`;
