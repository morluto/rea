import { z } from "zod";

export const INTEL_IFD_REGION_TYPES = [
  "flash-descriptor",
  "bios",
  "intel-me",
  "gbe",
  "platform-data",
  "device-exp1",
  "bios2",
  "reserved-7",
  "ec",
  "device-exp2",
  "ie",
  "10gbe-0",
  "10gbe-1",
  "reserved-13",
  "reserved-14",
  "ptt",
] as const;

export type IntelIfdRegionType = (typeof INTEL_IFD_REGION_TYPES)[number];

export const INTEL_IFD_MASTER_ROLES = [
  "host-bios",
  "intel-me",
  "gbe",
  "device-exp",
  "ec",
  "ie",
] as const;

export type IntelIfdMasterRole = (typeof INTEL_IFD_MASTER_ROLES)[number];

export const INTEL_IFD_PAYLOAD_HINTS = [
  "uefi",
  "coreboot-cbfs",
  "intel-me-fpt",
  "empty-erased",
  "unknown",
] as const;

export type IntelIfdPayloadHint = (typeof INTEL_IFD_PAYLOAD_HINTS)[number];

export const intelIfdRegionSummarySchema = z.strictObject({
  region_index: z.number().int().min(0).max(15),
  region_type: z.enum(INTEL_IFD_REGION_TYPES),
  logical_path: z.string().min(1).nullable(),
  base_address: z.number().int().nonnegative(),
  limit_address: z.number().int().nonnegative(),
  size_bytes: z.number().int().nonnegative(),
  present_in_file: z.boolean(),
  truncated_in_file: z.boolean(),
  flreg_raw: z.number().int().nonnegative(),
});

export type IntelIfdRegionSummary = z.infer<typeof intelIfdRegionSummarySchema>;

export const intelIfdMasterAccessSchema = z.strictObject({
  master_index: z.number().int().min(1).max(6),
  role: z.enum(INTEL_IFD_MASTER_ROLES),
  flmstr_raw: z.number().int().nonnegative(),
  requester_id: z.number().int().min(0).max(0xffff).nullable(),
  read_regions: z.array(z.enum(INTEL_IFD_REGION_TYPES)),
  write_regions: z.array(z.enum(INTEL_IFD_REGION_TYPES)),
});

export type IntelIfdMasterAccess = z.infer<typeof intelIfdMasterAccessSchema>;

export const intelIfdVsccEntrySchema = z.strictObject({
  jid_raw: z.number().int().nonnegative(),
  vscc_raw: z.number().int().nonnegative(),
  vendor_id: z.string().regex(/^0x[0-9a-f]{2}$/u),
  device_id: z.string().regex(/^0x[0-9a-f]{4}$/u),
});

export type IntelIfdVsccEntry = z.infer<typeof intelIfdVsccEntrySchema>;

export const intelIfdMetadataSchema = z.strictObject({
  kind: z.literal("intel-ifd"),
  ifd_version: z.enum(["v1", "v2"]),
  signature_offset: z.number().int().nonnegative(),
  descriptor_bytes: z.number().int().positive(),
  declared_image_bytes: z.number().int().nonnegative(),
  component_count: z.number().int().min(1).max(4),
  component_densities_bytes: z.array(z.number().int().positive().nullable()),
  region_slot_count: z.number().int().min(1).max(16),
  active_region_count: z.number().int().nonnegative(),
  exposed_region_count: z.number().int().nonnegative(),
  missing_or_truncated_region_count: z.number().int().nonnegative(),
  overlapping_region_pairs: z.number().int().nonnegative(),
  flmap0_raw: z.number().int().nonnegative(),
  flmap1_raw: z.number().int().nonnegative(),
  flmap2_raw: z.number().int().nonnegative(),
  flcomp_raw: z.number().int().nonnegative(),
  flill_raw: z.number().int().nonnegative(),
  pch_strap_count: z.number().int().nonnegative(),
  vscc_entries: z.array(intelIfdVsccEntrySchema),
  omitted_vscc_entries: z.number().int().nonnegative(),
  security: z.strictObject({
    descriptor_locked: z.boolean().nullable(),
    me_region_host_readable: z.boolean().nullable(),
    me_region_host_writable: z.boolean().nullable(),
    me_can_write_bios: z.boolean().nullable(),
    bios_region_payload_hint: z.enum(INTEL_IFD_PAYLOAD_HINTS).nullable(),
    me_fpt_signature_present: z.boolean().nullable(),
  }),
  masters: z.array(intelIfdMasterAccessSchema),
  regions: z.array(intelIfdRegionSummarySchema),
});

export type IntelIfdMetadata = z.infer<typeof intelIfdMetadataSchema>;

export const intelIfdEntryMetadataSchema = z.strictObject({
  kind: z.literal("intel-ifd-entry"),
  region_index: z.number().int().min(0).max(15),
  region_type: z.enum(INTEL_IFD_REGION_TYPES),
  base_address: z.number().int().nonnegative(),
  limit_address: z.number().int().nonnegative(),
  host_readable: z.boolean().nullable(),
  host_writable: z.boolean().nullable(),
  me_readable: z.boolean().nullable(),
  me_writable: z.boolean().nullable(),
  payload_hint: z.enum(INTEL_IFD_PAYLOAD_HINTS).nullable(),
});

export type IntelIfdEntryMetadata = z.infer<typeof intelIfdEntryMetadataSchema>;
