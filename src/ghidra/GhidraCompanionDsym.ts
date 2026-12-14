import { createHash } from "node:crypto";
import { stat, type FileHandle } from "node:fs/promises";
import { basename, join } from "node:path";

import {
  ArtifactFileCleanupFailure,
  ArtifactReaderFailure,
  assertArtifactReadActive,
  readArtifactFileChunks,
  withArtifactRegularFile,
  type ArtifactResourceScope,
} from "../resources/index.js";
import { readFileHandleRange } from "../filesystem/readFileHandleRange.js";
import { sameRegularFileState } from "../filesystem/RegularFile.js";
import {
  FAT_SLICE_HEADER_PREFIX_BYTES,
  readFatContainerHeader,
  readMachoHeaderPrefixFacts,
} from "../domain/apple/machoContainer.js";
import type { UniversalMachOSlice } from "../domain/binaryTargetTypes.js";

/** DWARF member inside a caller-selected sibling dSYM bundle. */
export const companionDwarfPath = (sourcePath: string): string =>
  join(
    `${sourcePath}.dSYM`,
    "Contents",
    "Resources",
    "DWARF",
    basename(sourcePath),
  );

/** Cancellation must escape optional-companion skip semantics. */
export const companionCancelled = (cause: unknown): boolean =>
  cause instanceof ArtifactReaderFailure && cause.reason === "cancelled";

/**
 * A descriptor close that failed and was retained in the resource scope must
 * escape optional-companion skip semantics too: the scope owner owns the
 * retry, and this probe must not hide that ownership behind a null digest.
 */
export const companionCleanupFailure = (cause: unknown): boolean =>
  cause instanceof ArtifactFileCleanupFailure;

/** One measured Mach-O prefix, with container ranges validated by the shared reader. */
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

/**
 * Select the companion DWARF range matching the admitted universal slice.
 * Ghidra resolves DWARF only against a thin companion, so a fat dSYM must be
 * read at the same CPU identity as the target slice the snapshot imports.
 */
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
  const match = companionImage.slices.find(
    (entry) =>
      entry.cpuType === admitted.cpuType &&
      entry.cpuSubtype === admitted.cpuSubtype,
  );
  if (match !== undefined) return { offset: match.offset, size: match.size };
  const thin = companionImage.thin;
  return thin?.cpuType === admitted.cpuType &&
    thin.cpuSubtype === admitted.cpuSubtype
    ? { offset: 0, size: companionImage.size }
    : null;
};

/**
 * Commit the companion dSYM's content digest, or null when no readable, stable
 * sibling stages. For a universal target the digest covers the DWARF slice
 * matching the admitted architecture, the same bytes staging copies. The
 * analysis profile owns this commitment so snapshots and checkpoints cannot
 * reuse results built without those symbols.
 */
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
        // An empty companion carries no DWARF; treat it like an absent one so
        // the digest probe and staging agree instead of committing a digest
        // staging would compute as the empty-file hash.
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
    // A failed, retained close stays visible: the scope owner owns its
    // retry, and a null here would commit a companion-less profile even
    // when the sibling was readable and only its cleanup failed.
    if (companionCleanupFailure(cause)) throw cause;
    return null;
  }
};
