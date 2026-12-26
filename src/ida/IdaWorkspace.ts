import {
  fileStatStamp,
  sameFileStatStamp,
  type FileStatStamp,
} from "../filesystem/FileStatStamp.js";
import { createHash, randomUUID } from "node:crypto";
import fs, { type BigIntStats } from "node:fs";

import { HOST_PLATFORM } from "../platform/HostPlatform.js";
import { lstat, open, realpath, stat, type FileHandle } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, normalize } from "node:path";
import {
  absoluteCallerPath,
  isQualifiedCallerPath,
} from "../filesystem/callerPath.js";
import { writeFileHandleChunk } from "../filesystem/writeFileHandleChunk.js";
import { isPathWithinRoot } from "../domain/localPath.js";
import type { BinaryTarget } from "../domain/binaryTargetTypes.js";
import { AnalysisProtocolError } from "../domain/analysisErrorCore.js";
import { ConfigurationError } from "../domain/configurationErrors.js";
import { AnalysisError } from "../domain/analysisErrorBase.js";
import { PrivateRuntimeRoot } from "../process/PrivateRuntimeRoot.js";
import {
  ArtifactResourceScope,
  assertArtifactReadActive,
  withArtifactFileHandle,
} from "../resources/index.js";
import { errorMessage } from "../kernel/errorMessage.js";

export const idaFileDigest = async (path: string): Promise<string> => {
  const hash = createHash("sha256");
  for await (const chunk of fs.createReadStream(path)) hash.update(chunk);
  return hash.digest("hex");
};

export const sameIdaHostPath = (left: string, right: string): boolean =>
  HOST_PLATFORM.platform === "win32"
    ? normalize(left).toLowerCase() === normalize(right).toLowerCase()
    : isAbsolute(left) === isAbsolute(right) &&
      absoluteCallerPath(left) === absoluteCallerPath(right);

export const resolveIdaWorkspaceParent = async (
  root = tmpdir(),
): Promise<string> => {
  await stat(root);
  return realpath(root);
};

const COPY_BUFFER_BYTES = 64 * 1024;

const isRegularInputFile = (observed: BigIntStats): boolean =>
  observed.isFile() && !observed.isSymbolicLink();

export class IdaWorkspace {
  readonly sessionId = `rea-${randomUUID()}`;
  #inputSha256: string | undefined;
  #inputStat: FileStatStamp | undefined;
  readonly #files = new ArtifactResourceScope();
  private constructor(
    private readonly runtime: PrivateRuntimeRoot,
    readonly inputPath: string,
    private readonly target: BinaryTarget,
  ) {}

  get directory(): string {
    return this.runtime.path;
  }

  containsPath(path: string): boolean {
    return (
      isQualifiedCallerPath(path) && isPathWithinRoot(this.directory, path)
    );
  }

  async canSaveDatabaseAt(path: string): Promise<boolean> {
    if (!this.containsPath(path)) return false;
    const parent = await realpath(dirname(path)).catch(() => undefined);
    if (parent === undefined || !this.containsPath(parent)) return false;
    try {
      const destination = await lstat(path, { bigint: true });
      return isRegularInputFile(destination) && destination.nlink === 1n;
    } catch (cause: unknown) {
      return (
        cause instanceof Error && "code" in cause && cause.code === "ENOENT"
      );
    }
  }

  get inputSha256(): string | undefined {
    return this.#inputSha256;
  }

  static async allocate(
    target: BinaryTarget,
    root = tmpdir(),
  ): Promise<IdaWorkspace> {
    let runtime: PrivateRuntimeRoot;
    try {
      runtime = await PrivateRuntimeRoot.create({
        parent: await resolveIdaWorkspaceParent(root),
        prefix: "rea-ida-",
      });
    } catch (cause: unknown) {
      if (cause instanceof AnalysisError) throw cause;
      throw new ConfigurationError(
        "IDA workspaceRoot is not a usable private workspace parent.",
        {
          cause,
          settings: [
            {
              setting: "workspaceRoot",
              constraint: `Select an existing writable and searchable directory: ${errorMessage(cause)}`,
            },
          ],
          diagnostics: { workspace_root: root },
        },
      );
    }
    const inputPath = join(runtime.path, basename(target.path));
    return new IdaWorkspace(runtime, inputPath, target);
  }

  copyInput(signal?: AbortSignal): Promise<void> {
    return this.#files.run(async () => {
      assertArtifactReadActive(signal);
      const source = await open(this.target.path, "r");
      await withArtifactFileHandle(
        this.target.path,
        source,
        this.#files,
        signal,
        async (source) => {
          assertArtifactReadActive(signal);
          const input = await open(this.inputPath, "wx");
          await withArtifactFileHandle(
            this.inputPath,
            input,
            this.#files,
            signal,
            (input) => this.#copyBytes(source, input, signal),
          );
        },
      );
    });
  }

  async #copyBytes(
    source: FileHandle,
    input: FileHandle,
    signal: AbortSignal | undefined,
  ): Promise<void> {
    const slice =
      this.target.format === "mach-o-universal"
        ? this.target.universalSlice
        : undefined;
    const sourceHash = createHash("sha256");
    const inputHash = createHash("sha256");
    const chunk = Buffer.allocUnsafe(COPY_BUFFER_BYTES);
    let position = 0;
    for (;;) {
      assertArtifactReadActive(signal);
      const observed = await source.read(chunk, 0, chunk.length, position);
      if (observed.bytesRead === 0) break;
      assertArtifactReadActive(signal);
      const bytes = chunk.subarray(0, observed.bytesRead);
      sourceHash.update(bytes);
      const start =
        slice === undefined ? position : Math.max(position, slice.offset);
      const end =
        slice === undefined
          ? position + bytes.length
          : Math.min(position + bytes.length, slice.offset + slice.size);
      if (end > start) {
        const admitted = bytes.subarray(start - position, end - position);
        inputHash.update(admitted);
        await writeFileHandleChunk(
          input,
          admitted,
          () =>
            new AnalysisProtocolError("IDA input copy write made no progress"),
          () => assertArtifactReadActive(signal),
        );
        assertArtifactReadActive(signal);
      }
      position += observed.bytesRead;
    }
    if (sourceHash.digest("hex") !== this.target.sha256)
      throw new AnalysisProtocolError(
        "IDA target changed between admission and the private input copy; reopen the target.",
      );
    const observed = await input.stat({ bigint: true });
    this.#inputSha256 = inputHash.digest("hex");
    this.#inputStat = fileStatStamp(observed);
  }

  async verifyInputUnchanged(): Promise<boolean> {
    if (this.#inputSha256 === undefined) return false;
    const before = await lstat(this.inputPath, { bigint: true }).catch(
      () => undefined,
    );
    const expected = this.#inputStat;
    if (
      expected !== undefined &&
      before !== undefined &&
      isRegularInputFile(before) &&
      sameFileStatStamp(expected, before)
    )
      return true;
    if ((await idaFileDigest(this.inputPath)) !== this.#inputSha256)
      return false;
    if (before !== undefined && isRegularInputFile(before)) {
      const after = await lstat(this.inputPath, { bigint: true }).catch(
        () => undefined,
      );
      if (
        after !== undefined &&
        isRegularInputFile(after) &&
        sameFileStatStamp(before, after)
      )
        this.#inputStat = fileStatStamp(after);
    }
    return true;
  }

  async retain(): Promise<void> {
    await this.#files.close();
    await this.runtime.keepFiles();
  }

  async remove(): Promise<void> {
    await this.#files.close();
    await this.runtime.close();
  }
}
