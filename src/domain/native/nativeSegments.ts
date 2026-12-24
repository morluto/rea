import { z } from "zod";
import { ok, type Result } from "../result.js";
import { AnalysisOutputError } from "../analysisErrorCore.js";
import type { JsonValue } from "../jsonValue.js";
import { invalidNativeOutput } from "./nativeProviderOutput.js";
import { addressDistance } from "./addressCoordinate.js";

const baseSegment = z.object({
  name: z.string(),
  start: z.string(),
  end: z.string(),
  readable: z.boolean().nullable(),
  writable: z.boolean().nullable(),
  executable: z.boolean().nullable(),
});

export interface SegmentSummary extends Readonly<z.infer<typeof baseSegment>> {
  readonly image_base?: string;
  readonly address_space?: string;
}

const availableMemoryPermissions = z.object({
  available: z.literal(true),
  source: z.literal("ghidra-memory-block"),
});

const nativeMemoryRegionSchema = baseSegment.extend({
  permissions: z.discriminatedUnion("available", [
    z.object({ available: z.literal(false), reason: z.string() }),
    availableMemoryPermissions,
  ]),
  provenance: z.enum([
    "hopper-public-python-api",
    "ghidra-memory-block",
    "radare2-segment",
  ]),
  address_space: z.string().optional(),
  image_base: z.string().optional(),
  initialized: z.boolean().optional(),
  overlay: z.boolean().optional(),
});

export const nativeSegmentListSchema = z.array(
  nativeMemoryRegionSchema.extend({
    sections: z.array(nativeMemoryRegionSchema),
  }),
);

const segmentSchema = baseSegment.extend({
  image_base: z.string().min(1).exactOptional(),
  address_space: z.string().min(1).exactOptional(),
});
export const parseSegments = (
  value: JsonValue,
  operation = "list_segments",
): Result<readonly SegmentSummary[], AnalysisOutputError> => {
  const parsed = z.array(segmentSchema).safeParse(value);
  return parsed.success
    ? ok(parsed.data)
    : invalidNativeOutput(operation, "segment list", parsed.error);
};

export const parseSegmentImageBase = (
  segments: readonly SegmentSummary[],
): string | undefined => {
  const base = segments[0]?.image_base;
  return base !== undefined &&
    segments.every((segment) => segment.image_base === base)
    ? base
    : undefined;
};

export const projectBinaryOverview = (input: {
  readonly document: string;
  readonly procedure_count: number;
  readonly string_count: number;
  readonly segments?: readonly SegmentSummary[];
}): JsonValue => {
  const { document, procedure_count, string_count, segments } = input;
  const imageBase =
    segments === undefined ? undefined : parseSegmentImageBase(segments);
  return {
    document,
    ...(imageBase === undefined ? {} : { image_base: imageBase }),
    ...(segments === undefined
      ? {}
      : {
          segments: segments.map(
            ({ name, start, end, image_base, address_space }) => ({
              name,
              start,
              end,
              length: addressDistance(start, end),
              ...(image_base === undefined ? {} : { image_base }),
              ...(address_space === undefined ? {} : { address_space }),
            }),
          ),
          segment_count: segments.length,
        }),
    procedure_count,
    string_count,
  };
};
