import type { FileHandle } from "node:fs/promises";
import type { StableRegularFileDescriptor } from "../filesystem/RegularFile.js";
import { artifactExpansionBudgetBytes } from "../domain/artifactExpansionBudget.js";
import { keyedBy, uniqueKeyed } from "../domain/keyedCollection.js";
import {
  COREBOOT_CBFS_DEFAULT_ALIGNMENT,
  COREBOOT_CBFS_FILE_HEADER_BYTES,
  COREBOOT_CBFS_FILE_MAGIC,
  COREBOOT_CBFS_HEADER_BYTES,
  COREBOOT_CBFS_LEGACY_STAGE_HEADER_BYTES,
  COREBOOT_CBFS_MAX_PATH_BYTES,
  COREBOOT_CBFS_MAX_RECORDS,
  COREBOOT_CBFS_METADATA_EXTENDED_MAX_BYTES,
  COREBOOT_CBFS_METADATA_MAX_BYTES,
  COREBOOT_CBFS_PREFIX_SCAN_BYTES,
  COREBOOT_CBFS_SELF_HEADER_PROBE_BYTES,
  COREBOOT_CBFS_SELF_MAX_SEGMENTS,
  COREBOOT_CBFS_SELF_SEGMENT_BYTES,
  COREBOOT_FMAP_AREA_BYTES,
  COREBOOT_FMAP_AREAS_LIMIT,
  COREBOOT_FMAP_HEADER_BYTES,
  COREBOOT_FMAP_MAX_AREAS,
  alignUp,
  createCorebootCbfsPathRegistry,
  findFmapOffset,
  normalizeCorebootCbfsEntryPath,
  parseCorebootCbfsFileHeader,
  parseCorebootCbfsMasterHeader,
  parseCorebootFmap,
  parseCorebootLegacyStageHeader,
  parseCorebootSelfPayloadHeader,
  resolveCorebootCbfsEofHeaderOffset,
} from "../domain/firmware/corebootCbfs.js";
import type {
  CorebootCbfsCompression,
  CorebootCbfsEntryMetadata,
  CorebootCbfsEntryUnreadableField,
  CorebootCbfsMasterHeader,
  CorebootCbfsMetadata,
  CorebootFmapSummary,
} from "../domain/formatMetadata/corebootCbfsMetadata.js";
import {
  artifactFixedLimitFailure,
  artifactParseFailure,
  artifactReaderLimitFailure,
  malformedArtifact,
  type ArtifactReaderFailure,
} from "../resources/index.js";
import { readArtifactFileBytes } from "./ArtifactFileRange.js";
import {
  PositionalArtifactReader,
  type PositionalArtifactEntries,
  type PositionalArtifactEntry,
} from "./PositionalArtifactReader.js";

const FMAP_MAX_BYTES =
  COREBOOT_FMAP_HEADER_BYTES +
  COREBOOT_FMAP_MAX_AREAS * COREBOOT_FMAP_AREA_BYTES;
const TAIL_CHECK_CHUNK_BYTES = 64 * 1024;
/** Cap per-entry detailed decode warnings and root summary copies so crafted headers cannot exhaust heap. */
const MAX_DETAILED_LIMITATION_ENTRIES = 64;
const MAX_ROOT_ENTRY_LIMITATIONS = 32;
const SHARED_DECODE_LIMITATION =
  "CBFS entry metadata contains decode limitations (detailed per-entry messages capped at 64 members).";
const SHARED_NORMALIZED_NAME_LIMITATION =
  "CBFS member name was normalized to a safe logical path.";
const SHARED_UNKNOWN_COMPRESSION_LIMITATION =
  "Stored payload compression is unknown because CBFS metadata could not be completely decoded; bytes are exposed as-is without decompression.";
const SHARED_COMPRESSED_SELF_LIMITATION =
  "SELF payload contains compressed segments and is exposed as stored SELF bytes without decompression.";
const SHARED_COMPRESSED_LIMITATIONS: Record<
  Exclude<CorebootCbfsCompression, "none" | "unknown">,
  string
> = {
  lzma: "Stored payload uses CBFS lzma compression and is exposed as compressed bytes without decompression.",
  lz4: "Stored payload uses CBFS lz4 compression and is exposed as compressed bytes without decompression.",
  zstd: "Stored payload uses CBFS zstd compression and is exposed as compressed bytes without decompression.",
};

const hasLarchiveMagic = (buf: Uint8Array): boolean => {
  if (buf.length < 8) return false;
  for (let i = 0; i < 8; i++) {
    if (buf[i] !== COREBOOT_CBFS_FILE_MAGIC.charCodeAt(i)) return false;
  }
  return true;
};

/**
 * Verify whether an unparsed CBFS region tail `[start, end)` consists strictly
 * of uniform erased flash (`0xFF`) or zero padding (`0x00`).
 */
const isUniformErasedRange = async (
  handle: Pick<FileHandle, "read">,
  start: number,
  end: number,
  fileSize: number,
  assertActive: () => void,
  signal?: AbortSignal,
): Promise<boolean> => {
  if (start >= end) return true;
  let fillByte: number | undefined;
  let cursor = start;
  while (cursor < end) {
    const len = Math.min(TAIL_CHECK_CHUNK_BYTES, end - cursor);
    const chunk = await readArtifactFileBytes(
      "coreboot-cbfs",
      handle,
      cursor,
      len,
      fileSize,
      signal,
    );
    assertActive();
    for (let i = 0; i < chunk.length; i++) {
      const byte = chunk[i]!;
      if (fillByte === undefined) {
        if (byte !== 0xff && byte !== 0x00) return false;
        fillByte = byte;
      } else if (byte !== fillByte) {
        return false;
      }
    }
    cursor += len;
  }
  return true;
};

/**
 * Zero-copy positional reader for Coreboot CBFS & FMAP ROM images.
 * Walks FMAP areas, CBFS master headers (ORBC), and LARCHIVE file chains via
 * bounded file-handle reads without buffering the ROM into memory.
 */
export class CorebootCbfsArtifactReader extends PositionalArtifactReader<CorebootCbfsMetadata> {
  override readonly format = "coreboot-cbfs" as const;
  readonly #expandedBytes: number | undefined;

  /** `expandedBytes` is `artifact_limits.expanded_bytes`. */
  constructor(
    path: string,
    admitted?: StableRegularFileDescriptor,
    expandedBytes?: number,
  ) {
    super(path, "Coreboot CBFS", admitted, "Coreboot CBFS ROM image");
    this.#expandedBytes = expandedBytes;
  }

  protected override entryEndedEarly(
    entry: PositionalArtifactEntry,
  ): ArtifactReaderFailure {
    return malformedArtifact(
      "coreboot-cbfs",
      `Coreboot CBFS member ended early: ${entry.path}`,
    );
  }

  protected override async prepareEntries(
    signal?: AbortSignal,
  ): Promise<PositionalArtifactEntries<CorebootCbfsMetadata>> {
    const { handle, initial } = await this.verifyCarrier(signal);
    const prefixLen = Math.min(
      initial.size,
      Math.max(COREBOOT_CBFS_PREFIX_SCAN_BYTES, FMAP_MAX_BYTES),
    );
    const prefix = await readArtifactFileBytes(
      "coreboot-cbfs",
      handle,
      0,
      prefixLen,
      initial.size,
      signal,
    );
    this.assertOpen(signal);

    const limitations: string[] = [];
    let coverageUnknown = false;

    // 1. Optional FMAP (__FMAP__) discovery and parsing.
    let fmap: CorebootFmapSummary | null = null;
    const fmapOffset = findFmapOffset(prefix, COREBOOT_CBFS_PREFIX_SCAN_BYTES);
    if (fmapOffset !== undefined) {
      const fmapReadLen = Math.min(initial.size - fmapOffset, FMAP_MAX_BYTES);
      const fmapSlice =
        fmapOffset + fmapReadLen <= prefix.length
          ? prefix.subarray(fmapOffset, fmapOffset + fmapReadLen)
          : await readArtifactFileBytes(
              "coreboot-cbfs",
              handle,
              fmapOffset,
              fmapReadLen,
              initial.size,
              signal,
            );
      this.assertOpen(signal);
      const parsedFmap = parseCorebootFmap(fmapSlice, 0, initial.size);
      if (!parsedFmap.ok) {
        if (
          parsedFmap.error.failure.kind === "limit" &&
          parsedFmap.error.failure.limit.name === COREBOOT_FMAP_AREAS_LIMIT
        ) {
          throw artifactFixedLimitFailure(
            {
              name: "The Coreboot FMAP area allowance",
              kind: "parser",
              limit: parsedFmap.error.failure.limit.maximum,
              unit: "areas",
            },
            parsedFmap.error.message,
            "capacity",
            { cause: parsedFmap.error },
          );
        }
        throw artifactParseFailure(parsedFmap.error, signal);
      }
      fmap = { ...parsedFmap.value, offset: fmapOffset };
    }

    // 2. Optional CBFS Master Header (ORBC) via x86 top-of-ROM relative pointer at EOF - 4.
    let masterHeader: CorebootCbfsMasterHeader | null = null;
    let masterHeaderFromEofPointer = false;
    if (initial.size >= COREBOOT_CBFS_HEADER_BYTES + 4) {
      const tail = await readArtifactFileBytes(
        "coreboot-cbfs",
        handle,
        initial.size - 4,
        4,
        initial.size,
        signal,
      );
      this.assertOpen(signal);
      const candOff = resolveCorebootCbfsEofHeaderOffset(tail, initial.size);
      if (candOff !== null) {
        const hdrBytes = await readArtifactFileBytes(
          "coreboot-cbfs",
          handle,
          candOff,
          COREBOOT_CBFS_HEADER_BYTES,
          initial.size,
          signal,
        );
        this.assertOpen(signal);
        masterHeader = parseCorebootCbfsMasterHeader(hdrBytes, candOff);
        masterHeaderFromEofPointer = masterHeader !== null;
      }
    }

    // 3. Determine primary CBFS region bounds [regionStart, regionEnd).
    let regionStart: number | null = null;
    let regionEnd: number | null = null;
    if (fmap !== null) {
      if (fmap.declared_size > initial.size) {
        coverageUnknown = true;
        limitations.push(
          `Coreboot FMAP declares ROM size 0x${fmap.declared_size.toString(16)} exceeding carrier file size 0x${initial.size.toString(16)}; trailing flash regions are truncated or absent.`,
        );
      }
      const areasByName = keyedBy(fmap.areas, (area) => area.name);
      for (const candidateName of ["COREBOOT", "FW_MAIN_A", "FW_MAIN_B"]) {
        const lookup = uniqueKeyed(areasByName, candidateName);
        if (!lookup.ok) {
          coverageUnknown = true;
          limitations.push(
            `Coreboot FMAP declares duplicate "${candidateName}" areas; CBFS region selection skipped to avoid ambiguity.`,
          );
          break;
        }
        if (lookup.value !== undefined) {
          if (lookup.value.present_in_file) {
            regionStart = lookup.value.offset;
            regionEnd = lookup.value.offset + lookup.value.size;
            break;
          }
          const declaredEnd = lookup.value.offset + lookup.value.size;
          if (lookup.value.size === 0 && declaredEnd <= initial.size) {
            continue;
          }
          // Preserve truncated declared extent as unknown coverage rather than
          // silently skipping to a shorter fallback region and calling it complete.
          coverageUnknown = true;
          limitations.push(
            `Coreboot FMAP area "${candidateName}" (0x${lookup.value.offset.toString(16)}..0x${declaredEnd.toString(16)}) extends past carrier file size 0x${initial.size.toString(16)}; declared members beyond EOF may be missing.`,
          );
          if (lookup.value.offset < initial.size && lookup.value.size > 0) {
            regionStart = lookup.value.offset;
            regionEnd = initial.size;
            break;
          }
        }
      }
    }
    if (masterHeader !== null && masterHeader.rom_size > initial.size) {
      coverageUnknown = true;
      limitations.push(
        `CBFS master header declares ROM size 0x${masterHeader.rom_size.toString(16)} exceeding carrier file size 0x${initial.size.toString(16)}; coverage is incomplete.`,
      );
    }
    if (regionStart === null && masterHeader !== null) {
      if (masterHeader.cbfs_offset < initial.size) {
        regionStart = masterHeader.cbfs_offset;
        regionEnd = initial.size;
      } else {
        coverageUnknown = true;
        limitations.push(
          `CBFS master header cbfs_offset 0x${masterHeader.cbfs_offset.toString(16)} lies past carrier file size 0x${initial.size.toString(16)}; CBFS region is absent.`,
        );
      }
    }
    if (regionStart === null) {
      // Direct LARCHIVE at offset 0 or 64-byte aligned in prefix.
      for (
        let off = 0;
        off + COREBOOT_CBFS_FILE_HEADER_BYTES <=
        Math.min(prefix.length, COREBOOT_CBFS_PREFIX_SCAN_BYTES);
        off += 64
      ) {
        if (hasLarchiveMagic(prefix.subarray(off, off + 8))) {
          regionStart = off;
          regionEnd = initial.size;
          break;
        }
      }
    }

    let alignment = masterHeader?.alignment ?? COREBOOT_CBFS_DEFAULT_ALIGNMENT;
    const entries: PositionalArtifactEntry[] = [];
    const pathRegistry = createCorebootCbfsPathRegistry();

    let fileCount = 0;
    let emptyEntryCount = 0;
    let deletedEntryCount = 0;
    let compressedFileCount = 0;
    let stageCount = 0;
    let payloadCount = 0;
    let totalDeclaredBytes = 0n;
    let detailedLimitationEntries = 0;
    let detailedSanitizedEntries = 0;
    let rootEntryLimitationCount = 0;
    let omittedRootLimitationCount = 0;
    const expansionBudget =
      this.#expandedBytes ?? artifactExpansionBudgetBytes(initial.size);

    if (regionStart !== null && regionEnd !== null && regionEnd > regionStart) {
      let pos = regionStart;
      let recordsWalked = 0;
      let stoppedOnError = false;
      while (pos + COREBOOT_CBFS_FILE_HEADER_BYTES <= regionEnd) {
        const hdrLen = Math.min(
          COREBOOT_CBFS_METADATA_MAX_BYTES,
          regionEnd - pos,
        );
        const hdrSlice = await readArtifactFileBytes(
          "coreboot-cbfs",
          handle,
          pos,
          hdrLen,
          initial.size,
          signal,
        );
        this.assertOpen(signal);

        if (!hasLarchiveMagic(hdrSlice)) {
          break;
        }

        recordsWalked += 1;
        if (recordsWalked > COREBOOT_CBFS_MAX_RECORDS) {
          throw artifactFixedLimitFailure(
            {
              name: "The Coreboot CBFS record allowance",
              kind: "parser",
              limit: COREBOOT_CBFS_MAX_RECORDS,
              unit: "records",
            },
            `Coreboot CBFS region exceeds the fixed ${String(COREBOOT_CBFS_MAX_RECORDS)}-record representation allowance`,
            "capacity",
          );
        }

        const omitDetailedWarnings =
          detailedLimitationEntries >= MAX_DETAILED_LIMITATION_ENTRIES;
        let parsedEntry = parseCorebootCbfsFileHeader(hdrSlice, pos, {
          availableRegionBytes: regionEnd - pos,
          allowPartialSlice: true,
          omitDetailedAttributeLimitations: omitDetailedWarnings,
        });
        if (parsedEntry.ok && parsedEntry.value.metadataTruncatedBySlice) {
          const extendedLen = Math.min(
            parsedEntry.value.relativeDataOffset,
            COREBOOT_CBFS_METADATA_EXTENDED_MAX_BYTES,
            regionEnd - pos,
          );
          const finalSlice =
            extendedLen > hdrSlice.length
              ? await readArtifactFileBytes(
                  "coreboot-cbfs",
                  handle,
                  pos,
                  extendedLen,
                  initial.size,
                  signal,
                )
              : hdrSlice;
          this.assertOpen(signal);
          parsedEntry = parseCorebootCbfsFileHeader(finalSlice, pos, {
            availableRegionBytes: regionEnd - pos,
            omitDetailedAttributeLimitations: omitDetailedWarnings,
          });
        }
        if (!parsedEntry.ok) {
          coverageUnknown = true;
          stoppedOnError = true;
          limitations.push(parsedEntry.error.failure.detail);
          break;
        }
        const entry = parsedEntry.value;
        const entryEnd = entry.dataOffset + entry.dataLength;
        if (entryEnd > regionEnd) {
          coverageUnknown = true;
          stoppedOnError = true;
          limitations.push(
            `CBFS entry "${entry.name || `0x${pos.toString(16)}`}" extends past CBFS region end (0x${entryEnd.toString(16)} > 0x${regionEnd.toString(16)}) and was omitted.`,
          );
          break;
        }

        // Capture CBFS master header if stored inside a cbfsheader entry and
        // immediately adopt its alignment before computing nextPos.
        if (
          masterHeader === null &&
          entry.fileType === "cbfsheader" &&
          entry.dataLength >= COREBOOT_CBFS_HEADER_BYTES
        ) {
          const mhBytes = await readArtifactFileBytes(
            "coreboot-cbfs",
            handle,
            entry.dataOffset,
            COREBOOT_CBFS_HEADER_BYTES,
            initial.size,
            signal,
          );
          this.assertOpen(signal);
          const discovered = parseCorebootCbfsMasterHeader(
            mhBytes,
            entry.dataOffset,
          );
          if (discovered !== null) {
            masterHeader = discovered;
            alignment = discovered.alignment;
            if (discovered.rom_size > initial.size) {
              coverageUnknown = true;
              limitations.push(
                `CBFS master header declares ROM size 0x${discovered.rom_size.toString(16)} exceeding carrier file size 0x${initial.size.toString(16)}; coverage is incomplete.`,
              );
            }
          }
        }

        const nextPos = alignUp(entryEnd, alignment);

        if (entry.fileType === "empty") {
          emptyEntryCount += 1;
        } else if (entry.fileType === "deleted") {
          deletedEntryCount += 1;
        } else {
          fileCount += 1;
          let effectiveCompression = entry.compression;
          let effectiveLoadAddress = entry.loadAddress;
          let effectiveEntryOffset = entry.entryOffset;
          let effectiveMemoryLength = entry.memoryLength;
          const unreadableFields = new Set<CorebootCbfsEntryUnreadableField>(
            entry.unreadableFields,
          );
          const entryLimitations: string[] = [...entry.attributeLimitations];
          if (entry.metadataTruncatedBySlice) {
            const msg = `CBFS metadata at 0x${entry.headerOffset.toString(16)} exceeded the ${String(COREBOOT_CBFS_METADATA_EXTENDED_MAX_BYTES)}-byte metadata read window before terminating; remaining attributes (including compression) are unknown.`;
            entryLimitations.push(msg);
            if (effectiveCompression === "none") {
              effectiveCompression = "unknown";
            }
          }
          if (
            entry.fileType === "legacy-stage" &&
            effectiveCompression === "none"
          ) {
            if (entry.dataLength < COREBOOT_CBFS_LEGACY_STAGE_HEADER_BYTES) {
              effectiveCompression = "unknown";
              unreadableFields.add("compression");
              unreadableFields.add("load_address");
              unreadableFields.add("entry_offset");
              unreadableFields.add("memory_length");
              entryLimitations.push(
                `Legacy CBFS stage subheader at 0x${entry.headerOffset.toString(16)} is truncated (${String(entry.dataLength)} < ${String(COREBOOT_CBFS_LEGACY_STAGE_HEADER_BYTES)} bytes); compression and load address are unknown.`,
              );
            } else {
              const stageHeaderBytes = await readArtifactFileBytes(
                "coreboot-cbfs",
                handle,
                entry.dataOffset,
                COREBOOT_CBFS_LEGACY_STAGE_HEADER_BYTES,
                initial.size,
                signal,
              );
              this.assertOpen(signal);
              const legacyStage = parseCorebootLegacyStageHeader(
                stageHeaderBytes,
                entry.dataLength,
              );
              if (legacyStage !== null) {
                effectiveCompression = legacyStage.compression;
                effectiveLoadAddress ??= legacyStage.loadAddress;
                effectiveEntryOffset ??= legacyStage.entryOffset;
                effectiveMemoryLength ??= legacyStage.memoryLength;
                if (legacyStage.compression === "unknown") {
                  unreadableFields.add("compression");
                }
                if (effectiveEntryOffset === null) {
                  unreadableFields.add("entry_offset");
                }
              } else {
                effectiveCompression = "unknown";
                unreadableFields.add("compression");
                unreadableFields.add("load_address");
                unreadableFields.add("entry_offset");
                unreadableFields.add("memory_length");
                entryLimitations.push(
                  `Legacy CBFS stage subheader at 0x${entry.headerOffset.toString(16)} is malformed; compression and load address are unknown.`,
                );
              }
            }
          }

          if (effectiveCompression !== "none") compressedFileCount += 1;
          if (
            entry.fileType === "stage" ||
            entry.fileType === "legacy-stage" ||
            entry.fileType === "bootblock"
          ) {
            stageCount += 1;
          }
          if (entry.fileType === "self" || entry.fileType === "fit-payload") {
            payloadCount += 1;
          }

          totalDeclaredBytes += BigInt(entry.dataLength);
          if (totalDeclaredBytes > BigInt(expansionBudget)) {
            throw artifactReaderLimitFailure(
              "artifact_limits.expanded_bytes",
              expansionBudget,
              "bytes",
              totalDeclaredBytes,
              "memory",
            );
          }

          let payloadEntryPoint: string | null = null;
          let payloadSegmentCount: number | null = null;
          let payloadSegmentsCompressed: boolean | null = null;
          if (entry.fileType === "self") {
            if (effectiveCompression !== "none") {
              unreadableFields.add("payload_entry_point");
              unreadableFields.add("payload_segment_count");
              unreadableFields.add("payload_segments_compressed");
            } else if (entry.dataLength < COREBOOT_CBFS_SELF_SEGMENT_BYTES) {
              unreadableFields.add("payload_entry_point");
              unreadableFields.add("payload_segment_count");
              unreadableFields.add("payload_segments_compressed");
              entryLimitations.push(
                omitDetailedWarnings
                  ? SHARED_DECODE_LIMITATION
                  : `SELF payload at 0x${entry.headerOffset.toString(16)} is shorter than one ${String(COREBOOT_CBFS_SELF_SEGMENT_BYTES)}-byte segment header (${String(entry.dataLength)} bytes); entry point and segment count are unknown.`,
              );
            } else {
              const probeLen = Math.min(
                entry.dataLength,
                COREBOOT_CBFS_SELF_HEADER_PROBE_BYTES,
              );
              const selfBytes = await readArtifactFileBytes(
                "coreboot-cbfs",
                handle,
                entry.dataOffset,
                probeLen,
                initial.size,
                signal,
              );
              this.assertOpen(signal);
              const selfInfo = parseCorebootSelfPayloadHeader(
                selfBytes,
                entry.dataLength,
              );
              if (selfInfo.termination === "entry") {
                payloadEntryPoint = selfInfo.entryPoint;
                payloadSegmentCount = selfInfo.segmentCount;
                payloadSegmentsCompressed = selfInfo.segmentsCompressed;
                if (payloadSegmentsCompressed === null) {
                  unreadableFields.add("payload_segments_compressed");
                  entryLimitations.push(
                    omitDetailedWarnings
                      ? SHARED_DECODE_LIMITATION
                      : `SELF payload segment table at 0x${entry.headerOffset.toString(16)} declared an unknown segment compression code; segment compression state is unknown.`,
                  );
                }
              } else {
                unreadableFields.add("payload_entry_point");
                unreadableFields.add("payload_segment_count");
                unreadableFields.add("payload_segments_compressed");
                if (omitDetailedWarnings) {
                  entryLimitations.push(SHARED_DECODE_LIMITATION);
                } else if (selfInfo.termination === "truncated-by-probe") {
                  entryLimitations.push(
                    `SELF payload segment table at 0x${entry.headerOffset.toString(16)} reached the ${String(COREBOOT_CBFS_SELF_MAX_SEGMENTS)}-segment header probe without an ENTR terminator; entry point and remaining segments are unknown (full raw payload remains exposed).`,
                  );
                } else if (selfInfo.termination === "unknown-segment-type") {
                  entryLimitations.push(
                    `SELF payload segment table at 0x${entry.headerOffset.toString(16)} encountered unknown segment tag 0x${(selfInfo.unexpectedSegmentType ?? 0).toString(16)} at offset 0x${(selfInfo.unexpectedSegmentOffset ?? 0).toString(16)} after ${String(selfInfo.segmentCount)} segment(s) without an ENTR terminator; entry point and full segment count are unknown (full raw payload remains exposed).`,
                  );
                } else {
                  entryLimitations.push(
                    `SELF payload segment table at 0x${entry.headerOffset.toString(16)} ended after ${String(selfInfo.segmentCount)} segment(s) without an ENTR terminator; entry point and full segment count are unknown (full raw payload remains exposed).`,
                  );
                }
              }
            }
          }

          const allocatedPath = normalizeCorebootCbfsEntryPath(
            entry.name,
            entry.headerOffset,
            pathRegistry,
          );
          if (!allocatedPath.ok) {
            throw artifactFixedLimitFailure(
              {
                name: "The Coreboot CBFS path allowance",
                kind: "parser",
                limit: COREBOOT_CBFS_MAX_PATH_BYTES,
                unit: "bytes",
              },
              `Coreboot CBFS member paths and implied directory prefixes require ${String(allocatedPath.requiredBytes)} bytes, exceeding the fixed ${String(COREBOOT_CBFS_MAX_PATH_BYTES)}-byte representation allowance`,
              "memory",
            );
          }
          const { path: logicalPath, sanitized } = allocatedPath;
          let finalEntryLimitations: string[];
          if (entryLimitations.length > 0) {
            coverageUnknown = true;
            if (detailedLimitationEntries < MAX_DETAILED_LIMITATION_ENTRIES) {
              detailedLimitationEntries += 1;
              finalEntryLimitations = entryLimitations;
              for (const msg of entryLimitations) {
                if (rootEntryLimitationCount < MAX_ROOT_ENTRY_LIMITATIONS) {
                  limitations.push(msg);
                  rootEntryLimitationCount += 1;
                } else {
                  omittedRootLimitationCount += 1;
                }
              }
            } else {
              finalEntryLimitations = [SHARED_DECODE_LIMITATION];
              omittedRootLimitationCount += 1;
            }
          } else {
            finalEntryLimitations = [];
          }
          if (sanitized) {
            if (detailedSanitizedEntries < MAX_DETAILED_LIMITATION_ENTRIES) {
              detailedSanitizedEntries += 1;
              finalEntryLimitations.push(
                `CBFS member name at 0x${entry.headerOffset.toString(16)} was normalized to ${logicalPath}.`,
              );
            } else {
              finalEntryLimitations.push(SHARED_NORMALIZED_NAME_LIMITATION);
            }
          }
          if (effectiveCompression === "unknown") {
            finalEntryLimitations.push(SHARED_UNKNOWN_COMPRESSION_LIMITATION);
          } else if (effectiveCompression !== "none") {
            finalEntryLimitations.push(
              SHARED_COMPRESSED_LIMITATIONS[effectiveCompression],
            );
          } else if (payloadSegmentsCompressed === true) {
            finalEntryLimitations.push(SHARED_COMPRESSED_SELF_LIMITATION);
          }

          const entryMetadata: CorebootCbfsEntryMetadata = {
            kind: "coreboot-cbfs-entry",
            cbfs_name: entry.name,
            header_offset: entry.headerOffset,
            cbfs_type: entry.fileType,
            cbfs_type_raw: entry.fileTypeRaw,
            compression: effectiveCompression,
            decompressed_size: entry.decompressedSize,
            load_address: effectiveLoadAddress,
            entry_offset: effectiveEntryOffset,
            memory_length: effectiveMemoryLength,
            declared_hash_algorithm: entry.declaredHashAlgorithm,
            declared_hash_hex: entry.declaredHashHex,
            payload_entry_point: payloadEntryPoint,
            payload_segment_count: payloadSegmentCount,
            payload_segments_compressed: payloadSegmentsCompressed,
            unreadable_fields: [...unreadableFields].sort(),
          };

          entries.push({
            path: logicalPath,
            sourcePath: entry.name.length > 0 ? entry.name : logicalPath,
            kind: "file",
            declaredSize: entry.dataLength,
            compressedSize:
              effectiveCompression !== "none" ? entry.dataLength : null,
            executable:
              entry.fileType === "stage" ||
              entry.fileType === "legacy-stage" ||
              entry.fileType === "bootblock" ||
              entry.fileType === "self",
            encrypted: false,
            byteOffset: entry.dataOffset,
            declaredIntegrity: null,
            unpacked: false,
            limitations: finalEntryLimitations,
            adapterKey: `coreboot-cbfs:0x${entry.headerOffset.toString(16)}:${logicalPath}`,
            formatMetadata: entryMetadata,
          });
        }

        if (nextPos <= pos) {
          coverageUnknown = true;
          stoppedOnError = true;
          limitations.push(
            `CBFS walk stopped at 0x${pos.toString(16)} because next entry offset did not advance.`,
          );
          break;
        }
        pos = nextPos;
      }

      if (omittedRootLimitationCount > 0) {
        limitations.push(
          `${String(omittedRootLimitationCount)} additional CBFS per-entry metadata limitation(s) omitted from the root summary; inspect individual member limitations.`,
        );
      }

      // Verify any remaining bytes in [pos, regionEnd) so completeness comes
      // strictly from examined coverage rather than assuming a clean tail.
      if (!stoppedOnError && pos < regionEnd) {
        const tailEnd =
          masterHeaderFromEofPointer && regionEnd === initial.size
            ? Math.max(pos, regionEnd - 4)
            : regionEnd;
        const cleanTail = await isUniformErasedRange(
          handle,
          pos,
          tailEnd,
          initial.size,
          () => this.assertOpen(signal),
          signal,
        );
        if (!cleanTail) {
          coverageUnknown = true;
          limitations.push(
            `CBFS walk stopped at offset 0x${pos.toString(16)} without LARCHIVE magic; ${String(regionEnd - pos)} non-erased trailing byte(s) remain unexamined in the CBFS region.`,
          );
        }
      }
    } else if (fmap === null) {
      throw malformedArtifact(
        "coreboot-cbfs",
        "Coreboot CBFS image contains neither a valid FMAP nor an LARCHIVE chain.",
      );
    } else {
      coverageUnknown = true;
      limitations.push(
        "Coreboot FMAP header was parsed, but no present COREBOOT/LARCHIVE CBFS region was located within the carrier file.",
      );
    }

    const formatMetadata: CorebootCbfsMetadata = {
      kind: "coreboot-cbfs",
      fmap,
      master_header: masterHeader,
      cbfs_region_offset: regionStart,
      cbfs_region_size:
        regionStart !== null && regionEnd !== null
          ? regionEnd - regionStart
          : null,
      cbfs_alignment: alignment,
      file_count: fileCount,
      exposed_file_count: entries.length,
      omitted_file_count: 0,
      empty_entry_count: emptyEntryCount,
      deleted_entry_count: deletedEntryCount,
      compressed_file_count: compressedFileCount,
      stage_count: stageCount,
      payload_count: payloadCount,
    };

    return {
      entries,
      formatMetadata,
      coverage: {
        status: coverageUnknown ? "unknown" : "complete",
        limitations,
      },
    };
  }
}
