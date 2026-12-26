import { createHash } from "node:crypto";
import type { BigIntStats } from "node:fs";
import { lstat, type FileHandle } from "node:fs/promises";
import { isAbsolute, relative, sep } from "node:path";

import {
  NonRegularFileReadError,
  isSelectedRegularFileError,
  sameRegularFileState,
} from "../../filesystem/RegularFile.js";
import {
  ArtifactReaderFailure,
  sameArtifactSourceIdentity,
  type ArtifactEntry,
  assertArtifactReadActive,
  mapArtifactFileFailure,
  withArtifactRegularFile,
  type ArtifactResourceScope,
  readArtifactFileChunks,
} from "../../resources/index.js";
import type { ArtifactIntegrityCheck } from "../../domain/artifactOperationError.js";
import {
  MACHO_FORMAT,
  hasMachoMagic,
} from "../../domain/apple/machoContainer.js";
import { readMachoImage } from "../../domain/apple/machoLoadCommandReader.js";
import { readFileHandleRange } from "../../filesystem/readFileHandleRange.js";
import { readArtifactFileBytes } from "../ArtifactFileRange.js";

export class DylibFileAccess {
  constructor(
    private readonly resources: ArtifactResourceScope,
    private readonly root: string,
    private readonly signal?: AbortSignal,
  ) {}

  readMachoIfMagic(entry: ArtifactEntry): Promise<
    | {
        readonly facts: Awaited<ReturnType<typeof readMachoImage>>;
        readonly identity: BigIntStats;
      }
    | undefined
  > {
    return this.#read(entry.adapterKey, async (file, initial) => {
      if (!sameArtifactSourceIdentity(entry.sourceIdentity, initial))
        throw changed(entry.adapterKey);
      const size = safeMachoSize(entry.adapterKey, initial.size);
      const magic = await readArtifactFileBytes(
        MACHO_FORMAT,
        file,
        0,
        Math.min(4, size),
        size,
        () => assertArtifactReadActive(this.signal),
      );
      if (!hasMachoMagic(magic)) return undefined;
      return this.#image(entry.adapterKey, file, initial, magic);
    });
  }

  image(path: string) {
    return this.#read(path, (file, identity) =>
      this.#image(path, file, identity),
    );
  }

  async #image(
    path: string,
    file: FileHandle,
    identity: BigIntStats,
    prefix?: Buffer,
  ) {
    const size = safeMachoSize(path, identity.size);
    const facts = await readMachoImage(async (offset, length) => {
      const clamped = Math.max(0, Math.min(length, size - offset));
      if (prefix !== undefined && offset === 0 && clamped <= prefix.length)
        return prefix.subarray(0, clamped);
      const bytes = await readFileHandleRange(file, offset, clamped, () =>
        assertArtifactReadActive(this.signal),
      );
      assertArtifactReadActive(this.signal);
      return bytes;
    }, size);
    return { facts, identity };
  }

  sha256(path: string, expected: BigIntStats | undefined): Promise<string> {
    return this.#read(path, async (file, initial) => {
      if (expected !== undefined && !sameRegularFileState(expected, initial))
        throw changed(path);
      const hash = createHash("sha256");
      const source = readArtifactFileChunks(file, {
        end: initial.size,
        signal: this.signal,
      });
      for await (const chunk of source) hash.update(chunk);
      const coverage = source.readCoverage();
      if (coverage.kind !== "complete" || coverage.bytes !== initial.size)
        throw changed(path, undefined, "read-coverage");
      return hash.digest("hex");
    });
  }

  async #read<Value>(
    path: string,
    operation: (file: FileHandle, initial: BigIntStats) => Promise<Value>,
  ): Promise<Value> {
    try {
      return await withArtifactRegularFile(
        path,
        this.resources,
        this.signal,
        async ({ handle: file }) => {
          const initial = await file.stat({ bigint: true });
          assertArtifactReadActive(this.signal);
          const result = await operation(file, initial);
          const opened = await file.stat({ bigint: true });
          let named: BigIntStats;
          try {
            named = await lstat(path, { bigint: true });
          } catch (cause) {
            if (!isSelectedRegularFileError(cause)) throw cause;
            throw changed(path, cause);
          }
          if (
            !sameRegularFileState(initial, opened) ||
            !sameRegularFileState(initial, named)
          )
            throw changed(path);
          assertArtifactReadActive(this.signal);
          return result;
        },
      );
    } catch (cause: unknown) {
      throw classifyDylibReadFailure(this.root, cause);
    }
  }
}

export const classifyDylibReadFailure = (
  root: string,
  cause: unknown,
): unknown =>
  mapArtifactFileFailure(cause, (primary) => {
    if (primary instanceof NonRegularFileReadError)
      return new ArtifactReaderFailure(
        "path",
        `Dyld input is not a regular file: ${primary.path}`,
        { cause: primary },
      );
    if (
      primary instanceof Error &&
      "code" in primary &&
      (primary.code === "EACCES" || primary.code === "EPERM")
    ) {
      const path =
        "path" in primary && typeof primary.path === "string"
          ? primary.path
          : undefined;
      const display =
        path === undefined
          ? "a file in the analyzed root"
          : deniedDisplayPath(root, path);
      return new ArtifactReaderFailure(
        "unavailable",
        `Permission denied (${primary.code}) reading ${display}`,
        { cause: primary },
      );
    }
    return primary;
  });

const deniedDisplayPath = (root: string, path: string): string => {
  const inside = relative(root, path);
  const outside =
    isAbsolute(inside) || inside === ".." || inside.startsWith(`..${sep}`);
  return inside === "" || outside ? path : inside;
};

const changed = (
  path: string,
  cause?: unknown,
  integrityCheck: ArtifactIntegrityCheck = "member-identity",
): ArtifactReaderFailure =>
  new ArtifactReaderFailure(
    "integrity",
    `${path} changed while its dyld load commands were traced`,
    cause === undefined ? { integrityCheck } : { cause, integrityCheck },
  );

const safeMachoSize = (path: string, rawSize: bigint): number => {
  const size = Number(rawSize);
  if (!Number.isSafeInteger(size))
    throw new ArtifactReaderFailure(
      "limit",
      `Mach-O file extent is not safely addressable: ${path}`,
    );
  return size;
};
