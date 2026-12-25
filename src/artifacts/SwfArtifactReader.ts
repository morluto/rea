import type { ArtifactFormatMetadata } from "../domain/artifactFormatMetadata.js";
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

interface SwfPayload {
  readonly metadata: Extract<ArtifactFormatMetadata, { kind: `swf-${string}` }>;
  readonly bytes: Uint8Array;
}

const movieRegions = (movie: SwfMovie) => {
  const region = (
    path: string,
    { metadata, bytes }: SwfPayload,
    derived = false,
  ) => ({
    path,
    byteOffset:
      movie.metadata.signature === "FWS" &&
      !derived &&
      "normalized_payload_offset" in metadata
        ? metadata.normalized_payload_offset
        : null,
    formatMetadata: metadata,
    bytes,
  });
  return [
    ...movie.binaryData.map((entry) =>
      region(
        `binary-data/${String(entry.metadata.character_id)}.${entry.metadata.nested_swf_signature === null ? "bin" : "swf"}`,
        entry,
      ),
    ),
    ...movie.scripts.map((entry, index) =>
      region(
        `scripts/${String(index + 1)}.${entry.metadata.tag_code === 72 || entry.metadata.tag_code === 82 ? "abc" : "avm1"}`,
        entry,
      ),
    ),
    ...movie.soundStreams.flatMap((stream, index) => {
      const base = `audio/streams/${String(index + 1)}`;
      const blocks = stream.blocks.map((entry) =>
        region(`${base}/${String(entry.metadata.frame)}.bin`, entry),
      );
      return stream.joined
        ? [
            region(
              base + (stream.joined.metadata.wave_rate_hz ? ".wav" : ".mp3"),
              stream.joined,
              true,
            ),
            ...blocks,
          ]
        : blocks;
    }),
    ...movie.sounds.map((entry) =>
      region(
        `audio/${String(entry.metadata.character_id)}.${entry.metadata.sound_format === 2 ? "mp3" : entry.metadata.wave_rate_hz === undefined ? "bin" : "wav"}`,
        entry,
        entry.metadata.wave_rate_hz !== undefined,
      ),
    ),
    ...movie.images.flatMap((entry, index) => {
      const prefix = "images/" + String(index + 1) + ".";
      const picture = region(
        prefix + (entry.metadata.image_format ?? "bin"),
        entry,
        entry.metadata.conversion === "png" ||
          entry.metadata.conversion === "jpeg" ||
          entry.metadata.normalized_removed_markers_offset !== undefined,
      );
      const images = [picture];
      if (entry.alpha) images.push(region(prefix + "alpha.zlib", entry.alpha));
      if (entry.alphaPng)
        images.push(region(prefix + "alpha.png", entry.alphaPng, true));
      return images;
    }),
    ...movie.shapes.map((entry, index) => {
      const svg = entry.metadata.conversion === "svg";
      return region(
        "shapes/" + String(index + 1) + (svg ? ".svg" : ".bin"),
        entry,
        svg,
      );
    }),
    ...movie.morphs.flatMap((pair, index) =>
      pair.map((entry) => {
        const endpoint = entry.metadata.morph_endpoint;
        const suffix = endpoint ? "." + endpoint + ".svg" : ".bin";
        return region(
          "morphs/" + String(index + 1) + suffix,
          entry,
          endpoint !== undefined,
        );
      }),
    ),
  ];
};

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
  describe: (movie) => {
    const limitations = [...movie.streamLimitations];
    if (movie.trailing.bytes)
      limitations.push(
        `${String(movie.trailing.bytes)} byte(s) after the SWF movie, starting at offset ${String(movie.trailing.offset)}, were not exposed as entries.`,
      );
    return {
      metadata: movie.metadata,
      regions: movieRegions(movie),
      coverage: readerCoverageFromLimitations(limitations),
    };
  },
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
