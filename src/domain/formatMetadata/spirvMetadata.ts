import { z } from "zod";
import { uint8, uint16, uint32, offset } from "./primitives.js";

const namedId = z.strictObject({ id: uint32, name: z.string() });
export const spirvMetadataSchema = z.strictObject({
  kind: z.literal("spirv"),
  endianness: z.enum(["little", "big"]),
  version: z.strictObject({
    major: uint8,
    minor: uint8,
    formatted: z.string(),
  }),
  generator_magic: uint32,
  generator_tool_id: uint16,
  generator_version: uint16,
  bound: uint32,
  schema: uint32,
  capabilities: z.array(namedId),
  extensions: z.array(z.string()),
  entry_points: z.array(
    z.strictObject({
      execution_model: namedId,
      entry_point_id: uint32,
      name: z.string(),
    }),
  ),
});
export const spirvInstructionsMetadataSchema = z.strictObject({
  kind: z.literal("spirv-instructions"),
  offset,
  size: offset,
  examined_words: offset,
});
export type SpirvMetadata = z.infer<typeof spirvMetadataSchema>;
