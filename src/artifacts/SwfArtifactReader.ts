import {
  DEFAULT_SWF_READER_LIMITS,
  type SwfReaderLimits,
} from "../domain/artifactReaderLimits.js";
import { decodeLzmaBlock } from "../compression/LzmaBlock.js";
import {
  BinaryFormatFailure,
  BinaryResourceFailure,
} from "../domain/binaryContainer.js";
import { err, ok } from "../domain/result.js";
import { createSwfDecoder, type SwfMovie } from "../domain/swfMovie.js";
import type { StableRegularFileDescriptor } from "../filesystem/RegularFile.js";
import { readerCoverageFromLimitations } from "./ArtifactTraversalObservation.js";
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
  createDecoder: (size) => {
    const decoder = createSwfDecoder(size, limits, expandedBytes);
    if (!decoder.ok) return decoder;
    return ok({
      write: (chunk: Uint8Array) => decoder.value.write(chunk),
      async finish(signal?: AbortSignal) {
        const parsed = decoder.value.finish();
        if (!parsed.ok) return parsed;
        const movie = parsed.value;
        if (!("lzma" in movie)) return ok(movie);
        let body: Buffer;
        try {
          body = await decodeLzmaBlock(
            movie.lzma,
            movie.expected,
            movie.expected,
            signal,
          );
        } catch (cause) {
          if (cause instanceof BinaryFormatFailure)
            return err({
              kind: "malformed",
              message: `ZWS LZMA block: ${cause.message}`,
            } as const);
          if (cause instanceof BinaryResourceFailure)
            return err({
              kind: "limit",
              boundary: "memory",
              message: cause.message,
            } as const);
          throw cause;
        }
        return movie.complete(body);
      },
    });
  },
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
    coverage: readerCoverageFromLimitations(
      movie.trailing.bytes === 0
        ? []
        : [
            `${String(movie.trailing.bytes)} byte(s) after the SWF movie, starting at offset ${String(movie.trailing.offset)}, were not exposed as entries.`,
          ],
    ),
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
