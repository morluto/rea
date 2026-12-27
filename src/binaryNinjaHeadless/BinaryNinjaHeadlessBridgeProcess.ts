import { errorMessage } from "../kernel/errorMessage.js";
import { randomUUID } from "node:crypto";

import type { AnalysisCapturedOutput } from "../domain/analysisErrorBase.js";
import { DEFAULT_BINARY_NINJA_MAX_REPLY_BYTES } from "../domain/analysisResourceLimits.js";
import { jsonValueByteLength } from "../domain/jsonValueByteLength.js";
import { fixedAllowanceOptions } from "../domain/fixedAllowanceRemediation.js";
import { parseLimitConstraint } from "../domain/parseFailureAnalysisError.js";
import type { JsonValue } from "../domain/jsonValue.js";
import { AbortedWait } from "../process/AbortablePromise.js";
import {
  Utf8NdjsonLineBuffer,
  Utf8NdjsonOversizeError,
} from "../process/Utf8NdjsonLineBuffer.js";
import { cleanupOwnedProcessGroup } from "../process/ProcessOwnership.js";
import {
  ProviderProcessSupervisor,
  spawnOwnedProviderProcess,
  type OwnedProviderProcessSpawnOptions,
  type ProviderProcessDiagnostic,
  type ProviderProcessStopResult,
  type SpawnedOwnedProviderProcess,
} from "../process/ProviderProcess.js";
import {
  bridgeFrameSchema,
  type BinaryNinjaBridgeReadyFrame,
} from "./BinaryNinjaHeadlessProtocolValues.js";

export type BinaryNinjaHeadlessLauncher = (
  options: OwnedProviderProcessSpawnOptions,
) => Promise<SpawnedOwnedProviderProcess>;

const DEFAULT_MAX_DIAGNOSTIC_BYTES = 64 * 1024;

const checkInterruption = (signal?: AbortSignal): void => {
  if (signal?.aborted === true) throw new AbortedWait(signal.reason);
};

export class BinaryNinjaBridgeRequestError extends Error {
  constructor(
    readonly op: string,
    readonly code: string,
    message: string,
    readonly details: Readonly<Record<string, JsonValue>>,
  ) {
    super(message);
    this.name = "BinaryNinjaBridgeRequestError";
  }
}

export class BinaryNinjaBridgeProcessError extends Error {
  constructor(
    readonly stage:
      | "spawn"
      | "startup"
      | "protocol"
      | "exit"
      | "transport"
      | "resource",
    message: string,
    readonly code: string | undefined,
    readonly diagnostics: AnalysisCapturedOutput | undefined,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = "BinaryNinjaBridgeProcessError";
  }
}

interface PendingRequest {
  readonly op: string;
  resolve(value: JsonValue): void;
  reject(cause: unknown): void;
}

export interface BinaryNinjaHeadlessBridgeProcessOptions {
  readonly command: string;
  readonly cwd: string;
  readonly arguments: readonly string[];

  readonly env: Readonly<NodeJS.ProcessEnv>;
  readonly hostEnvironment: Readonly<NodeJS.ProcessEnv>;
  readonly platform?: NodeJS.Platform | undefined;
  readonly runId?: string | undefined;
  readonly readMaxReplyBytes: () => number | undefined;
  readonly maxDiagnosticBytes?: number | undefined;
  readonly launcher?: BinaryNinjaHeadlessLauncher | undefined;
  readonly onDiagnostic?:
    | ((event: ProviderProcessDiagnostic) => void)
    | undefined;
}

export class BinaryNinjaHeadlessBridgeProcess {
  readonly runId: string;
  readonly #options: BinaryNinjaHeadlessBridgeProcessOptions;
  #replyBytes = DEFAULT_BINARY_NINJA_MAX_REPLY_BYTES;
  readonly #lines = new Utf8NdjsonLineBuffer(() => this.#replyBytes);
  readonly #pending = new Map<number, PendingRequest>();
  #nextId = 1;
  #spawned: SpawnedOwnedProviderProcess | undefined;
  #supervisor: ProviderProcessSupervisor | undefined;
  #ready: BinaryNinjaBridgeReadyFrame | undefined;
  #readyWaiter:
    | {
        resolve(frame: BinaryNinjaBridgeReadyFrame): void;
        reject(cause: unknown): void;
      }
    | undefined;
  #failure: BinaryNinjaBridgeProcessError | undefined;
  #stopping: Promise<ProviderProcessStopResult> | undefined;

  constructor(options: BinaryNinjaHeadlessBridgeProcessOptions) {
    this.#options = options;
    this.runId = options.runId ?? randomUUID();
  }

  get maxReplyBytes(): number {
    return this.#replyBytes;
  }

  get failed(): boolean {
    return this.#failure !== undefined || this.#stopping !== undefined;
  }

  async start(signal?: AbortSignal): Promise<BinaryNinjaBridgeReadyFrame> {
    if (this.#spawned !== undefined)
      throw new Error("Binary Ninja bridge cannot be started twice");
    checkInterruption(signal);
    this.#replyBytes =
      this.#options.readMaxReplyBytes() ?? DEFAULT_BINARY_NINJA_MAX_REPLY_BYTES;
    let spawned: SpawnedOwnedProviderProcess;
    try {
      spawned = await (this.#options.launcher ?? spawnOwnedProviderProcess)({
        command: this.#options.command,
        cwd: this.#options.cwd,
        arguments: [...this.#options.arguments],
        runId: this.runId,
        env: { ...this.#options.env },
        hostEnvironment: this.#options.hostEnvironment,
        stdin: "pipe",
        ...(this.#options.platform === undefined
          ? {}
          : { platform: this.#options.platform }),
        ...(signal === undefined ? {} : { signal }),
      });
    } catch (cause: unknown) {
      checkInterruption(signal);
      throw new BinaryNinjaBridgeProcessError(
        "spawn",
        `Binary Ninja bridge interpreter could not be started: ${errorMessage(cause)}`,
        undefined,
        undefined,
        { cause },
      );
    }
    this.#spawned = spawned;
    this.#supervisor = new ProviderProcessSupervisor(
      {
        ...spawned,
        ownsProcessLifetime: true,
        cleanup:
          spawned.cleanup ??
          (() => cleanupOwnedProcessGroup(spawned.ownership)),
      },
      {
        captureStdout: false,
        maxDiagnosticBytes:
          this.#options.maxDiagnosticBytes ?? DEFAULT_MAX_DIAGNOSTIC_BYTES,
        ...(this.#options.onDiagnostic === undefined
          ? {}
          : { onDiagnostic: this.#options.onDiagnostic }),
      },
    );
    if (!this.#attach(spawned)) {
      throw new BinaryNinjaBridgeProcessError(
        "spawn",
        "Binary Ninja bridge launcher supplied no protocol stdin/stdout",
        undefined,
        this.diagnostics(),
      );
    }
    checkInterruption(signal);
    return new Promise<BinaryNinjaBridgeReadyFrame>((resolve, reject) => {
      if (this.#failure !== undefined) {
        reject(this.#failure);
        return;
      }
      const onAbort = (): void => {
        this.#readyWaiter = undefined;
        void this.#beginStop();
        reject(new AbortedWait(signal?.reason));
      };
      this.#readyWaiter = {
        resolve: (frame) => {
          signal?.removeEventListener("abort", onAbort);
          resolve(frame);
        },
        reject: (cause) => {
          signal?.removeEventListener("abort", onAbort);
          reject(cause);
        },
      };
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  }

  #attach(spawned: SpawnedOwnedProviderProcess): boolean {
    const { process } = spawned;
    if (
      process.stdin === undefined ||
      process.stdin === null ||
      process.stdout === null
    )
      return false;
    process.stdout.on("data", this.#onStdout);
    process.stdout.on("error", this.#onStreamError);
    process.stdin.on("error", this.#onStreamError);
    process.on("error", this.#onStreamError);
    process.once("exit", this.#onExit);
    const exit = this.#supervisor?.observedExit();
    if (exit !== undefined) this.#onExit(exit.code, exit.signal);
    return true;
  }

  request(
    op: string,
    params: Readonly<Record<string, JsonValue>>,
    signal?: AbortSignal,
  ): Promise<JsonValue> {
    if (this.#failure !== undefined) return Promise.reject(this.#failure);
    if (this.#stopping !== undefined)
      return Promise.reject(
        new BinaryNinjaBridgeProcessError(
          "exit",
          "Binary Ninja bridge is stopping",
          undefined,
          this.diagnostics(),
        ),
      );
    const input = this.#spawned?.process.stdin;
    if (this.#ready === undefined || input === undefined || input === null)
      return Promise.reject(
        new BinaryNinjaBridgeProcessError(
          "transport",
          "Binary Ninja bridge has not completed startup",
          undefined,
          this.diagnostics(),
        ),
      );
    if (signal?.aborted === true)
      return Promise.reject(new AbortedWait(signal.reason));
    if (op !== "close")
      this.#replyBytes =
        this.#options.readMaxReplyBytes() ??
        DEFAULT_BINARY_NINJA_MAX_REPLY_BYTES;
    const id = this.#nextId++;
    const payload = { id, op, params, max_reply_bytes: this.#replyBytes };
    const maximum = this.#ready.max_request_bytes;
    const bytes = jsonValueByteLength(payload, maximum);
    if (bytes > maximum) {
      return Promise.reject(
        parseLimitConstraint(
          op,
          "transport",
          new Utf8NdjsonOversizeError(maximum, bytes),
          {
            requestSent: false,
            reportedLimitContext: { bytes_at_least: bytes },
            ...fixedAllowanceOptions(
              "The Binary Ninja bridge request line",
              "bytes",
              {
                limit: maximum,
                unit: "bytes",
                narrowing:
                  "Use a procedure entry address instead of a long name, or select the same target through a shorter path.",
              },
            ),
          },
        ),
      );
    }
    return new Promise<JsonValue>((resolve, reject) => {
      const onAbort = (): void => {
        this.#pending.delete(id);
        void this.#beginStop();
        reject(new AbortedWait(signal?.reason));
      };
      this.#pending.set(id, {
        op,
        resolve: (value) => {
          signal?.removeEventListener("abort", onAbort);
          resolve(value);
        },
        reject: (cause) => {
          signal?.removeEventListener("abort", onAbort);
          reject(cause);
        },
      });
      signal?.addEventListener("abort", onAbort, { once: true });
      input.write(`${JSON.stringify(payload)}\n`, (cause) => {
        if (cause === null || cause === undefined) return;
        this.#fail(
          new BinaryNinjaBridgeProcessError(
            "transport",
            `Binary Ninja bridge stdin write failed: ${cause.message}`,
            undefined,
            this.diagnostics(),
            { cause },
          ),
        );
      });
    });
  }

  get cleanupRelease() {
    return this.#supervisor?.cleanupRelease;
  }

  async stop(): Promise<ProviderProcessStopResult> {
    const pending = this.#beginStop();
    const stopped = await pending;
    if (stopped.status === "incomplete" && this.#stopping === pending)
      this.#stopping = undefined;
    return stopped;
  }

  #beginStop(): Promise<ProviderProcessStopResult> {
    this.#stopping ??= (async () => {
      const spawned = this.#spawned;
      const supervisor = this.#supervisor;
      if (spawned === undefined || supervisor === undefined)
        return { status: "not-owned" as const };
      const input = spawned.process.stdin;
      try {
        input?.end();
      } catch {}
      const stopped = await supervisor.stop({
        termination: { signal: "SIGTERM", graceMs: 250 },
      });
      input?.destroy();
      spawned.process.stdout?.off("data", this.#onStdout);
      this.#failure ??= new BinaryNinjaBridgeProcessError(
        "exit",
        "Binary Ninja bridge was stopped",
        undefined,
        this.diagnostics(),
      );
      this.#rejectAll(this.#failure);
      return stopped;
    })();
    return this.#stopping;
  }

  diagnostics(): AnalysisCapturedOutput | undefined {
    const supervisor = this.#supervisor;
    if (supervisor === undefined) return undefined;
    const snapshot = supervisor.snapshot();
    return {
      stdout: "",
      stderr: snapshot.stderr.text,
      stderr_bytes: snapshot.stderr.observedBytes,
      truncated:
        snapshot.diagnosticTruncated === true ||
        !supervisor.observedOutputClose(),
      ...(snapshot.exitCode === undefined
        ? {}
        : { exit_code: snapshot.exitCode }),
      ...(snapshot.signal === undefined ? {} : { signal: snapshot.signal }),
    };
  }

  readonly #onStdout = (chunk: Buffer): void => {
    if (this.#failure !== undefined) return;
    try {
      for (const line of this.#lines.push(chunk)) {
        if (!line.ok) {
          if (line.error instanceof Utf8NdjsonOversizeError)
            throw new BinaryNinjaBridgeProcessError(
              "resource",
              "Binary Ninja bridge reply exceeds " +
                String(line.error.maximumBytes) +
                " bytes",
              undefined,
              this.diagnostics(),
              { cause: line.error },
            );
          throw line.error;
        }
        this.#route(line.value);
      }
    } catch (cause: unknown) {
      this.#fail(
        cause instanceof BinaryNinjaBridgeProcessError
          ? cause
          : new BinaryNinjaBridgeProcessError(
              "protocol",
              `Binary Ninja bridge wrote an invalid protocol line: ${errorMessage(cause)}`,
              undefined,
              this.diagnostics(),
              { cause },
            ),
      );
    }
  };

  #route(line: string): void {
    const frame = bridgeFrameSchema.parse(JSON.parse(line));
    if ("event" in frame) {
      if (frame.event === "fatal")
        throw new BinaryNinjaBridgeProcessError(
          "startup",
          frame.message,
          frame.code,
          this.diagnostics(),
        );
      if (this.#ready !== undefined) throw new Error("duplicate ready frame");
      this.#ready = frame;
      const waiter = this.#readyWaiter;
      this.#readyWaiter = undefined;
      waiter?.resolve(frame);
      return;
    }
    const pending = frame.id === null ? undefined : this.#pending.get(frame.id);
    if (pending === undefined)
      throw new Error(
        `reply for unknown request ${frame.id === null ? "null" : String(frame.id)}`,
      );
    this.#pending.delete(frame.id as number);
    if (frame.ok) pending.resolve(frame.result);
    else if (frame.error.code === "reply_limit") {
      const minimum = frame.error.details?.bytes_at_least;
      if (
        typeof minimum !== "number" ||
        !Number.isSafeInteger(minimum) ||
        minimum <= this.#replyBytes ||
        frame.error.details?.maximum_bytes !== this.#replyBytes
      ) {
        pending.reject(
          new BinaryNinjaBridgeProcessError(
            "protocol",
            "Inconsistent producer reply limit",
            undefined,
            this.diagnostics(),
          ),
        );
        return;
      }
      pending.reject(new Utf8NdjsonOversizeError(this.#replyBytes, minimum));
    } else
      pending.reject(
        new BinaryNinjaBridgeRequestError(
          pending.op,
          frame.error.code,
          frame.error.message,
          frame.error.details ?? {},
        ),
      );
  }

  readonly #onStreamError = (cause: Error): void => {
    this.#fail(
      new BinaryNinjaBridgeProcessError(
        "transport",
        `Binary Ninja bridge stream failed: ${cause.message}`,
        undefined,
        this.diagnostics(),
        { cause },
      ),
    );
  };

  readonly #onExit = (
    code: number | null,
    signal: NodeJS.Signals | null,
  ): void => {
    const exit = `code ${code === null ? "null" : String(code)}, signal ${signal ?? "null"}`;
    if (this.#pending.size === 0 && this.#readyWaiter === undefined) {
      this.#failure ??= new BinaryNinjaBridgeProcessError(
        "exit",
        `Binary Ninja bridge exited (${exit})`,
        undefined,
        this.diagnostics(),
      );
      return;
    }
    this.#fail(
      new BinaryNinjaBridgeProcessError(
        "exit",
        `Binary Ninja bridge exited before answering (${exit})`,
        undefined,
        this.diagnostics(),
      ),
    );
  };

  #fail(failure: BinaryNinjaBridgeProcessError): void {
    this.#failure ??= failure;
    this.#rejectAll(this.#failure);
    void this.#beginStop();
  }

  #rejectAll(failure: BinaryNinjaBridgeProcessError): void {
    const waiter = this.#readyWaiter;
    this.#readyWaiter = undefined;
    waiter?.reject(failure);
    const pending = [...this.#pending.values()];
    this.#pending.clear();
    for (const request of pending) request.reject(failure);
  }
}
