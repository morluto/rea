import { MAX_NODE_TIMER_DELAY_MS } from "../domain/analysisResourceLimits.js";
import { isUtf8 } from "node:buffer";
import type { AnalysisCapturedOutput } from "../domain/analysisErrorBase.js";
import { HOST_PLATFORM } from "../platform/HostPlatform.js";
import { launchExhaustedResource } from "./launchFailure.js";
import {
  execFile,
  spawn,
  type ExecFileOptionsWithBufferEncoding,
  type StdioOptions,
} from "node:child_process";
import { addAbortListener } from "node:events";
import { isAbortOf } from "./SignalAbort.js";

type ExecFileOutputOptions = Omit<
  ExecFileOptionsWithBufferEncoding,
  "encoding" | "maxBuffer"
> & {
  readonly maxBuffer?: number;
  readonly preserveFailedStdout?: true;
  readonly includeCompletedPid?: true;
  /**
   * Signal that stops the process on abort or timeout. On POSIX the command
   * leads its own process group, and the stop signal goes to that group
   * while its leader is unreaped, so launcher scripts and their workers stop
   * together. The promise then settles only after the stdio pipes close, so
   * a caller can remove files the command wrote. A descendant that inherited
   * those pipes keeps them open until it exits; destroying the readers is not
   * process-family completion and must not unblock this settlement. A group
   * whose leader is still running after a grace period is killed. Once the
   * leader has been reaped its PID no longer identifies the group, so no
   * further group signal is sent. Without this signal, Node's execFile sends
   * SIGTERM to the direct child on abort and rejects before it exits.
   */
  readonly stopSignal?: NodeJS.Signals;
  readonly lifetimePipe?: boolean;
  readonly stdio?: StdioOptions;
};

const STOP_GRACE_MS = 5_000;

export class ExecFileOutputCancelledError extends Error {
  readonly _tag = "ExecFileOutputCancelledError";
  readonly code = "ABORT_ERR";

  constructor(reason: unknown) {
    super("The operation was aborted", { cause: reason });
    this.name = "AbortError";
  }
}

const timeoutError = (
  command: string,
  timeout: number,
  exit: Error | null,
): Error => {
  const error = new Error(
    `Command timed out after ${String(timeout)} ms: ${command}`,
    exit === null ? undefined : { cause: exit },
  );
  Reflect.set(error, "code", "ETIMEDOUT");
  Reflect.set(error, "killed", true);
  Reflect.set(
    error,
    "signal",
    exit === null ? null : (Reflect.get(exit, "signal") ?? null),
  );
  return error;
};

const invalidTimeout = (timeout: number): RangeError | undefined => {
  if (
    Number.isInteger(timeout) &&
    timeout >= 0 &&
    timeout <= MAX_NODE_TIMER_DELAY_MS
  )
    return undefined;
  const error = new RangeError(
    `The value of "timeout" is out of range. It must be an integer between 0 and ${String(MAX_NODE_TIMER_DELAY_MS)} ms. Received ${String(timeout)}`,
  );
  Reflect.set(error, "code", "ERR_OUT_OF_RANGE");
  return error;
};

const failedStdoutBuffers = new WeakMap<Error, Buffer>();

export interface ExecFileOutputFailure {
  readonly stdout: string;
  readonly stdoutBuffer?: Buffer;
  readonly stderr: string;
  readonly code: string | number | null;
  readonly signal: string | null;
  readonly killed: boolean;
  readonly outputTruncated: boolean;
  readonly stdoutBytes?: number;
  readonly stderrBytes?: number;
  readonly collectionFailure?: boolean;
  readonly stdoutInvalidUtf8?: boolean;
  readonly stderrInvalidUtf8?: boolean;
  readonly spawnFailed?: true;
}

export const execFileOutputFailure = (
  cause: unknown,
): ExecFileOutputFailure | undefined => {
  if (!(cause instanceof Error)) return undefined;
  const stdout = Reflect.get(cause, "stdout");
  const stdoutBuffer = failedStdoutBuffers.get(cause);
  const stderr = Reflect.get(cause, "stderr");
  const code = Reflect.get(cause, "code");
  const signal = Reflect.get(cause, "signal");
  const killed = Reflect.get(cause, "killed");
  const outputTruncated = Reflect.get(cause, "outputTruncated");
  const stdoutBytes = Reflect.get(cause, "stdoutBytes");
  const stderrBytes = Reflect.get(cause, "stderrBytes");
  const collectionFailure = Reflect.get(cause, "collectionFailure");
  const stdoutInvalidUtf8 = Reflect.get(cause, "stdoutInvalidUtf8");
  const stderrInvalidUtf8 = Reflect.get(cause, "stderrInvalidUtf8");
  const spawnFailed = Reflect.get(cause, "spawnFailed");
  if (typeof stdout !== "string" || typeof stderr !== "string")
    return undefined;
  return {
    stdout,
    ...(stdoutBuffer === undefined ? {} : { stdoutBuffer }),
    stderr,
    ...(typeof stdoutBytes === "number" &&
    Number.isSafeInteger(stdoutBytes) &&
    stdoutBytes >= 0
      ? { stdoutBytes }
      : {}),
    ...(typeof stderrBytes === "number" &&
    Number.isSafeInteger(stderrBytes) &&
    stderrBytes >= 0
      ? { stderrBytes }
      : {}),
    code: typeof code === "string" || typeof code === "number" ? code : null,
    signal: typeof signal === "string" ? signal : null,
    killed: killed === true,
    outputTruncated:
      outputTruncated === true || code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER",
    ...(collectionFailure === true ? { collectionFailure: true } : {}),
    ...(stdoutInvalidUtf8 === true ? { stdoutInvalidUtf8: true } : {}),
    ...(stderrInvalidUtf8 === true ? { stderrInvalidUtf8: true } : {}),
    ...(spawnFailed === true ? { spawnFailed: true } : {}),
  };
};

export const spawnCapacityExhausted = (
  failure: ExecFileOutputFailure | undefined,
): boolean =>
  failure?.spawnFailed === true &&
  launchExhaustedResource(failure.code) !== undefined;

export const execFileFailureCapturedOutput = (
  failure: ExecFileOutputFailure,
): AnalysisCapturedOutput => ({
  stdout: failure.stdout,
  stderr: failure.stderr,
  ...(failure.stdoutBytes === undefined
    ? {}
    : { stdout_bytes: failure.stdoutBytes }),
  ...(failure.stderrBytes === undefined
    ? {}
    : { stderr_bytes: failure.stderrBytes }),
  exit_code:
    failure.collectionFailure !== true && typeof failure.code === "number"
      ? failure.code
      : null,
  signal: failure.signal,
  truncated: failure.outputTruncated,
  ...capturedInvalidUtf8(failure),
});

export const capturedInvalidUtf8 = (output: {
  readonly stdoutInvalidUtf8?: boolean;
  readonly stderrInvalidUtf8?: boolean;
}): Pick<
  AnalysisCapturedOutput,
  "stdout_invalid_utf8" | "stderr_invalid_utf8"
> => ({
  ...(output.stdoutInvalidUtf8 === true ? { stdout_invalid_utf8: true } : {}),
  ...(output.stderrInvalidUtf8 === true ? { stderr_invalid_utf8: true } : {}),
});

const admitSpawnFailure = (error: Error): boolean => {
  const syscall = Reflect.get(error, "syscall");
  if (
    typeof Reflect.get(error, "errno") !== "number" ||
    typeof syscall !== "string" ||
    !(syscall === "spawn" || syscall.startsWith("spawn "))
  )
    return false;
  Reflect.set(error, "spawnFailed", true);
  return true;
};

export const execFileBytes = (
  command: string,
  arguments_: readonly string[],
  { includeCompletedPid, ...options }: ExecFileOutputOptions = {},
): Promise<{
  readonly stdout: Buffer;
  readonly stderr: Buffer;
  readonly completedPid?: number;
}> =>
  new Promise((resolve, reject) => {
    const {
      stopSignal,
      signal,
      timeout,
      lifetimePipe,
      preserveFailedStdout,
      ...execOptions
    } = options;
    if (lifetimePipe === true && stopSignal === undefined) {
      reject(new TypeError("lifetimePipe requires stopSignal"));
      return;
    }
    const invalid = timeout === undefined ? undefined : invalidTimeout(timeout);
    if (invalid !== undefined) {
      reject(invalid);
      return;
    }
    if (stopSignal !== undefined && signal?.aborted === true) {
      reject(new ExecFileOutputCancelledError(signal.reason));
      return;
    }
    const complete = (
      error: Error | null,
      stdout: Buffer,
      stderr: Buffer,
      completedPid?: number,
    ): void => {
      if (error !== null) {
        admitSpawnFailure(error);
        if (preserveFailedStdout) failedStdoutBuffers.set(error, stdout);
        Reflect.set(error, "stdout", stdout.toString("utf8"));
        Reflect.set(error, "stderr", stderr.toString("utf8"));
        Reflect.set(error, "stdoutBytes", stdout.byteLength);
        Reflect.set(error, "stderrBytes", stderr.byteLength);
        if (!isUtf8(stdout)) Reflect.set(error, "stdoutInvalidUtf8", true);
        if (!isUtf8(stderr)) Reflect.set(error, "stderrInvalidUtf8", true);
        reject(error);
        return;
      }
      resolve({
        stdout,
        stderr,
        ...(includeCompletedPid && completedPid !== undefined
          ? { completedPid }
          : {}),
      });
    };
    try {
      if (stopSignal === undefined) {
        const child = execFile(
          command,
          [...arguments_],
          {
            ...execOptions,
            ...(signal === undefined ? {} : { signal }),
            ...(timeout === undefined ? {} : { timeout }),
            encoding: "buffer",
            maxBuffer: options.maxBuffer ?? Number.POSITIVE_INFINITY,
          },
          (error, stdout, stderr) =>
            complete(
              error !== null && isAbortOf(error, signal)
                ? new ExecFileOutputCancelledError(signal.reason)
                : error,
              stdout,
              stderr,
              child.pid,
            ),
        );
        child.stdin?.end();
        return;
      }
      startStoppableCommand(
        command,
        arguments_,
        { ...options, stopSignal },
        complete,
      );
    } catch (error) {
      if (error instanceof Error && admitSpawnFailure(error))
        complete(error, Buffer.alloc(0), Buffer.alloc(0));
      else reject(error);
    }
  });

const startStoppableCommand = (
  command: string,
  arguments_: readonly string[],
  options: ExecFileOutputOptions & { readonly stopSignal: NodeJS.Signals },
  complete: (
    error: Error | null,
    stdout: Buffer,
    stderr: Buffer,
    completedPid: number | undefined,
  ) => void,
): void => {
  const {
    stopSignal,
    signal,
    timeout,
    lifetimePipe,
    stdio: requestedStdio,
    ...execOptions
  } = options;
  const maxBuffer = options.maxBuffer ?? Number.POSITIVE_INFINITY;
  if (typeof maxBuffer !== "number" || !(maxBuffer >= 0)) {
    const error = new RangeError("maxBuffer must be a nonnegative number");
    Reflect.set(error, "code", "ERR_OUT_OF_RANGE");
    throw error;
  }
  let stopped: "abort" | "timeout" | "output-limit" | undefined;
  let processError: Error | null = null;
  let rootFailed = false;
  let outputError: Error | undefined;
  let deadline: NodeJS.Timeout | undefined;
  let grace: NodeJS.Timeout | undefined;
  const child = spawn(command, [...arguments_], {
    ...execOptions,
    stdio:
      lifetimePipe === true
        ? ["ignore", "pipe", "pipe", "pipe"]
        : (requestedStdio ?? ["ignore", "pipe", "pipe"]),
    killSignal: stopSignal,
    detached: HOST_PLATFORM.platform !== "win32",
  });
  child.on("error", (error: Error) => {
    processError ??= error;
  });
  const stdio = child.stdio as typeof child.stdio | undefined;
  if (lifetimePipe === true) {
    const pipe = stdio?.[3];
    if (pipe != null && "resume" in pipe) pipe.resume();
  }
  let signalled = false;
  const signalFamily = (signalName: NodeJS.Signals): void => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    const pid = child.pid;
    if (HOST_PLATFORM.platform !== "win32" && pid !== undefined)
      try {
        process.kill(-pid, signalName);
        signalled = true;
        return;
      } catch {
        // The leader left its group; it is still the direct child.
      }
    if (child.kill(signalName)) signalled = true;
  };
  const stop = (reason: "abort" | "timeout" | "output-limit"): void => {
    if (stopped !== undefined || rootFailed || processError !== null) return;
    stopped = reason;
    signalFamily(stopSignal);
    grace = setTimeout(() => signalFamily("SIGKILL"), STOP_GRACE_MS);
  };
  const onAbort = (): void => {
    stop("abort");
  };
  const capture = (
    stream: typeof child.stdout | undefined,
    name: "stdout" | "stderr",
  ) => {
    const chunks: Buffer[] = [];
    let retained = 0;
    stream?.on("data", (chunk: Buffer) => {
      const remaining = Math.max(0, Math.floor(maxBuffer - retained));
      if (chunk.byteLength <= remaining) {
        chunks.push(chunk);
        retained += chunk.byteLength;
        return;
      }
      if (remaining > 0) {
        chunks.push(Buffer.from(chunk.subarray(0, remaining)));
        retained += remaining;
      }
      if (outputError === undefined) {
        outputError = new RangeError(`${name} maxBuffer length exceeded`);
        Reflect.set(outputError, "code", "ERR_CHILD_PROCESS_STDIO_MAXBUFFER");
        stop("output-limit");
      }
    });
    return () => Buffer.concat(chunks, retained);
  };
  const stdout = capture(stdio?.[1], "stdout");
  const stderr = capture(stdio?.[2], "stderr");
  child.on("exit", (code, exitSignal) => {
    rootFailed = code !== 0 || exitSignal !== null;
  });
  const abortListener =
    signal === undefined ? undefined : addAbortListener(signal, onAbort);
  child.on("close", (code, exitSignal) => {
    abortListener?.[Symbol.dispose]();
    clearTimeout(deadline);
    clearTimeout(grace);
    const out = stdout();
    const diagnostic = stderr();
    const invocation = [command, ...arguments_].join(" ");
    if (processError === null && (code !== 0 || exitSignal !== null)) {
      processError = new Error(
        `Command failed: ${invocation}\n${diagnostic.toString("utf8")}`,
      );
      Reflect.set(processError, "code", code);
      Reflect.set(processError, "signal", exitSignal);
      Reflect.set(processError, "killed", signalled);
    }
    if (processError !== null) Reflect.set(processError, "cmd", invocation);
    if (outputError !== undefined) Reflect.set(outputError, "cmd", invocation);
    const failure =
      stopped === "abort" && signal !== undefined
        ? new ExecFileOutputCancelledError(signal.reason)
        : stopped === "timeout" && timeout !== undefined
          ? timeoutError(command, timeout, processError)
          : rootFailed && stopped === undefined
            ? processError
            : (outputError ?? processError);
    if (failure !== null && outputError !== undefined)
      Reflect.set(failure, "outputTruncated", true);
    complete(failure, out, diagnostic, child.pid);
  });
  if (timeout !== undefined && timeout > 0)
    deadline = setTimeout(() => {
      stop("timeout");
    }, timeout);
};

export const execFileOutput = (
  command: string,
  arguments_: readonly string[],
  options: ExecFileOutputOptions = {},
): Promise<{
  readonly completedPid?: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly stdoutBytes: number;
  readonly stderrBytes: number;
  readonly stdoutInvalidUtf8?: true;
  readonly stderrInvalidUtf8?: true;
}> =>
  execFileBytes(command, arguments_, options).then(
    ({ stdout, stderr, ...completion }) => ({
      ...completion,
      stdout: stdout.toString("utf8"),
      stderr: stderr.toString("utf8"),
      stdoutBytes: stdout.byteLength,
      stderrBytes: stderr.byteLength,
      ...(isUtf8(stdout) ? {} : { stdoutInvalidUtf8: true as const }),
      ...(isUtf8(stderr) ? {} : { stderrInvalidUtf8: true as const }),
    }),
  );
