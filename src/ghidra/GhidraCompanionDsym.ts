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
import { sameRegularFileState } from "../filesystem/RegularFile.js";
import { BinaryReader } from "../domain/binaryContainer.js";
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

interface MachOFatSlice {
  readonly cpuType: number;
  readonly cpuSubtype: number;
  readonly offset: number;
  readonly size: number;
}

interface DwarfRange {
  readonly offset: number;
  readonly size: number;
}

/** Read a universal Mach-O FAT table; null for a thin file or unknown layout. */
const readMachOFatSlices = async (
  file: FileHandle,
): Promise<readonly MachOFatSlice[] | null> => {
  const header = Buffer.alloc(8);
  if ((await file.read(header, 0, header.length, 0)).bytesRead < header.length)
    return null;
  const magic = new BinaryReader(header, false, "mach-o fat header").u32(0);
  const layout =
    magic === 0xcafebabe
      ? { littleEndian: false, is64: false }
      : magic === 0xbebafeca
        ? { littleEndian: true, is64: false }
        : magic === 0xcafebabf
          ? { littleEndian: false, is64: true }
          : magic === 0xbfbafeca
            ? { littleEndian: true, is64: true }
            : undefined;
  if (layout === undefined) return null;
  const headerReader = new BinaryReader(
    header,
    layout.littleEndian,
    "mach-o fat header",
  );
  const count = headerReader.u32(4);
  if (count === 0 || count > 64) return null;
  const entrySize = layout.is64 ? 32 : 20;
  const table = Buffer.alloc(count * entrySize);
  if ((await file.read(table, 0, table.length, 8)).bytesRead < table.length)
    return null;
  const reader = new BinaryReader(
    table,
    layout.littleEndian,
    "mach-o fat table",
  );
  const slices: MachOFatSlice[] = [];
  for (let index = 0; index < count; index += 1) {
    const base = index * entrySize;
    slices.push({
      cpuType: reader.u32(base),
      cpuSubtype: reader.u32(base + 4),
      offset: layout.is64
        ? Number(reader.word(base + 8, 64))
        : reader.u32(base + 8),
      size: layout.is64
        ? Number(reader.word(base + 16, 64))
        : reader.u32(base + 12),
    });
  }
  return slices;
};

/** CPU identity of a thin Mach-O file; null when its header is not Mach-O. */
const readMachOCpuIdentity = async (
  file: FileHandle,
): Promise<{
  readonly cpuType: number;
  readonly cpuSubtype: number;
} | null> => {
  const header = Buffer.alloc(12);
  if ((await file.read(header, 0, header.length, 0)).bytesRead < header.length)
    return null;
  const reader = new BinaryReader(header, true, "mach-o header");
  const magic = reader.u32(0);
  if (magic !== 0xfeedfacf && magic !== 0xfeedface) return null;
  return { cpuType: reader.u32(4), cpuSubtype: reader.u32(8) };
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
): Promise<DwarfRange | null> => {
  const targetSlices = await readMachOFatSlices(target);
  if (targetSlices === null) return null;
  const admitted = targetSlices.find(
    (entry) => entry.offset === slice.offset && entry.size === slice.size,
  );
  if (admitted === undefined) return null;
  const companionSlices = await readMachOFatSlices(companion);
  if (companionSlices !== null) {
    const match = companionSlices.find(
      (entry) =>
        entry.cpuType === admitted.cpuType &&
        entry.cpuSubtype === admitted.cpuSubtype,
    );
    return match === undefined
      ? null
      : { offset: match.offset, size: match.size };
  }
  const thin = await readMachOCpuIdentity(companion);
  if (
    thin === null ||
    thin.cpuType !== admitted.cpuType ||
    thin.cpuSubtype !== admitted.cpuSubtype
  )
    return null;
  const { size } = await companion.stat();
  return { offset: 0, size };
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
                  selectCompanionDwarfRange(target, source, slice),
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
