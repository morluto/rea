import type { StableRegularFileDescriptor } from "../filesystem/RegularFile.js";
import {
  INTEL_IFD_BIOS_PROBE_BYTES,
  INTEL_IFD_DESCRIPTOR_BYTES,
  INTEL_IFD_ME_PROBE_BYTES,
  buildIntelIfdMetadata,
  hasIntelMeFptSignature,
  parseIntelIfd,
  probeIntelIfdBiosPayloadHint,
} from "../domain/firmware/intelIfd.js";
import { UEFI_FIRMWARE_LIMITS } from "../domain/uefi/uefiLimits.js";
import type {
  IntelIfdEntryMetadata,
  IntelIfdMetadata,
  IntelIfdPayloadHint,
} from "../domain/formatMetadata/intelIfdMetadata.js";
import {
  artifactParseFailure,
  malformedArtifact,
  type ArtifactReaderFailure,
} from "../resources/index.js";
import {
  admitUefiFlashImage,
  isUefiFlashProbeCandidate,
} from "../uefi/UefiFormatProbe.js";
import { readArtifactFileBytes } from "./ArtifactFileRange.js";
import {
  PositionalArtifactReader,
  positionalRegionEntry,
  type PositionalArtifactEntries,
  type PositionalArtifactEntry,
} from "./PositionalArtifactReader.js";

/**
 * Zero-copy positional reader for Intel SPI Flash Descriptor (IFD v1/v2) images.
 * Reads only the 4 KiB descriptor plus bounded BIOS/ME signature probes, then
 * streams each declared flash region directly from the carrier file handle.
 */
export class IntelIfdArtifactReader extends PositionalArtifactReader<IntelIfdMetadata> {
  override readonly format = "intel-ifd" as const;

  constructor(path: string, admitted?: StableRegularFileDescriptor) {
    super(path, "Intel IFD", admitted, "Intel SPI Flash Descriptor image");
  }

  protected override entryEndedEarly(
    entry: PositionalArtifactEntry,
  ): ArtifactReaderFailure {
    return malformedArtifact(
      "intel-ifd",
      `Intel IFD region ended early: ${entry.path}`,
    );
  }

  protected override async prepareEntries(
    signal?: AbortSignal,
  ): Promise<PositionalArtifactEntries<IntelIfdMetadata>> {
    const { handle, initial } = await this.verifyCarrier(signal);
    const descriptorLen = Math.min(initial.size, INTEL_IFD_DESCRIPTOR_BYTES);
    const descriptorBytes = await readArtifactFileBytes(
      "intel-ifd",
      handle,
      0,
      descriptorLen,
      initial.size,
      signal,
    );
    this.assertOpen(signal);

    const parsed = parseIntelIfd(descriptorBytes, initial.size);
    if (!parsed.ok) throw artifactParseFailure(parsed.error, signal);
    const ifd = parsed.value;

    // Bounded BIOS and ME signature probes (read-only, never decompress/execute).
    let biosPayloadHint: IntelIfdPayloadHint | null = null;
    const biosRegion = ifd.regions.find(
      (r) => r.regionType === "bios" && r.presentInFile && r.sizeBytes > 0,
    );
    if (biosRegion !== undefined) {
      const probeLen = Math.min(
        biosRegion.sizeBytes,
        INTEL_IFD_BIOS_PROBE_BYTES,
      );
      const sample = await readArtifactFileBytes(
        "intel-ifd",
        handle,
        biosRegion.baseAddress,
        probeLen,
        initial.size,
        signal,
      );
      this.assertOpen(signal);
      let hint = probeIntelIfdBiosPayloadHint(sample);
      if (
        hint === "unknown" &&
        biosRegion.sizeBytes <= UEFI_FIRMWARE_LIMITS.inputBytes &&
        isUefiFlashProbeCandidate(sample, biosRegion.sizeBytes)
      ) {
        let observed = sample;
        if (biosRegion.sizeBytes > sample.length) {
          const tail = await readArtifactFileBytes(
            "intel-ifd",
            handle,
            biosRegion.baseAddress + sample.length,
            biosRegion.sizeBytes - sample.length,
            initial.size,
            signal,
          );
          this.assertOpen(signal);
          observed = Buffer.concat([sample, tail]);
        }
        const uefiAdmitted = admitUefiFlashImage(observed, sample.length);
        hint = probeIntelIfdBiosPayloadHint(sample, { uefiAdmitted });
      }
      biosPayloadHint = hint;
    }

    let meFptPresent: boolean | null = null;
    const meRegion = ifd.regions.find(
      (r) => r.regionType === "intel-me" && r.presentInFile && r.sizeBytes > 0,
    );
    if (meRegion !== undefined) {
      const probeLen = Math.min(meRegion.sizeBytes, INTEL_IFD_ME_PROBE_BYTES);
      const sample = await readArtifactFileBytes(
        "intel-ifd",
        handle,
        meRegion.baseAddress,
        probeLen,
        initial.size,
        signal,
      );
      this.assertOpen(signal);
      meFptPresent = hasIntelMeFptSignature(sample);
    }

    const hostMaster = ifd.masters.find((m) => m.role === "host-bios");
    const meMaster = ifd.masters.find((m) => m.role === "intel-me");

    const entries: PositionalArtifactEntry[] = [];
    for (const region of ifd.regions) {
      if (!region.presentInFile) continue;
      let payloadHint: IntelIfdPayloadHint | null = null;
      if (region.regionType === "bios") {
        payloadHint = biosPayloadHint;
      } else if (region.regionType === "intel-me" && meFptPresent !== null) {
        payloadHint = meFptPresent ? "intel-me-fpt" : "unknown";
      }
      const entryMetadata: IntelIfdEntryMetadata = {
        kind: "intel-ifd-entry",
        region_index: region.regionIndex,
        region_type: region.regionType,
        base_address: region.baseAddress,
        limit_address: region.limitAddress,
        host_readable:
          hostMaster !== undefined
            ? hostMaster.read_regions.includes(region.regionType)
            : null,
        host_writable:
          hostMaster !== undefined
            ? hostMaster.write_regions.includes(region.regionType)
            : null,
        me_readable:
          meMaster !== undefined
            ? meMaster.read_regions.includes(region.regionType)
            : null,
        me_writable:
          meMaster !== undefined
            ? meMaster.write_regions.includes(region.regionType)
            : null,
        payload_hint: payloadHint,
      };
      entries.push(
        positionalRegionEntry(
          {
            path: region.logicalPath,
            offset: region.baseAddress,
            length: region.sizeBytes,
          },
          "intel-ifd",
          entryMetadata,
        ),
      );
    }

    const formatMetadata = buildIntelIfdMetadata(
      ifd,
      biosPayloadHint,
      meFptPresent,
    );

    return {
      entries,
      formatMetadata,
      coverage: {
        status: ifd.coverageUnknown ? "unknown" : "complete",
        limitations: [...ifd.limitations],
      },
    };
  }
}
