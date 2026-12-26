import type { RegionDecodeFailure } from "../domain/firmware/regionDecoder.js";
import {
  SILABS_GBL_MAX_FILE_BYTES,
  SILABS_GBL_MAX_TAGS,
  createSilabsGblDecoder,
  type SilabsGblImage,
} from "../domain/firmware/silabsGbl.js";
import { hex32Digits } from "../domain/hex32Literal.js";
import {
  artifactFixedLimitFailure,
  type ArtifactReaderFailure,
} from "../resources/index.js";
import {
  DecodedRegionArtifactReader,
  type RegionDecoding,
} from "./DecodedRegionArtifactReader.js";
import type { StableRegularFileDescriptor } from "../filesystem/RegularFile.js";

const silabsGblLimitFailure = (
  failure: RegionDecodeFailure,
): ArtifactReaderFailure | undefined => {
  if (failure.ceiling === "file-bytes")
    return artifactFixedLimitFailure(
      {
        name: "The Silicon Labs GBL file allowance",
        kind: "input",
        limit: SILABS_GBL_MAX_FILE_BYTES,
        unit: "bytes",
      },
      failure.message,
      "file-size",
    );
  if (failure.ceiling === "tags")
    return artifactFixedLimitFailure(
      {
        name: "The Silicon Labs GBL tag allowance",
        kind: "parser",
        limit: SILABS_GBL_MAX_TAGS,
        unit: "tags",
      },
      failure.message,
      "capacity",
    );
  return undefined;
};

const silabsGblEntries: RegionDecoding<SilabsGblImage> = {
  label: "Silicon Labs GBL",
  keyPrefix: "silabs-gbl",
  createDecoder: createSilabsGblDecoder,
  limitFailure: silabsGblLimitFailure,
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
        vector_table:
          entry.vectorTable === null
            ? null
            : {
                initial_stack_pointer: entry.vectorTable.initialStackPointer,
                reset_handler: entry.vectorTable.resetHandler,
              },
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
