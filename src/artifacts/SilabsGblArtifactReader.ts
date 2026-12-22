import {
  createSilabsGblDecoder,
  type SilabsGblImage,
} from "../domain/firmware/silabsGbl.js";
import { hex32Digits } from "../domain/hex32Literal.js";
import {
  DecodedRegionArtifactReader,
  type RegionDecoding,
} from "./DecodedRegionArtifactReader.js";
import type { StableRegularFileDescriptor } from "../filesystem/RegularFile.js";

const silabsGblEntries: RegionDecoding<SilabsGblImage> = {
  label: "Silicon Labs GBL",
  keyPrefix: "silabs-gbl",
  createDecoder: createSilabsGblDecoder,
  describe: (image) => ({
    metadata: image.metadata,
    regions: image.entries.map((entry) => ({
      path: entry.path,
      byteOffset: entry.dataOffset,
      formatMetadata: {
        kind: "silabs-gbl-entry",
        role: entry.role,
        start_address: entry.startAddress,
        end_address: entry.endAddress,
        length: entry.bytes.length,
        tag_count: entry.tagCount,
        erased_fill_bytes: entry.erasedFillBytes,
      },
      bytes: entry.bytes,
    })),
    coverage: {
      status: image.complete ? "complete" : "unknown",
      limitations: image.limitations,
    },
    containerIntegrity: {
      algorithm: "crc32",
      declared_crc32: hex32Digits(image.metadata.declared_crc32),
      observed_crc32: hex32Digits(image.metadata.computed_crc32),
    },
  }),
};

export class SilabsGblArtifactReader extends DecodedRegionArtifactReader<SilabsGblImage> {
  constructor(path: string, admitted?: StableRegularFileDescriptor) {
    super(path, "silabs-gbl", silabsGblEntries, admitted);
  }
}
