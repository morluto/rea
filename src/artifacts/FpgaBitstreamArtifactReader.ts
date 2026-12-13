import {
  createFpgaBitstreamDecoder,
  type FpgaBitstreamImage,
} from "../domain/firmware/fpgaBitstream.js";
import type { StableRegularFileDescriptor } from "../filesystem/RegularFile.js";
import {
  DecodedRegionArtifactReader,
  type RegionDecoding,
} from "./DecodedRegionArtifactReader.js";

const fpgaBitstreamRegions = (
  expandedBytes: number | undefined,
): RegionDecoding<FpgaBitstreamImage> => ({
  label: "FPGA bitstream",
  keyPrefix: "fpga-bitstream",
  createDecoder: (fileBytes) =>
    createFpgaBitstreamDecoder(fileBytes, expandedBytes),
  describe: (image) => ({
    metadata: image.metadata,
    regions: image.regions.map((region) => ({
      path: region.path,
      byteOffset: region.byteOffset,
      declaredSize: region.declaredSize,
      encrypted: region.encrypted,
      limitations: region.limitations,
      formatMetadata: region.formatMetadata,
      bytes: region.bytes,
    })),
    coverage: {
      status: image.complete ? "complete" : "unknown",
      limitations: image.limitations,
    },
  }),
});

/**
 * Inventory and extract decoded regions of Xilinx 7-Series (`.bit`/`.bin`) and
 * Lattice iCE40 (`.bin`) FPGA bitstreams offline without decrypting ciphertext.
 */
export class FpgaBitstreamArtifactReader extends DecodedRegionArtifactReader<FpgaBitstreamImage> {
  constructor(
    path: string,
    admitted?: StableRegularFileDescriptor,
    expandedBytes?: number,
  ) {
    super(
      path,
      "fpga-bitstream",
      fpgaBitstreamRegions(expandedBytes),
      admitted,
    );
  }
}
