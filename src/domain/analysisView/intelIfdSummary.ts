import { z } from "zod";
import {
  INTEL_IFD_PAYLOAD_HINTS,
  INTEL_IFD_REGION_TYPES,
  type IntelIfdMetadata,
} from "../formatMetadata/intelIfdMetadata.js";

/** Compact summary projection for Intel IFD root metadata inside analysis views. */
export const intelIfdSummaryMetadataSchema = z.strictObject({
  kind: z.literal("intel-ifd-summary"),
  ifd_version: z.enum(["v1", "v2"]),
  declared_image_bytes: z.number().int().nonnegative(),
  component_count: z.number().int().min(1).max(4),
  active_region_count: z.number().int().nonnegative(),
  exposed_region_count: z.number().int().nonnegative(),
  missing_or_truncated_region_count: z.number().int().nonnegative(),
  overlapping_region_pairs: z.number().int().nonnegative(),
  master_count: z.number().int().nonnegative(),
  vscc_entry_count: z.number().int().nonnegative(),
  descriptor_locked: z.boolean().nullable(),
  me_region_host_readable: z.boolean().nullable(),
  me_region_host_writable: z.boolean().nullable(),
  me_can_write_bios: z.boolean().nullable(),
  bios_region_payload_hint: z.enum(INTEL_IFD_PAYLOAD_HINTS).nullable(),
  me_fpt_signature_present: z.boolean().nullable(),
  active_regions: z.array(z.enum(INTEL_IFD_REGION_TYPES)),
});

export type IntelIfdSummaryMetadata = z.infer<
  typeof intelIfdSummaryMetadataSchema
>;

export const summarizeIntelIfd = (
  metadata: IntelIfdMetadata,
): IntelIfdSummaryMetadata => ({
  kind: "intel-ifd-summary",
  ifd_version: metadata.ifd_version,
  declared_image_bytes: metadata.declared_image_bytes,
  component_count: metadata.component_count,
  active_region_count: metadata.active_region_count,
  exposed_region_count: metadata.exposed_region_count,
  missing_or_truncated_region_count: metadata.missing_or_truncated_region_count,
  overlapping_region_pairs: metadata.overlapping_region_pairs,
  master_count: metadata.masters.length,
  vscc_entry_count:
    metadata.vscc_entries.length + metadata.omitted_vscc_entries,
  descriptor_locked: metadata.security.descriptor_locked,
  me_region_host_readable: metadata.security.me_region_host_readable,
  me_region_host_writable: metadata.security.me_region_host_writable,
  me_can_write_bios: metadata.security.me_can_write_bios,
  bios_region_payload_hint: metadata.security.bios_region_payload_hint,
  me_fpt_signature_present: metadata.security.me_fpt_signature_present,
  active_regions: metadata.regions.map((r) => r.region_type),
});
