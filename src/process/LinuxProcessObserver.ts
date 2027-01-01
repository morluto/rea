import { spawn, type ChildProcess } from "node:child_process";
import { constants } from "node:fs";
import { access, readFile } from "node:fs/promises";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";

import { OwnerCancellation } from "../domain/analysisErrorCore.js";
import type { ProcessTreeUnavailableReason } from "../domain/process/processTreeEvents.js";
import { PACKAGE_METADATA } from "../generatedPackageMetadata.js";
import { errorMessage } from "../kernel/errorMessage.js";
import { sha256Hex } from "../kernel/sha256Hex.js";
import { HOST_PLATFORM } from "../platform/HostPlatform.js";
import type {
  ProcessTreeRecord,
  ProcessTreeRecording,
} from "./capture/ProcessTreeEvents.js";

const RECORD_LIMIT = 16_384;
const RESPONSE_GRACE_MS = 5_000;

const manifestSchema = z.strictObject({
  protocolVersion: z.literal(2),
  packageVersion: z.literal(PACKAGE_METADATA.version),
  architecture: z.string(),
  artifact: z.string().regex(/^rea-process-observer-[a-z0-9]+$/u),
  artifactSha256: z.string().regex(/^[a-f0-9]{64}$/u),
});

const refusalShape = { stage: z.string(), system_error: z.int() };
const nanoseconds = z
  .string()
  .regex(/^\d{1,20}$/u)
  .transform(BigInt);
const messageSchema = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("listening") }),
  z.strictObject({ type: z.literal("unavailable"), ...refusalShape }),
  z.strictObject({ type: z.literal("ready"), pid: z.int().positive() }),
  z.strictObject({
    type: z.literal("refused"),
    pid: z.int().positive(),
    ...refusalShape,
  }),
  z.strictObject({ type: z.literal("started") }),
  z.strictObject({
    type: z.literal("record"),
    kind: z.enum(["f", "x", "e", "m"]),
    time_ns: nanoseconds,
    pid: z.int(),
    parent_pid: z.int(),
    tid: z.int(),
    name_hex: z.string().regex(/^(?:[a-f0-9]{2}){0,16}$/u),
  }),
  z.strictObject({
    type: z.literal("end"),
    end_ns: nanoseconds,
    lost_records: z.int().nonnegative(),
    omitted_records: z.int().nonnegative(),
    cpu_set_stable: z.boolean(),
  }),
]);
type ObserverMessage = z.infer<typeof messageSchema>;

export interface ProcessObserverUnavailable {
  readonly state: "unavailable";
  readonly reason: ProcessTreeUnavailableReason;
  readonly detail: string;
}

export type ProcessObserverAttachment =
  | { readonly state: "observing" }
  | ProcessObserverUnavailable;

export class ProcessObserverError extends Error {
  readonly _tag = "ProcessObserverError" as const;
}

const unavailable = (
  reason: ProcessTreeUnavailableReason,
  detail: string,
): ProcessObserverUnavailable => ({ state: "unavailable", reason, detail });

const denied = (stage: string, code: number): ProcessObserverUnavailable =>
  unavailable(
    "observation_denied",
    `the Linux kernel refused task-scoped observation at ${stage} (errno ${String(code)}).`,
  );

const buildDirectory = fileURLToPath(
  new URL("../../native/linux/build/", import.meta.url),
);

const verifiedExecutable = async (
  directory: string,
): Promise<string | ProcessObserverUnavailable> => {
  let manifestText: string;
  try {
    manifestText = await readFile(join(directory, "manifest.json"), "utf8");
  } catch {
    return unavailable(
      "observer_missing",
      "this installation does not include the Linux process observer.",
    );
  }
  try {
    const manifest = manifestSchema.parse(JSON.parse(manifestText));
    const path = join(directory, manifest.artifact);
    if (manifest.architecture !== HOST_PLATFORM.architecture)
      throw new ProcessObserverError("it was built for another architecture");
    if (sha256Hex(await readFile(path)) !== manifest.artifactSha256)
      throw new ProcessObserverError("its digest differs from its manifest");
    await access(path, constants.X_OK);
    return path;
  } catch (cause: unknown) {
    return unavailable(
      "observer_invalid",
      `the Linux process observer could not be verified: ${cause instanceof z.ZodError ? "its manifest does not match this REA version" : errorMessage(cause)}.`,
    );
  }
};

export class LinuxProcessObserver {
  readonly #child: ChildProcess;
  readonly #messages: AsyncIterator<string>;
  readonly #exited: Promise<unknown>;
  #recording: Promise<ProcessTreeRecording> | undefined;

  private constructor(
    private readonly executable: string,
    private readonly socketPath: string,
    private readonly graceMs: number,
    private readonly recordLimit: number,
  ) {
    this.#child = spawn(
      executable,
      ["observe", socketPath, String(recordLimit)],
      { cwd: "/", env: {}, stdio: ["pipe", "pipe", "ignore"] },
    );
    this.#exited = new Promise((resolve) => {
      this.#child.once("error", resolve);
      this.#child.once("close", resolve);
    });
    if (this.#child.stdin === null || this.#child.stdout === null)
      throw new ProcessObserverError("process observer has no control channel");
    this.#child.stdin.on("error", () => undefined);
    this.#messages = createInterface({ input: this.#child.stdout })[
      Symbol.asyncIterator
    ]();
  }

  static async start(options: {
    readonly socketPath: string;
    readonly directory?: string;
    readonly graceMs?: number;
    readonly recordLimit?: number;
  }): Promise<
    | { readonly state: "listening"; readonly observer: LinuxProcessObserver }
    | (ProcessObserverUnavailable & {
        readonly observer?: LinuxProcessObserver;
      })
  > {
    const executable = await verifiedExecutable(
      options.directory ?? buildDirectory,
    );
    if (typeof executable !== "string") return executable;
    const observer = new LinuxProcessObserver(
      executable,
      options.socketPath,
      options.graceMs ?? RESPONSE_GRACE_MS,
      options.recordLimit ?? RECORD_LIMIT,
    );
    try {
      const message = await observer.#next();
      if (message.type === "listening") return { state: "listening", observer };
      if (message.type === "unavailable")
        return { ...denied(message.stage, message.system_error), observer };
      throw new ProcessObserverError("process observer broke its protocol");
    } catch (cause: unknown) {
      return {
        ...unavailable(
          "observer_failed",
          `the Linux process observer did not start: ${errorMessage(cause)}.`,
        ),
        observer,
      };
    }
  }

  get closed(): boolean {
    return (
      this.#child.pid === undefined ||
      this.#child.exitCode !== null ||
      this.#child.signalCode !== null
    );
  }

  launch(
    executable: string,
    args: readonly string[],
  ): { readonly executable: string; readonly arguments: readonly string[] } {
    return {
      executable: this.executable,
      arguments: ["launch", this.socketPath, executable, ...args],
    };
  }

  async attach(expectedPid: number): Promise<ProcessObserverAttachment> {
    this.#send(`attach ${String(expectedPid)}\n`);
    const message = await this.#next();
    if (message.type !== "ready" && message.type !== "refused")
      throw new ProcessObserverError("process observer broke its protocol");
    if (message.pid !== expectedPid)
      throw new ProcessObserverError(
        "a process other than the capture target reached the observer",
      );
    return message.type === "ready"
      ? { state: "observing" }
      : denied(message.stage, message.system_error);
  }

  async release(): Promise<void> {
    this.#send("release\n");
    const message = await this.#next();
    if (message.type !== "started")
      throw new ProcessObserverError("process observer broke its protocol");
  }

  stop(): Promise<ProcessTreeRecording> {
    return (this.#recording ??= this.#collect());
  }

  async close(): Promise<void> {
    if (!this.closed) this.#child.kill("SIGKILL");
    const waiting = new AbortController();
    const settled = await Promise.race([
      this.#exited.then(() => true),
      delay(this.graceMs, false, { signal: waiting.signal }),
    ]);
    waiting.abort(OwnerCancellation.noLongerNeeded);
    if (!settled)
      throw new ProcessObserverError(
        "the Linux process observer did not exit after SIGKILL",
      );
  }

  async #collect(): Promise<ProcessTreeRecording> {
    this.#send("stop\n");
    const records: ProcessTreeRecord[] = [];
    while (true) {
      const message = await this.#next();
      if (message.type === "end") {
        const { type: _type, ...end } = message;
        return { records, ...end };
      }
      if (message.type !== "record" || records.length === this.recordLimit)
        throw new ProcessObserverError("process observer broke its protocol");
      const { type: _type, name_hex, ...record } = message;
      records.push({
        ...record,
        name: Buffer.from(name_hex, "hex").toString("utf8"),
      });
    }
  }

  #send(command: string): void {
    this.#child.stdin?.write(command);
  }

  async #next(): Promise<ObserverMessage> {
    const waiting = new AbortController();
    try {
      const line = await Promise.race([
        this.#messages.next(),
        delay(this.graceMs, undefined, { signal: waiting.signal }),
      ]);
      if (line === undefined)
        throw new ProcessObserverError("process observer stopped responding");
      if (line.done === true)
        throw new ProcessObserverError("process observer exited early");
      const message = messageSchema.safeParse(JSON.parse(line.value));
      if (!message.success)
        throw new ProcessObserverError("process observer broke its protocol");
      return message.data;
    } finally {
      waiting.abort(OwnerCancellation.noLongerNeeded);
    }
  }
}
