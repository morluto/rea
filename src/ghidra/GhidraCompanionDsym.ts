import { createHash } from "node:crypto";
import { mkdir, open, stat, type FileHandle } from "node:fs/promises";
import { basename, dirname, join } from "node:path";

import {
  ArtifactFileCleanupFailure,
  ArtifactReaderFailure,
  assertArtifactReadActive,
  readArtifactFileChunks,
  withArtifactFileHandle,
  withArtifactRegularFile,
  type ArtifactResourceScope,
} from "../resources/index.js";
import type { FileHandleReadCoverage } from "../filesystem/readFileHandleChunks.js";
import { readFileHandleRange } from "../filesystem/readFileHandleRange.js";
import { sameRegularFileState } from "../filesystem/RegularFile.js";
import {
  FAT_SLICE_HEADER_PREFIX_BYTES,
  readFatContainerHeader,
  readMachoHeaderPrefixFacts,
  type FatSliceDeclaration,
} from "../domain/apple/machoContainer.js";
import { machoCpuSubtypeBase } from "../domain/apple/machoCpuIdentity.js";
import type { UniversalMachOSlice } from "../domain/binaryTargetTypes.js";

export const writeCompanionDwarf = async <Value>(options: {
  readonly source: FileHandle;
  readonly destination: string;
  readonly resources: ArtifactResourceScope;
  readonly signal?: AbortSignal | undefined;
  readonly read: UniversalMachOSlice;
  readonly stage?: UniversalMachOSlice | undefined;
  readonly finish: (
    sha256: string,
    coverage: FileHandleReadCoverage,
  ) => Promise<Value>;
}): Promise<Value> => {
  const {
    source,
    destination,
    resources,
    signal,
    read,
    stage = read,
    finish,
  } = options;
  const stageEnd = stage.offset + stage.size;
  await mkdir(dirname(destination), { recursive: true });
  assertArtifactReadActive(signal);
  return withArtifactFileHandle(
    destination,
    await open(destination, "wx", 0o600),
    resources,
    signal,
    async (output) => {
      await output.chmod(0o600);
      const hash = createHash("sha256");
      const input = readArtifactFileChunks(source, {
        start: read.offset,
        end: read.offset + read.size - 1,
        signal,
      });
      let position = read.offset;
      for await (const chunk of input) {
        assertArtifactReadActive(signal);
        const start = Math.max(0, stage.offset - position);
        const end = Math.min(chunk.length, stageEnd - position);
        if (end > start) await output.writeFile(chunk.subarray(start, end));
        hash.update(chunk);
        position += chunk.length;
        assertArtifactReadActive(signal);
      }
      return finish(hash.digest("hex"), input.readCoverage());
    },
  );
};

export const companionDwarfPath = (sourcePath: string): string =>
  join(
    `${sourcePath}.dSYM`,
    "Contents",
    "Resources",
    "DWARF",
    basename(sourcePath),
  );

export const companionCancelled = (cause: unknown): boolean =>
  cause instanceof ArtifactReaderFailure && cause.reason === "cancelled";

/**
 * A descriptor close that failed and was retained in the resource scope must
 * escape optional-companion skip semantics too: the scope owner owns the
 * retry, and this probe must not hide that ownership behind a null digest.
 */
export const companionCleanupFailure = (cause: unknown): boolean =>
  cause instanceof ArtifactFileCleanupFailure;

const readMachOLayout = async (file: FileHandle, signal?: AbortSignal) => {
  const { size } = await file.stat();
  const readPrefix = (length: number): Promise<Buffer> =>
    readFileHandleRange(file, 0, length, () =>
      assertArtifactReadActive(signal),
    );

  const prefix = await readPrefix(FAT_SLICE_HEADER_PREFIX_BYTES);
  const initial = readFatContainerHeader(prefix, size);
  const fat =
    initial.state === "needs-data"
      ? readFatContainerHeader(await readPrefix(initial.requiredBytes), size)
      : initial;

  return {
    size,
    slices:
      fat.state === "parsed"
        ? fat.slices.filter((_, index) => fat.rangeIssues[index] === null)
        : [],
    thin: readMachoHeaderPrefixFacts(prefix).identity,
  };
};

export const selectCompanionDwarfRange = async (
  target: FileHandle,
  companion: FileHandle,
  slice: UniversalMachOSlice,
  signal?: AbortSignal,
): Promise<{ readonly offset: number; readonly size: number } | null> => {
  const targetImage = await readMachOLayout(target, signal);
  const admitted = targetImage.slices.find(
    (entry) => entry.offset === slice.offset && entry.size === slice.size,
  );
  if (admitted === undefined) return null;

  const companionImage = await readMachOLayout(companion, signal);
  const sameArchitecture = (
    entry: Pick<FatSliceDeclaration, "cpuType" | "cpuSubtype">,
  ): boolean =>
    entry.cpuType === admitted.cpuType &&
    machoCpuSubtypeBase(entry.cpuSubtype) ===
      machoCpuSubtypeBase(admitted.cpuSubtype);
  const candidates = companionImage.slices.filter(sameArchitecture);
  const match =
    candidates.find((entry) => entry.cpuSubtype === admitted.cpuSubtype) ??
    (candidates.length === 1 ? candidates[0] : undefined);
  if (match !== undefined) return { offset: match.offset, size: match.size };
  const thin = companionImage.thin;
  return thin !== null && sameArchitecture(thin)
    ? { offset: 0, size: companionImage.size }
    : null;
};

export const ghidraCompanionDsymDigest = async (
  sourcePath: string,
  resources: ArtifactResourceScope,
  signal?: AbortSignal,
  slice?: UniversalMachOSlice,
): Promise<string | null> => {
  const sourceDwarf = companionDwarfPath(sourcePath);
  try {
    if (!(await stat(sourceDwarf)).isFile()) return null;
    return await withArtifactRegularFile(
      sourceDwarf,
      resources,
      signal,
      async ({ handle: source }) => {
        const initial = await source.stat({ bigint: true });
        assertArtifactReadActive(signal);
        const range =
          slice === undefined
            ? { offset: 0, size: Number(initial.size) }
            : await withArtifactRegularFile(
                sourcePath,
                resources,
                signal,
                async ({ handle: target }) =>
                  selectCompanionDwarfRange(target, source, slice, signal),
              );
        if (range === null || range.size === 0) return null;
        const hash = createHash("sha256");
        const input = readArtifactFileChunks(source, {
          start: range.offset,
          end: range.offset + range.size - 1,
          signal,
        });
        for await (const chunk of input) {
          assertArtifactReadActive(signal);
          hash.update(chunk);
        }
        const coverage = input.readCoverage();
        if (
          coverage.kind !== "complete" ||
          coverage.bytes !== BigInt(range.size) ||
          !sameRegularFileState(initial, await source.stat({ bigint: true }))
        )
          return null;
        return hash.digest("hex");
      },
      "follow",
    );
  } catch (cause: unknown) {
    if (companionCancelled(cause)) throw cause;
    if (companionCleanupFailure(cause)) throw cause;
    return null;
  }
};
