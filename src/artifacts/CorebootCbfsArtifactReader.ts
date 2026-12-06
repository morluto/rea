import type { StableRegularFileDescriptor } from "../filesystem/RegularFile.js";
import { readUint32At } from "../domain/binaryContainer.js";
import { keyedBy, uniqueKeyed } from "../domain/keyedCollection.js";
import {
  COREBOOT_CBFS_DEFAULT_ALIGNMENT,
  COREBOOT_CBFS_FILE_HEADER_BYTES,
  COREBOOT_CBFS_FILE_MAGIC,
  COREBOOT_CBFS_HEADER_BYTES,
  COREBOOT_CBFS_LEGACY_STAGE_HEADER_BYTES,
  COREBOOT_CBFS_MAX_ENTRIES,
  COREBOOT_CBFS_METADATA_MAX_BYTES,
  COREBOOT_CBFS_PREFIX_SCAN_BYTES,
  COREBOOT_FMAP_AREA_BYTES,
  COREBOOT_FMAP_HEADER_BYTES,
  COREBOOT_FMAP_MAX_AREAS,
  alignUp,
  findFmapOffset,
  normalizeCorebootCbfsEntryPath,
  parseCorebootCbfsFileHeader,
  parseCorebootCbfsMasterHeader,
  parseCorebootFmap,
  parseCorebootLegacyStageHeader,
  parseCorebootSelfPayloadHeader,
} from "../domain/firmware/corebootCbfs.js";
import type {
  CorebootCbfsEntryMetadata,
  CorebootCbfsMasterHeader,
  CorebootCbfsMetadata,
  CorebootFmapSummary,
} from "../domain/formatMetadata/corebootCbfsMetadata.js";
import {
  artifactParseFailure,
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
const SELF_HEADER_PROBE_BYTES = 256;

const hasLarchiveMagic = (buf: Uint8Array): boolean => {
  if (buf.length < 8) return false;
  for (let i = 0; i < 8; i++) {
    if (buf[i] !== COREBOOT_CBFS_FILE_MAGIC.charCodeAt(i)) return false;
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

  constructor(path: string, admitted?: StableRegularFileDescriptor) {
    super(path, "Coreboot CBFS", admitted, "Coreboot CBFS ROM image");
  }

  formatMetadata(): CorebootCbfsMetadata | undefined {
    return this.snapshotMetadata(structuredClone);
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
      if (!parsedFmap.ok) throw artifactParseFailure(parsedFmap.error, signal);
      fmap = { ...parsedFmap.value, offset: fmapOffset };
      if (fmap.omitted_area_count > 0) {
        coverageUnknown = true;
        limitations.push(
          `Coreboot FMAP declares ${String(fmap.area_count)} areas; only the first ${String(fmap.areas.length)} were retained.`,
        );
      }
    }

    // 2. Optional CBFS Master Header (ORBC) via x86 top-of-ROM relative pointer at EOF - 4.
    let masterHeader: CorebootCbfsMasterHeader | null = null;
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
      const relRaw = readUint32At(tail, 0, true);
      const relSigned = relRaw | 0;
      const candOff = initial.size + relSigned;
      if (
        relSigned < 0 &&
        candOff >= 0 &&
        candOff + COREBOOT_CBFS_HEADER_BYTES <= initial.size
      ) {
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
      }
    }

    // 3. Determine primary CBFS region bounds [regionStart, regionEnd).
    let regionStart: number | null = null;
    let regionEnd: number | null = null;
    if (fmap !== null) {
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
        if (lookup.value !== undefined && lookup.value.present_in_file) {
          regionStart = lookup.value.offset;
          regionEnd = lookup.value.offset + lookup.value.size;
          break;
        }
      }
    }
    if (regionStart === null && masterHeader !== null) {
      if (masterHeader.cbfs_offset < initial.size) {
        regionStart = masterHeader.cbfs_offset;
        regionEnd = initial.size;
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

    const alignment =
      masterHeader?.alignment ?? COREBOOT_CBFS_DEFAULT_ALIGNMENT;
    const entries: PositionalArtifactEntry[] = [];
    const usedPaths = new Set<string>();

    let fileCount = 0;
    let omittedFileCount = 0;
    let emptyEntryCount = 0;
    let deletedEntryCount = 0;
    let compressedFileCount = 0;
    let stageCount = 0;
    let payloadCount = 0;

    if (regionStart !== null && regionEnd !== null && regionEnd > regionStart) {
      let pos = regionStart;
      let steps = 0;
      const maxScanSteps = COREBOOT_CBFS_MAX_ENTRIES * 2;
      while (
        pos + COREBOOT_CBFS_FILE_HEADER_BYTES <= regionEnd &&
        steps < maxScanSteps
      ) {
        steps += 1;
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
          // Stop cleanly on erased 0xFF flash tail or bootblock gap; scan next aligned header only if inside region.
          break;
        }

        const parsedEntry = parseCorebootCbfsFileHeader(hdrSlice, pos);
        if (!parsedEntry.ok) {
          coverageUnknown = true;
          limitations.push(parsedEntry.error.failure.detail);
          break;
        }
        const entry = parsedEntry.value;
        const entryEnd = entry.dataOffset + entry.dataLength;
        if (entryEnd > regionEnd) {
          coverageUnknown = true;
          limitations.push(
            `CBFS entry "${entry.name || `0x${pos.toString(16)}`}" extends past CBFS region end (0x${entryEnd.toString(16)} > 0x${regionEnd.toString(16)}) and was omitted.`,
          );
          break;
        }

        // Capture CBFS master header if stored inside a cbfsheader entry.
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
          masterHeader = parseCorebootCbfsMasterHeader(
            mhBytes,
            entry.dataOffset,
          );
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
          if (
            entry.fileType === "legacy-stage" &&
            entry.compression === "none" &&
            entry.dataLength >= COREBOOT_CBFS_LEGACY_STAGE_HEADER_BYTES
          ) {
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

          if (entries.length >= COREBOOT_CBFS_MAX_ENTRIES) {
            omittedFileCount += 1;
            coverageUnknown = true;
          } else {
            let payloadEntryPoint: string | null = null;
            let payloadSegmentCount: number | null = null;
            if (
              entry.fileType === "self" &&
              effectiveCompression === "none" &&
              entry.dataLength >= 24
            ) {
              const probeLen = Math.min(
                entry.dataLength,
                SELF_HEADER_PROBE_BYTES,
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
              const selfInfo = parseCorebootSelfPayloadHeader(selfBytes);
              if (selfInfo !== null) {
                payloadEntryPoint = selfInfo.entryPoint;
                payloadSegmentCount = selfInfo.segmentCount;
              }
            }

            const { path: logicalPath, sanitized } =
              normalizeCorebootCbfsEntryPath(
                entry.name,
                entry.headerOffset,
                usedPaths,
              );
            usedPaths.add(logicalPath);
            const entryLimitations: string[] = [];
            if (sanitized) {
              entryLimitations.push(
                `CBFS member name at 0x${entry.headerOffset.toString(16)} was normalized to ${logicalPath}.`,
              );
            }
            if (effectiveCompression !== "none") {
              entryLimitations.push(
                `Stored payload uses CBFS ${effectiveCompression} compression and is exposed as compressed bytes without decompression.`,
              );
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
              limitations: entryLimitations,
              adapterKey: `coreboot-cbfs:0x${entry.headerOffset.toString(16)}:${logicalPath}`,
              formatMetadata: entryMetadata,
            });
          }
        }

        if (nextPos <= pos) break;
        pos = nextPos;
      }
      if (omittedFileCount > 0) {
        limitations.push(
          `Coreboot CBFS contains ${String(fileCount)} non-empty entries; ${String(omittedFileCount)} entries past the ${String(COREBOOT_CBFS_MAX_ENTRIES)}-entry inline ceiling were omitted.`,
        );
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
      omitted_file_count: omittedFileCount,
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
