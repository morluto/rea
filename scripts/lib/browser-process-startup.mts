import type { ChildProcess } from "node:child_process";
import { readFile } from "node:fs/promises";

export type BrowserStartupFailure =
  | "spawn-error"
  | "exited"
  | "signalled"
  | "timeout";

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

export interface BrowserStartupOptions {
  readonly child: ChildProcess;
  readonly executable: string;
  readonly activePortPath: string;
  readonly stderr: () => string;
  readonly timeoutMs?: number;
  readonly pollIntervalMs?: number;
}

export const waitForBrowserDevtoolsPort = async (
  options: BrowserStartupOptions,
): Promise<number> => {
  const timeoutMs = options.timeoutMs ?? BROWSER_DEVTOOLS_STARTUP_TIMEOUT_MS;
  const pollIntervalMs = options.pollIntervalMs ?? 25;
  const startedAt = performance.now();
  const terminal = childTermination(options, startedAt, timeoutMs);
  const deadline = startedAt + timeoutMs;

  try {
    const terminalState = currentTerminalState(options.child);
    if (terminalState !== null)
      throw startupError(options, startedAt, timeoutMs, terminalState);

    while (true) {
      const port = await readDevtoolsPort(options.activePortPath);
      if (terminal.failure !== undefined) throw terminal.failure;
      if (port !== null) return port;

      const remainingMs = deadline - performance.now();
      if (remainingMs <= 0)
        throw startupError(options, startedAt, timeoutMs, {
          failure: "timeout",
        });

      const outcome = await Promise.race([
        terminal.outcome,
        delay(Math.min(pollIntervalMs, remainingMs)).then(() => null),
      ]);
      if (outcome !== null) throw outcome;
    }
  } catch (cause: unknown) {
    throw terminal.failure ?? cause;
  } finally {
    terminal.close();
  }
};

type TerminalState =
  | { readonly failure: "spawn-error"; readonly cause: unknown }
  | { readonly failure: "exited" }
  | { readonly failure: "signalled" }
  | { readonly failure: "timeout" };

const childTermination = (
  options: BrowserStartupOptions,
  startedAt: number,
  startupTimeoutMs: number,
): {
  readonly failure: BrowserStartupError | undefined;
  readonly outcome: Promise<BrowserStartupError>;
  close(): void;
} => {
  let failure: BrowserStartupError | undefined;
  let onError: (cause: unknown) => void;
  let onExit: () => void;
  const outcome = new Promise<BrowserStartupError>((resolve) => {
    const record = (state: TerminalState): void => {
      failure ??= startupError(options, startedAt, startupTimeoutMs, state);
      resolve(failure);
    };
    onError = (cause) => record({ failure: "spawn-error", cause });
    onExit = () => {
      record(
        options.child.signalCode === null
          ? { failure: "exited" }
          : { failure: "signalled" },
      );
    };
    options.child.once("error", onError);
    options.child.once("exit", onExit);
  });
  return {
    get failure() {
      return failure;
    },
    outcome,
    close: () => {
      options.child.off("error", onError);
      options.child.off("exit", onExit);
    },
  };
};

const currentTerminalState = (child: ChildProcess): TerminalState | null => {
  if (child.signalCode !== null) return { failure: "signalled" };
  if (child.exitCode !== null) return { failure: "exited" };
  return null;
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
      exitCode: options.child.exitCode,
      signalCode: options.child.signalCode,
      stderr: options.stderr(),
    },
    state.failure === "spawn-error" ? { cause: state.cause } : undefined,
  );

const readDevtoolsPort = async (path: string): Promise<number | null> => {
  try {
    const contents = await readFile(path, "utf8");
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

const delay = (milliseconds: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, milliseconds));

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
