import { addAbortListener } from "node:events";
import { win32 } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

import { z } from "zod";
import {
  ArtifactReaderFailure,
  AnalysisCleanupLease,
} from "../resources/index.js";
import { PrivateRuntimeRootUnavailableError } from "../domain/privateRuntimeRootUnavailableError.js";
import { RuntimeControlUnavailableError } from "../domain/runtimeControlUnavailableError.js";

import {
  requireWindowsNativeAuthority,
  windowsFileIdentitySchema,
  windowsHandleSchema,
  type WindowsNativeAuthority,
} from "./WindowsNativeLoader.js";
import { errorMessage } from "../kernel/errorMessage.js";
import { RetryableClose } from "../kernel/RetryableClose.js";

const runtimeSchema = windowsFileIdentitySchema.extend({
  path: z.string(),
  handle: windowsHandleSchema,
  privateDacl: z.literal(true),
});
const snapshotSchema = z.strictObject({
  sha256: z.string().regex(/^[a-f0-9]{64}$/u),
  source: windowsFileIdentitySchema,
  snapshot: windowsFileIdentitySchema,
});
const fileSchema = windowsFileIdentitySchema.extend({
  handle: windowsHandleSchema,
});
const runtimes = new Map<string, WindowsPrivateRuntime>();
const transientRuntimeAdmissionSchema = z.object({
  code: z.literal("ERR_REA_WINDOWS_NATIVE"),
  win32Code: z.union([z.literal(32), z.literal(33)]),
  runtimeAllocation: z.literal("not-started"),
});
const transientRuntimeCleanupSchema = z.object({
  code: z.literal("ERR_REA_WINDOWS_NATIVE"),
  win32Code: z.union([z.literal(32), z.literal(33)]),
});
const snapshotCancellationSchema = z.object({
  code: z.literal("ERR_REA_WINDOWS_NATIVE"),
  win32Code: z.literal(995),
});

export class WindowsSnapshotCancelledError extends Error {
  constructor(
    readonly reason: unknown,
    cause: unknown,
  ) {
    super("Windows snapshot cancelled", { cause });
    this.name = "WindowsSnapshotCancelledError";
  }
}

/** A staged file must not fall back to an immutable lease or path-based write. */
export class WindowsRuntimeWriteTransientUnavailableError extends RuntimeControlUnavailableError {
  readonly code = "windows-native-control-unavailable";
  readonly control = "runtime-write-transient";

  constructor() {
    super(
      "The Windows native artifact does not support transient private-runtime writes required by this source checkout.",
      {
        remediationAction:
          "Matching package version alone is insufficient for a source checkout. Build the Windows native artifact from this exact source checkout using native/windows/README.md, or use the matching published release's source and artifact together. Repeating this request with the unchanged artifact will not succeed.",
      },
    );
    this.name = "WindowsRuntimeWriteTransientUnavailableError";
  }
}

export const windowsRuntimeWriteTransientFailure = (
  authority: WindowsNativeAuthority,
): WindowsRuntimeWriteTransientUnavailableError | undefined =>
  authority.inspection.runtimeWriteTransient === true
    ? undefined
    : new WindowsRuntimeWriteTransientUnavailableError();

export class WindowsRuntimeKeepFilesUnavailableError extends RuntimeControlUnavailableError {
  readonly code = "windows-native-control-unavailable";
  readonly control = "runtime-keep-files";

  constructor() {
    super(
      "The Windows native artifact does not support releasing a private runtime without deleting its directory.",
      {
        remediationAction:
          "Matching package version alone is insufficient for a source checkout. Build the Windows native artifact from this exact source checkout using native/windows/README.md, or use the matching published release's source and artifact together. Repeating this request with the unchanged artifact will not succeed.",
      },
    );
    this.name = "WindowsRuntimeKeepFilesUnavailableError";
  }
}

const RUNTIME_CLEANUP_ATTEMPTS = 10;
const RUNTIME_CLEANUP_RETRY_DELAY_MS = 100;

export class WindowsPrivateRuntime {
  #pending: Promise<unknown> | undefined;
  #closed = false;
  #closing = false;
  readonly #closeAttempt = new RetryableClose();
  #activeClose: Promise<void> | undefined;
  #keepFilesPromise: Promise<void> | undefined;
  #keepRequested = false;
  #unreleasedFiles: AnalysisCleanupLease[] = [];
  private constructor(
    readonly observation: z.infer<typeof runtimeSchema>,
    private readonly authority: WindowsNativeAuthority,
  ) {}

  static create(parent: string, prefix: string): WindowsPrivateRuntime {
    const authority = requireWindowsNativeAuthority();
    let observed: unknown;
    try {
      observed = authority.call("runtime_create", [parent, prefix]);
    } catch (cause: unknown) {
      if (
        cause instanceof Error &&
        transientRuntimeAdmissionSchema.safeParse(cause).success
      )
        throw new PrivateRuntimeRootUnavailableError(cause.message, {
          cause,
          retryable: true,
        });
      throw cause;
    }
    const observation = runtimeSchema.parse(observed);
    const runtime = new WindowsPrivateRuntime(observation, authority);
    runtimes.set(windowsRuntimeIdentityKey(observation), runtime);
    return runtime;
  }

  mkdir(relativePath: string): void {
    this.#assertOpen();
    this.authority.call("runtime_mkdir", [
      this.observation.handle,
      relativePath,
    ]);
  }

  writeFile(relativePath: string, content: string): void {
    this.#assertOpen();
    this.authority.call("runtime_write", [
      this.observation.handle,
      relativePath,
      Buffer.from(content),
    ]);
  }

  writeTransientFile(relativePath: string, content: string): void {
    this.#assertOpen();
    const failure = windowsRuntimeWriteTransientFailure(this.authority);
    if (failure !== undefined) throw failure;
    this.authority.call("runtime_write_transient", [
      this.observation.handle,
      relativePath,
      Buffer.from(content),
    ]);
  }

  async snapshot(
    sourcePath: string,
    relativePath: string,
    signal?: AbortSignal,
  ): Promise<z.infer<typeof snapshotSchema>> {
    this.#assertOpen();
    const pending = Promise.resolve(
      this.authority.call("runtime_snapshot", [
        this.observation.handle,
        sourcePath,
        relativePath,
      ]),
    );
    this.#pending = pending;
    const cancel = (): void => {
      this.authority.call("runtime_snapshot_cancel", [this.observation.handle]);
    };
    let subscription: Disposable | undefined;
    if (signal?.aborted === true) cancel();
    else if (signal !== undefined)
      subscription = addAbortListener(signal, cancel);
    try {
      return snapshotSchema.parse(await pending);
    } catch (cause: unknown) {
      if (
        signal?.aborted === true &&
        snapshotCancellationSchema.safeParse(cause).success
      )
        throw new WindowsSnapshotCancelledError(signal.reason, cause);
      throw cause;
    } finally {
      subscription?.[Symbol.dispose]();
      if (this.#pending === pending) this.#pending = undefined;
    }
  }

  readFile(relativePath: string, maximumBytes: number): string {
    this.#assertOpen();
    const file = fileSchema.parse(
      this.authority.call("runtime_open", [
        this.observation.handle,
        relativePath,
      ]),
    );
    let text: string | undefined;
    let primary: { readonly cause: unknown } | undefined;
    let closeFailure:
      | { readonly cause: unknown; readonly lease: AnalysisCleanupLease }
      | undefined;
    try {
      if (file.size > maximumBytes)
        throw new ArtifactReaderFailure(
          "limit",
          `Private runtime file exceeds its ${String(maximumBytes)}-byte bound`,
        );
      const chunks: Buffer[] = [];
      for (let offset = 0; offset < file.size;) {
        const value = z
          .instanceof(Buffer)
          .parse(
            this.authority.call("read", [
              file.handle,
              offset,
              Math.min(65_536, file.size - offset),
            ]),
          );
        if (value.length === 0)
          throw new Error(
            "Private runtime file ended before its observed size",
          );
        offset += value.length;
        chunks.push(value);
      }
      text = Buffer.concat(chunks).toString("utf8");
    } catch (cause: unknown) {
      primary = { cause };
    } finally {
      try {
        this.authority.call("close", [file.handle]);
      } catch (cause: unknown) {
        const lease = new AnalysisCleanupLease(async () => {
          this.authority.call("close", [file.handle]);
        }, [file.requestedPath]);
        this.#unreleasedFiles.push(lease);
        closeFailure = { cause, lease };
      }
    }
    if (closeFailure !== undefined)
      throw ArtifactReaderFailure.withCleanup(
        primary === undefined ? closeFailure.cause : primary.cause,
        {
          reason: errorMessage(closeFailure.cause),
          resources: [file.requestedPath],
        },
        undefined,
        [closeFailure.lease],
      );
    if (primary !== undefined) throw primary.cause;
    if (text === undefined)
      throw new Error("Private runtime read completed without text");
    return text;
  }

  close(): Promise<void> {
    if (this.#keepRequested) return this.keepFiles();
    this.#closing = true;
    const attempt = this.#closeAttempt.run(() => this.#remove());
    this.#activeClose = attempt;
    void attempt.catch(() => {
      if (this.#activeClose === attempt) this.#activeClose = undefined;
    });
    return attempt;
  }

  /**
   * Release native handles and drop this runtime from the owner map without
   * deleting the directory. A later close is a no-op.
   */
  keepFiles(): Promise<void> {
    if (!this.#keepRequested && this.#activeClose !== undefined)
      return this.#activeClose;
    this.#keepRequested = true;
    this.#closing = true;
    this.#keepFilesPromise ??= this.#keepFiles().catch((cause: unknown) => {
      this.#keepFilesPromise = undefined;
      throw cause;
    });
    return this.#keepFilesPromise;
  }

  #assertOpen(): void {
    if (this.#closing)
      throw new Error(
        "Windows private runtime cleanup is in progress or complete",
      );
  }

  async #remove(): Promise<void> {
    if (this.#closed) return;
    if (this.#pending !== undefined)
      this.authority.call("runtime_snapshot_cancel", [this.observation.handle]);
    await this.#pending?.catch(() => undefined);
    await this.#closeRuntime();
    this.#closed = true;
    runtimes.delete(windowsRuntimeIdentityKey(this.observation));
  }

  async #keepFiles(): Promise<void> {
    if (this.#closed) return;
    if (this.authority.inspection.runtimeKeepFiles !== true)
      throw new WindowsRuntimeKeepFilesUnavailableError();
    if (this.#pending !== undefined)
      this.authority.call("runtime_snapshot_cancel", [this.observation.handle]);
    await this.#pending?.catch(() => undefined);
    await this.#releaseAdmittedFiles();
    this.authority.call("runtime_keep_files", [this.observation.handle]);
    this.#closed = true;
    runtimes.delete(windowsRuntimeIdentityKey(this.observation));
  }

  async #releaseAdmittedFiles(): Promise<void> {
    const pending = this.#unreleasedFiles.splice(0);
    let failure: unknown;
    for (const lease of pending) {
      try {
        await lease.release();
      } catch (cause: unknown) {
        this.#unreleasedFiles.push(lease);
        failure ??= cause;
      }
    }
    if (failure !== undefined) throw failure;
  }

  async #closeRuntime(): Promise<void> {
    for (let attempt = 1; ; attempt++) {
      try {
        await this.#releaseAdmittedFiles();
        this.authority.call("runtime_close", [this.observation.handle]);
        return;
      } catch (cause: unknown) {
        if (
          attempt >= RUNTIME_CLEANUP_ATTEMPTS ||
          !transientRuntimeCleanupSchema.safeParse(cause).success
        )
          throw cause;
        await delay(RUNTIME_CLEANUP_RETRY_DELAY_MS);
      }
    }
  }
}

const windowsRuntimeIdentityKey = (identity: {
  readonly volumeSerial: string;
  readonly fileId: string;
}): string => `${identity.volumeSerial}:${identity.fileId}`;

export const windowsPrivateRuntime = (
  rootPath: string,
): WindowsPrivateRuntime => {
  const matches = [...runtimes.values()].filter(
    (runtime) =>
      runtime.observation.finalPath === rootPath ||
      runtime.observation.path === rootPath,
  );
  const runtime = matches[0];
  if (matches.length !== 1 || runtime === undefined)
    throw new Error(`No native private runtime owns ${rootPath}`);
  return runtime;
};

export const readWindowsPrivateRuntimeFile = (
  path: string,
  maximumBytes: number,
): string => {
  const parent = win32.dirname(path);
  return windowsPrivateRuntime(parent).readFile(
    win32.basename(path),
    maximumBytes,
  );
};
