import { sha256Hex } from "../kernel/sha256Hex.js";
import { Budget } from "../domain/budget.js";
import { BinaryReader } from "../domain/binaryContainer.js";
import { decodeLimit } from "../domain/parseFailure.js";
import { parseLimitConstraint } from "../domain/parseFailureAnalysisError.js";
import type { Stats } from "node:fs";
import { chmod, lstat } from "node:fs/promises";
import { extname, isAbsolute, join } from "node:path";
import { Readable } from "node:stream";
import { getHeapStatistics } from "node:v8";
import {
  ArtifactReaderFailure,
  ArtifactResourceScope,
  type ArtifactResourceOwner,
  ArtifactPathRegistry,
  digestReadableToCompletion,
  DirectoryArtifactReader,
  normalizeArtifactPath,
  projectSelectedArtifactFileFailure,
  type RequestField,
  SafeOutputTree,
  translateArtifactFailure,
  ZipArtifactReader,
} from "../resources/index.js";
import { fixedAllowanceOptions } from "../domain/fixedAllowanceRemediation.js";
import { hasJvmClassHeader } from "../domain/apple/jvmClassFile.js";
import {
  AnalysisArtifactChangedError,
  cancelledBy,
  AnalysisInputError,
  AnalysisOutputError,
  unsupportedTarget,
  unrecognizedTarget,
} from "../domain/analysisErrorCore.js";
import type {
  JvmDecompilationResult,
  JvmOperation,
} from "../domain/jvm/jvmAnalysis.js";
import { hasZipSignature } from "../domain/zipPackageFormat.js";
import { OwnedFileHandle } from "../filesystem/OwnedFileHandle.js";
import {
  openRegularFile,
  RegularFileAdmissionFailure,
  sameRegularFileState,
} from "../filesystem/RegularFile.js";

const OPERATION = "decompile_jvm_artifact";
export const JVM_METADATA_BYTES = Math.floor(
  getHeapStatistics().heap_size_limit / 32,
);

export const checkJvmCancellation = (
  signal?: AbortSignal,
  operation: JvmOperation = OPERATION,
): void => {
  if (signal?.aborted) throw cancelledBy(operation, signal);
};
export const jvmInputFailure = (
  field: RequestField,
  message: string,
  cause?: unknown,
): AnalysisInputError =>
  new AnalysisInputError(OPERATION, { cause }, [
    {
      path: typeof field === "string" ? [field] : field,
      reason: "invalid_value",
      message,
    },
  ]);

export class JvmMetadataBudget {
  readonly #budget = new Budget(JVM_METADATA_BYTES);
  add(...values: readonly string[]): void {
    const amount =
      512 + values.reduce((sum, value) => sum + value.length * 6, 0);
    this.#budget.charge(amount, () =>
      parseLimitConstraint(
        OPERATION,
        "memory",
        decodeLimit(
          "JVM inventory",
          "JVM inventory exceeds its heap-derived metadata budget",
          {
            name: "metadata_bytes",
            maximum: this.#budget.maximum,
            required: this.#budget.used + amount,
          },
        ),
        fixedAllowanceOptions(
          "The JVM inventory metadata budget at REA startup",
          "bytes",
          {
            limit: JVM_METADATA_BYTES,
            unit: "bytes",
            narrowing:
              "The allowance is 1/32 of the V8 heap at startup. Set NODE_OPTIONS=--max-old-space-size=<MiB> to a larger Node.js heap and restart REA to raise it, or select a smaller complete artifact. Do not truncate required input bytes.",
          },
        ),
      ),
    );
  }
}

type FileIdentity = JvmDecompilationResult["target"];
export type JvmSnapshot = {
  readonly hasDexEntries: boolean;
  readonly original: FileIdentity;
  readonly originalState: Stats;
  readonly snapshot: FileIdentity;
};

const withRegularFile = async <T>(
  scope: ArtifactResourceScope,
  path: string,
  signal: AbortSignal | undefined,
  consume: (handle: OwnedFileHandle) => Promise<T>,
): Promise<T> => {
  let owner: OwnedFileHandle;
  try {
    const source = await openRegularFile(path, { symlinks: "reject", signal });
    owner = new OwnedFileHandle(source.handle);
  } catch (cause: unknown) {
    if (cause instanceof RegularFileAdmissionFailure) {
      const released = await scope.release({
        kind: "file-handle",
        resource: path,
        handle: cause.owner,
      });
      if (released.kind === "failed")
        throw ArtifactReaderFailure.withCleanup(
          cause,
          ArtifactReaderFailure.cleanupObservation(released.cause, path),
        );
    }
    throw cause;
  }
  return useResource(
    scope,
    { kind: "file-handle", resource: path, handle: owner },
    () => consume(owner),
  );
};

export const fingerprintJvmFile = async (
  scope: ArtifactResourceScope,
  path: string,
  signal?: AbortSignal,
) =>
  withRegularFile(scope, path, signal, async (owner) => {
    const before = await owner.handle.stat();
    const header = Buffer.alloc(10);
    let used = 0;
    const result = await digestReadableToCompletion(
      owner.handle.createReadStream({ autoClose: false }),
      signal,
      undefined,
      (chunk) => {
        if (used < header.length) used += chunk.copy(header, used);
      },
    );
    checkJvmCancellation(signal);
    if (
      result.bytes !== before.size ||
      !sameRegularFileState(before, await owner.handle.stat()) ||
      !sameRegularFileState(before, await lstat(path))
    )
      throw new AnalysisArtifactChangedError(
        OPERATION,
        path,
        `File identity or content changed while reading: ${path}`,
      );
    return {
      path,
      sha256: result.sha256,
      bytes: result.bytes,
      prefix: header.subarray(0, used),
      state: before,
    };
  });

const validateArchive = async (
  scope: ArtifactResourceScope,
  path: string,
  originalPath: string,
  signal?: AbortSignal,
): Promise<boolean> => {
  const reader = new ZipArtifactReader(path, "zip", JVM_METADATA_BYTES);
  return useResource(
    scope,
    { kind: "reader", resource: path, reader },
    async () => {
      const paths = new ArtifactPathRegistry();
      const budget = new JvmMetadataBudget();
      let hasClassEntries = false;
      let hasDexEntries = false;
      for await (const entry of reader.entries(signal)) {
        budget.add(entry.path);
        paths.add(normalizeArtifactPath(entry.path), entry.kind);
        if (entry.kind === "symlink" || entry.encrypted)
          throw unsupportedTarget(
            OPERATION,
            originalPath,
            "zip",
            `JVM archive contains an unsupported symlink or encrypted entry: ${entry.path}`,
          );
        if (entry.kind === "file") {
          hasClassEntries ||= entry.path.endsWith(".class");
          hasDexEntries ||= entry.path.endsWith(".dex");
          const digest = await digestReadableToCompletion(
            await reader.open(entry, signal),
            signal,
          );
          checkJvmCancellation(signal);
          if (digest.bytes !== entry.declaredSize)
            throw new ArtifactReaderFailure(
              "integrity",
              `Archive entry size changed: ${entry.path}`,
              { integrityCheck: "read-coverage" },
            );
        }
      }
      if (hasDexEntries && !hasClassEntries)
        throw unsupportedTarget(
          OPERATION,
          originalPath,
          "zip",
          "The archive lists .dex entries and no direct .class entries. Use the Android tools with JADX for DEX, or select a nested JAR first.",
        );
      return hasDexEntries;
    },
    originalPath,
  );
};

export const snapshotJvmFile = async (
  scope: ArtifactResourceScope,
  tree: SafeOutputTree,
  selection: { path: string; dependencyIndex?: number },
  signal?: AbortSignal,
): Promise<JvmSnapshot> => {
  const { path, dependencyIndex } = selection;
  const dependency = dependencyIndex !== undefined;
  const field: RequestField = dependency
    ? ["classpath", dependencyIndex]
    : "path";
  const name = dependency ? `dependency-${String(dependencyIndex)}` : "target";
  if (!isAbsolute(path))
    throw jvmInputFailure(
      field,
      `Select an absolute regular JVM file: ${path}`,
    );
  const extension = extname(path).toLowerCase();
  if (
    !(dependency ? [".jar", ".class"] : [".jar", ".zip", ".class"]).includes(
      extension,
    )
  )
    throw unsupportedTarget(
      OPERATION,
      path,
      "jvm",
      dependency
        ? "Classpath entries must be JAR or class files"
        : "Select a .class, .jar, or .zip file. For DEX bytecode use the Android tools with JADX.",
    );
  const original = await fingerprintJvmFile(scope, path, signal).catch(
    (cause: unknown) => {
      throw (
        projectSelectedArtifactFileFailure(
          cause,
          OPERATION,
          path,
          dependency ? "JVM dependency" : "JVM artifact",
          field,
        ) ?? cause
      );
    },
  );
  const classHeader =
    original.prefix.length >= 10 &&
    hasJvmClassHeader(original.prefix) &&
    new BinaryReader(original.prefix, false, "JVM class").u16(8) > 0;
  if (extension === ".class" ? !classHeader : !hasZipSignature(original.prefix))
    throw unrecognizedTarget(
      OPERATION,
      path,
      extension === ".class" ? "jvm-class" : "zip",
      "The file header does not match the selected JVM format",
    );
  const relativePath = `${name}${extension}`;
  await withRegularFile(scope, path, signal, async (owner) => {
    if (!sameRegularFileState(original.state, await owner.handle.stat()))
      throw new AnalysisArtifactChangedError(
        OPERATION,
        path,
        "Input changed before snapshot",
      );
    await tree.write(
      relativePath,
      owner.handle.createReadStream({ autoClose: false }),
      original,
      signal,
    );
    if (
      !sameRegularFileState(original.state, await owner.handle.stat()) ||
      !sameRegularFileState(original.state, await lstat(path))
    )
      throw new AnalysisArtifactChangedError(
        OPERATION,
        path,
        "Input changed while snapshotting",
      );
  });
  const snapshotPath = join(tree.outputRoot, relativePath);
  await chmod(snapshotPath, 0o400);
  const hasDexEntries =
    extension !== ".class" &&
    (await validateArchive(scope, snapshotPath, path, signal));
  return {
    hasDexEntries,
    original: { path, sha256: original.sha256, bytes: original.bytes },
    originalState: original.state,
    snapshot: {
      path: snapshotPath,
      sha256: original.sha256,
      bytes: original.bytes,
    },
  };
};

export const verifyJvmSnapshots = async (
  scope: ArtifactResourceScope,
  files: readonly JvmSnapshot[],
  signal?: AbortSignal,
): Promise<void> => {
  for (const file of files) {
    const original = await fingerprintJvmFile(
      scope,
      file.original.path,
      signal,
    );
    const snapshot = await fingerprintJvmFile(
      scope,
      file.snapshot.path,
      signal,
    );
    if (
      !sameRegularFileState(file.originalState, original.state) ||
      original.sha256 !== file.original.sha256 ||
      snapshot.sha256 !== file.snapshot.sha256
    )
      throw new AnalysisArtifactChangedError(
        OPERATION,
        file.original.path,
        "Original input or immutable snapshot changed during decompilation",
      );
  }
};

export const publishJvmSources = async (
  scope: ArtifactResourceScope,
  staging: { path: string; format: "zip" | "directory" },
  tree: SafeOutputTree,
  signal?: AbortSignal,
): Promise<JvmDecompilationResult["sources"]> => {
  const archive =
    staging.format === "zip"
      ? await fingerprintJvmFile(scope, staging.path, signal)
      : undefined;
  const reader =
    staging.format === "zip"
      ? new ZipArtifactReader(staging.path, "zip", JVM_METADATA_BYTES)
      : new DirectoryArtifactReader(staging.path);
  const sources: JvmDecompilationResult["sources"] = [];
  const budget = new JvmMetadataBudget();
  const paths = new ArtifactPathRegistry();
  await useResource(
    scope,
    { kind: "reader", resource: staging.path, reader },
    async () => {
      for await (const entry of reader.entries(signal)) {
        budget.add(entry.path, tree.outputRoot);
        const normalized = normalizeArtifactPath(entry.path);
        if (normalized !== entry.path.replace(/\/$/u, ""))
          throw new AnalysisOutputError(
            OPERATION,
            `Vineflower output path changes during normalization: ${entry.path}`,
          );
        paths.add(normalized, entry.kind);
        if (entry.kind !== "file" && entry.kind !== "directory")
          throw new AnalysisOutputError(
            OPERATION,
            `Vineflower produced a symlink or special entry: ${entry.path}`,
          );
        if (entry.encrypted)
          throw new AnalysisOutputError(
            OPERATION,
            `Vineflower produced an encrypted entry: ${entry.path}`,
          );
        if (entry.kind === "file" && entry.path.endsWith(".java")) {
          const digest = await digestReadableToCompletion(
            await reader.open(entry, signal),
            signal,
          );
          checkJvmCancellation(signal);
          const file = await tree.write(
            `sources/${entry.path}`,
            await reader.open(entry, signal),
            digest,
            signal,
          );
          sources.push({
            path: join(tree.outputRoot, file.relativePath),
            relative_path: file.relativePath,
            sha256: file.sha256,
            bytes: file.bytesWritten,
          });
        }
      }
    },
  );
  if (archive !== undefined) {
    const after = await fingerprintJvmFile(scope, staging.path, signal);
    if (
      after.sha256 !== archive.sha256 ||
      !sameRegularFileState(archive.state, after.state)
    )
      throw new AnalysisOutputError(
        OPERATION,
        "Vineflower output archive changed during publication",
      );
  }
  return sources.sort((a, b) =>
    a.relative_path.localeCompare(b.relative_path, "en"),
  );
};

export const writeJvmManifest = async (
  tree: SafeOutputTree,
  details: Omit<JvmDecompilationResult, "manifest">,
  signal?: AbortSignal,
): Promise<FileIdentity> => {
  const budget = new JvmMetadataBudget();
  budget.add(
    details.diagnostics.stdout,
    details.diagnostics.stderr,
    details.target.path,
    details.client.command,
  );
  for (const file of [...details.sources, ...details.dependencies])
    budget.add(
      file.path,
      "relative_path" in file ? String(file.relative_path) : "",
    );
  const bytes = Buffer.from(`${JSON.stringify(details, null, 2)}\n`);
  const sha256 = sha256Hex(bytes);
  const file = await tree.write(
    "manifest.json",
    Readable.from([bytes]),
    { sha256, bytes: bytes.length },
    signal,
  );
  return {
    path: join(tree.outputRoot, file.relativePath),
    sha256,
    bytes: file.bytesWritten,
  };
};

const useResource = async <T>(
  scope: ArtifactResourceScope,
  owner: ArtifactResourceOwner,
  consume: () => Promise<T>,
  selectedPath = owner.resource,
): Promise<T> => {
  let outcome: { ok: true; value: T } | { ok: false; cause: unknown };
  try {
    outcome = { ok: true, value: await consume() };
  } catch (cause: unknown) {
    outcome = { ok: false, cause };
  }
  const released = await scope.release(owner);
  if (released.kind === "failed")
    outcome = {
      ok: false,
      cause: ArtifactReaderFailure.withCleanup(
        outcome.ok ? released.cause : outcome.cause,
        ArtifactReaderFailure.cleanupObservation(
          released.cause,
          owner.resource,
        ),
      ),
    };
  if (outcome.ok) return outcome.value;
  const { cause } = outcome;
  if (
    owner.kind === "reader" &&
    cause instanceof ArtifactReaderFailure &&
    cause.reason !== "cancelled"
  )
    throw translateArtifactFailure(OPERATION, selectedPath, cause);
  throw cause;
};
