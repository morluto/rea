import {
  DEFAULT_SWF_READER_LIMITS,
  type SwfReaderLimits,
} from "../domain/artifactReaderLimits.js";
import { createSwfDecoder, type SwfMovie } from "../domain/swfMovie.js";
import type { StableRegularFileDescriptor } from "../filesystem/RegularFile.js";
import {
  DecodedRegionArtifactReader,
  type RegionDecoding,
} from "./DecodedRegionArtifactReader.js";

const swfRegions = (
  limits: SwfReaderLimits,
  expandedBytes: number | undefined,
): RegionDecoding<SwfMovie> => ({
  label: "SWF",
  keyPrefix: "swf",
  createDecoder: (size) => createSwfDecoder(size, limits, expandedBytes),
  describe: (movie) => ({
    metadata: movie.metadata,
    regions: [...movie.binaryData, ...movie.scripts].map(
      ({ metadata, bytes }, index) => ({
        path:
          metadata.kind === "swf-script"
            ? `scripts/${String(index - movie.binaryData.length + 1)}.${metadata.tag_code === 72 || metadata.tag_code === 82 ? "abc" : "avm1"}`
            : `binary-data/${String(metadata.character_id)}.${metadata.nested_swf_signature === null ? "bin" : "swf"}`,
        byteOffset:
          movie.metadata.signature === "FWS"
            ? metadata.normalized_payload_offset
            : null,
        formatMetadata: metadata,
        bytes,
      }),
    ),
    coverage: { status: "complete", limitations: [] },
  }),
});

export class SwfArtifactReader extends DecodedRegionArtifactReader<SwfMovie> {
  constructor(
    path: string,
    admitted?: StableRegularFileDescriptor,
    limits = DEFAULT_SWF_READER_LIMITS,
    expandedBytes?: number,
  ) {
    super(path, "swf", swfRegions(limits, expandedBytes), admitted);
  }
}
