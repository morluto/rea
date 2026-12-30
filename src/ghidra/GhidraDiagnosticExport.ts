import { writeSync } from "node:fs";
import { mkdtemp, open, rm } from "node:fs/promises";
import { join } from "node:path";
import { reportedSystemCode } from "../kernel/reportedSystemCode.js";
import { OwnedFileHandle } from "../filesystem/OwnedFileHandle.js";
import {
  AnalysisCleanupLease,
  ArtifactResourceScope,
  writeTextFile,
} from "../resources/index.js";

class RedactedFile {
  readonly #token: Buffer;
  #tail = Buffer.alloc(0);
  private constructor(
    private readonly handle: OwnedFileHandle,
    token: string,
    private readonly resources: ArtifactResourceScope,
    private readonly path: string,
  ) {
    this.#token = Buffer.from(token);
  }
  static async create(
    path: string,
    token: string,
    resources: ArtifactResourceScope,
  ): Promise<RedactedFile> {
    return new RedactedFile(
      new OwnedFileHandle(await open(path, "wx", 0o600)),
      token,
      resources,
      path,
    );
  }
  #write(bytes: Buffer): void {
    let offset = 0;
    while (offset < bytes.length)
      offset += writeSync(this.handle.handle.fd, bytes, offset);
  }
  write(chunk: Buffer): void {
    let input = Buffer.concat([this.#tail, chunk]);
    let safe = Math.max(0, input.length - this.#token.length + 1);
    while (safe > 0) {
      const match = input.indexOf(this.#token);
      if (match < 0 || match >= safe) break;
      this.#write(input.subarray(0, match));
      this.#write(Buffer.from("[REDACTED]"));
      input = input.subarray(match + this.#token.length);
      safe = Math.max(0, input.length - this.#token.length + 1);
    }
    this.#write(input.subarray(0, safe));
    this.#tail = Buffer.from(input.subarray(safe));
  }
  async close(complete: boolean, rollbackDirectory?: string): Promise<void> {
    let writeFailure: { readonly cause: unknown } | undefined;
    try {
      let tail = this.#tail;
      if (!complete) {
        for (
          let n = Math.min(tail.length, this.#token.length - 1);
          n > 0;
          n--
        ) {
          if (
            tail.subarray(tail.length - n).equals(this.#token.subarray(0, n))
          ) {
            tail = Buffer.concat([
              tail.subarray(0, tail.length - n),
              Buffer.from("[REDACTED]"),
            ]);
            break;
          }
        }
      }
      this.#write(tail);
    } catch (cause) {
      writeFailure = { cause };
    }
    let handleClosed = false;
    const outputResource = `Ghidra diagnostic output ${this.path}`;
    const directoryResource =
      rollbackDirectory === undefined
        ? undefined
        : `Ghidra diagnostic export directory ${rollbackDirectory}`;
    const lease = new AnalysisCleanupLease(
      async () => {
        if (!handleClosed) {
          await this.handle.close();
          handleClosed = true;
        }
        if (rollbackDirectory !== undefined)
          await rm(rollbackDirectory, { recursive: true, force: true });
      },
      {
        get cleanupResources() {
          return [
            ...(handleClosed ? [] : [outputResource]),
            ...(directoryResource === undefined ? [] : [directoryResource]),
          ];
        },
      },
    );
    const closed = await this.resources.release({
      kind: "lease",
      resource: outputResource,
      lease,
    });
    if (closed.kind === "failed") {
      if (writeFailure !== undefined)
        throw new AggregateError(
          [writeFailure.cause, closed.cause],
          `Diagnostic output write failed: ${String(writeFailure.cause)}; close failed: ${String(closed.cause)}`,
        );
      throw closed.cause;
    }
    if (writeFailure !== undefined) throw writeFailure.cause;
  }
}

type FileStatus =
  | { readonly status: "complete" | "incomplete" | "captured" | "unavailable" }
  | { readonly status: "error"; readonly reason: string };

type ExportIdentity = {
  readonly run_id: string;
  readonly target_sha256: string;
  readonly profile_digest: string;
};

type LaunchStream = "stdout" | "stderr";
type LogName = "ghidra" | "script";

export class GhidraDiagnosticExport {
  readonly #token: string;
  readonly #streams: Record<LaunchStream, RedactedFile>;
  readonly #errors: Partial<Record<LaunchStream, string>> = {};
  #finalizing = false;

  private constructor(
    readonly path: string,
    private readonly identity: ExportIdentity,
    private readonly resources: ArtifactResourceScope,
    output: { token: string; streams: Record<LaunchStream, RedactedFile> },
  ) {
    this.#token = output.token;
    this.#streams = output.streams;
  }

  static async create(
    root: string,
    token: string,
    identity: ExportIdentity,
    resources: ArtifactResourceScope,
  ): Promise<GhidraDiagnosticExport> {
    const path = await mkdtemp(join(root, "rea-ghidra-"));
    let stdout: RedactedFile | undefined;
    try {
      stdout = await RedactedFile.create(
        join(path, "stdout.log"),
        token,
        resources,
      );
      const stderr = await RedactedFile.create(
        join(path, "stderr.log"),
        token,
        resources,
      );
      return new GhidraDiagnosticExport(path, identity, resources, {
        token,
        streams: { stdout, stderr },
      });
    } catch (cause) {
      try {
        if (stdout !== undefined) await stdout.close(false, path);
        else
          await resources.release({
            kind: "lease",
            resource: `Ghidra diagnostic export directory ${path}`,
            lease: {
              release: () => rm(path, { recursive: true, force: true }),
            },
          });
      } catch {}
      throw cause;
    }
  }
  write(stream: LaunchStream, chunk: Buffer): void {
    if (this.#finalizing || this.#errors[stream] !== undefined) return;
    try {
      this.#streams[stream].write(chunk);
    } catch (cause) {
      this.#errors[stream] = String(cause);
    }
  }
  async finish(
    paths: { ghidraLogPath: string; scriptLogPath: string } | undefined,
    complete: boolean,
  ): Promise<void> {
    this.#finalizing = true;
    const files = {
      stdout: await this.#closeStream("stdout", complete),
      stderr: await this.#closeStream("stderr", complete),
      ghidra: await this.#copyLog("ghidra", paths?.ghidraLogPath),
      script: await this.#copyLog("script", paths?.scriptLogPath),
    };
    const manifest = {
      ...this.identity,
      files,
      log_source_completeness: "unknown",
    };
    const path = join(this.path, "manifest.json");
    const publication = new ArtifactResourceScope();
    const written = await writeTextFile(
      JSON.stringify(manifest, null, 2),
      path,
      false,
      publication,
    );
    if (publication.hasPending)
      this.resources.forCloseOwners().retain(publication, path);
    if (!written.ok)
      throw new Error(
        written.error.published === undefined
          ? `Could not save Ghidra diagnostic manifest: ${written.error.reason}`
          : "Ghidra diagnostic manifest was saved but staging cleanup failed",
        { cause: written.error },
      );
    if (Object.values(files).some((file) => file.status === "error"))
      throw new Error("Ghidra diagnostic export failed; see manifest.json");
  }

  async #closeStream(
    stream: LaunchStream,
    complete: boolean,
  ): Promise<FileStatus> {
    let reason = this.#errors[stream];
    try {
      await this.#streams[stream].close(complete && reason === undefined);
    } catch (cause) {
      reason =
        reason === undefined
          ? String(cause)
          : `${reason}; close: ${String(cause)}`;
    }
    return reason === undefined
      ? { status: complete ? "complete" : "incomplete" }
      : { status: "error", reason };
  }

  async #copyLog(
    name: LogName,
    source: string | undefined,
  ): Promise<FileStatus> {
    if (source === undefined) return { status: "unavailable" };
    let input: OwnedFileHandle;
    try {
      input = new OwnedFileHandle(await open(source, "r"));
    } catch (cause) {
      return reportedSystemCode(cause) === "ENOENT"
        ? { status: "unavailable" }
        : { status: "error", reason: String(cause) };
    }
    let output: RedactedFile | undefined;
    let failure: string | undefined;
    try {
      output = await RedactedFile.create(
        join(this.path, `${name}.log`),
        this.#token,
        this.resources,
      );
      const chunk = Buffer.allocUnsafe(64 * 1024);
      for (;;) {
        const { bytesRead } = await input.handle.read(
          chunk,
          0,
          chunk.length,
          null,
        );
        if (bytesRead === 0) break;
        output.write(chunk.subarray(0, bytesRead));
      }
    } catch (cause) {
      failure = String(cause);
    }
    try {
      await output?.close(failure === undefined);
    } catch (cause) {
      failure =
        failure === undefined
          ? String(cause)
          : `${failure}; output close: ${String(cause)}`;
    }
    const cleanup = await this.resources.release({
      kind: "lease",
      resource: `Ghidra diagnostic source log ${source}`,
      lease: { release: () => input.close() },
    });
    if (cleanup.kind === "failed") {
      failure =
        failure === undefined
          ? String(cleanup.cause)
          : `${failure}; source close: ${String(cleanup.cause)}`;
    }
    return failure === undefined
      ? { status: "captured" }
      : { status: "error", reason: failure };
  }
}
