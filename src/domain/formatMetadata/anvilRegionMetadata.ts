import { z } from "zod";

import { offset, uint32, uint8 } from "./primitives.js";

const chunkCoordinate = z.number().int().min(0).max(31);

export const anvilCompressionSchema = z.enum([
  "gzip",
  "zlib",
  "none",
  "lz4",
  "custom",
  "unknown",
]);
export type AnvilCompression = z.infer<typeof anvilCompressionSchema>;

export const anvilRegionMetadataSchema = z.strictObject({
  kind: z.literal("anvil-region"),
  file_size: offset,
  sector_count: offset,
  free_sector_count: offset,
  located_chunk_count: offset,
  listed_chunk_count: offset,
  external_chunks: z
    .array(
      z.strictObject({
        x: chunkCoordinate,
        z: chunkCoordinate,
        compression_type: uint8,
        compression: anvilCompressionSchema,
      }),
    )
    .max(1024),
});
export type AnvilRegionMetadata = z.infer<typeof anvilRegionMetadataSchema>;

export const anvilChunkMetadataSchema = z.strictObject({
  kind: z.literal("anvil-chunk"),
  x: chunkCoordinate,
  z: chunkCoordinate,
  sector_offset: offset,
  sector_count: uint8,
  timestamp: uint32,
  compression_type: uint8,
  compression: anvilCompressionSchema,
});
export type AnvilChunkMetadata = z.infer<typeof anvilChunkMetadataSchema>;
