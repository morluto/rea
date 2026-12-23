import { z } from "zod";
import { digestSchema } from "../digests.js";
import { absoluteLocalPathStringSchema } from "../localPath.js";

const count = z.number().int().nonnegative();

export const inspectLabviewArtifactInputSchema = z.strictObject({
  path: absoluteLocalPathStringSchema.describe(
    "Absolute filesystem path to a LabVIEW RSRC file (.vi, .ctl, .llb) or a LabVIEW-built PE",
  ),
});

export const labviewSectionCodingSchema = z.enum([
  "none",
  "zlib",
  "xor",
  "unknown",
]);

export const labviewSectionSchema = z.strictObject({
  index: z.number().int(),
  name: z.string().nullable(),
  stored_bytes: count,
  decoded_bytes: count.nullable(),
  coding: labviewSectionCodingSchema,
});

export const labviewBlockSchema = z.strictObject({
  identifier: z.string().length(4),
  sections: z.array(labviewSectionSchema),
});

export const labviewPresenceSchema = z.enum(["present", "absent", "unknown"]);
export type LabviewArtifactPresence = z.infer<typeof labviewPresenceSchema>;

export const labviewVersionCoverageSchema = z.enum([
  "observed",
  "absent",
  "unknown",
]);

export const labviewArtifactSchema = z.strictObject({
  artifact: z.strictObject({
    path: z.string(),
    sha256: digestSchema,
    bytes: count,
  }),
  container: z.strictObject({
    kind: z.enum(["rsrc", "pe-rcdata-rsrc"]),
    embedded_containers: z.number().int().positive(),
    file_offset: count,
    format_version: count,
    file_type: z.string().length(4),
    creator: z.string().length(4),
    data_offset: count,
    data_bytes: count,
    info_offset: count,
    info_bytes: count,
  }),
  labview_version: z.string().nullable(),
  version_coverage: labviewVersionCoverageSchema,
  block_diagram: labviewPresenceSchema,
  front_panel: labviewPresenceSchema,
  blocks: z.array(labviewBlockSchema),
  limitations: z.array(z.string()),
});

export type InspectLabviewArtifactInput = z.infer<
  typeof inspectLabviewArtifactInputSchema
>;
export type LabviewArtifact = z.infer<typeof labviewArtifactSchema>;

export const LABVIEW_RSRC_MAGIC = "RSRC\r\n";
export const LABVIEW_RSRC_HEADER_BYTES = 32;

export const startsWithLabviewRsrcMagic = (bytes: Uint8Array): boolean =>
  bytes.length > 0 &&
  LABVIEW_RSRC_MAGIC.startsWith(
    Buffer.from(
      bytes.buffer,
      bytes.byteOffset,
      Math.min(bytes.length, LABVIEW_RSRC_MAGIC.length),
    ).toString("latin1"),
  );

export const hasLabviewRsrcHeader = (
  prefix: Uint8Array,
  fileSize: number,
): boolean =>
  prefix.length >= Math.min(fileSize, LABVIEW_RSRC_MAGIC.length) &&
  startsWithLabviewRsrcMagic(prefix);
