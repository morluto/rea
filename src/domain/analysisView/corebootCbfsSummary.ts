import { z } from "zod";
import {
  COREBOOT_CBFS_ARCHITECTURES,
  type CorebootCbfsMetadata,
} from "../formatMetadata/corebootCbfsMetadata.js";

/** Compact summary projection for Coreboot CBFS/FMAP root metadata. */
export const corebootCbfsSummaryMetadataSchema = z.strictObject({
  kind: z.literal("coreboot-cbfs-summary"),
  has_fmap: z.boolean(),
  fmap_name: z.string().nullable(),
  fmap_area_count: z.number().int().nonnegative().nullable(),
  architecture: z.enum(COREBOOT_CBFS_ARCHITECTURES).nullable(),
  rom_size: z.number().int().nonnegative().nullable(),
  cbfs_alignment: z.number().int().positive(),
  file_count: z.number().int().nonnegative(),
  exposed_file_count: z.number().int().nonnegative(),
  omitted_file_count: z.number().int().nonnegative(),
  empty_entry_count: z.number().int().nonnegative(),
  deleted_entry_count: z.number().int().nonnegative(),
  compressed_file_count: z.number().int().nonnegative(),
  stage_count: z.number().int().nonnegative(),
  payload_count: z.number().int().nonnegative(),
});

export type CorebootCbfsSummaryMetadata = z.infer<
  typeof corebootCbfsSummaryMetadataSchema
>;

export const summarizeCorebootCbfs = (
  metadata: CorebootCbfsMetadata,
): CorebootCbfsSummaryMetadata => ({
  kind: "coreboot-cbfs-summary",
  has_fmap: metadata.fmap !== null,
  fmap_name: metadata.fmap?.name ?? null,
  fmap_area_count: metadata.fmap?.area_count ?? null,
  architecture: metadata.master_header?.architecture ?? null,
  rom_size: metadata.master_header?.rom_size ?? null,
  cbfs_alignment: metadata.cbfs_alignment,
  file_count: metadata.file_count,
  exposed_file_count: metadata.exposed_file_count,
  omitted_file_count: metadata.omitted_file_count,
  empty_entry_count: metadata.empty_entry_count,
  deleted_entry_count: metadata.deleted_entry_count,
  compressed_file_count: metadata.compressed_file_count,
  stage_count: metadata.stage_count,
  payload_count: metadata.payload_count,
});
