import { z } from "zod";
import { offset, sha256Hex, uint16, uint32, uint8 } from "./primitives.js";

export const FPGA_INLINE_REGISTER_WRITES_LIMIT = 64;
export const FPGA_INLINE_COMMENTS_LIMIT = 32;
export const FPGA_INLINE_OVERWRITTEN_FARS_LIMIT = 32;
export const FPGA_INLINE_MULTIBOOT_TARGETS_LIMIT = 16;

export const fpgaBitstreamVendorSchema = z.enum(["xilinx", "lattice"]);

export const fpgaBitstreamVariantSchema = z.enum([
  "xilinx-7series-bit",
  "xilinx-7series-bin",
  "lattice-ice40-bin",
]);

export const fpgaBitstreamFamilySchema = z.enum([
  "artix-7",
  "kintex-7",
  "virtex-7",
  "spartan-7",
  "zynq-7000",
  "7-series",
  "ice40",
  "unknown",
]);

const fpgaBitHeaderSchema = z.strictObject({
  design_name: z.string(),
  part_name: z.string(),
  build_date: z.string(),
  build_time: z.string(),
  payload_offset: offset,
  payload_length: offset,
});

const fpgaRegisterWriteSchema = z.strictObject({
  register: z.string().min(1),
  value: uint32,
  decoded: z.string().nullable(),
});

const fpgaMultibootTargetSchema = z.strictObject({
  start_address: uint32,
  rs_bits: uint8,
  rs_ts_b: z.boolean(),
});

const fpgaGeometrySchema = z.strictObject({
  width: offset,
  height: offset,
});

/** Root facts observed from a Xilinx 7-Series or Lattice iCE40 FPGA bitstream. */
export const fpgaBitstreamMetadataSchema = z.strictObject({
  kind: z.literal("fpga-bitstream"),
  vendor: fpgaBitstreamVendorSchema,
  variant: fpgaBitstreamVariantSchema,
  family: fpgaBitstreamFamilySchema,
  device_name: z.string().nullable(),
  idcode: uint32.nullable(),
  bit_order: z.enum(["normal", "bit-swapped"]),
  sync_offset: offset,
  header: fpgaBitHeaderSchema.nullable(),
  comments: z.array(z.string()).max(FPGA_INLINE_COMMENTS_LIMIT),
  omitted_comments: offset,
  packet_summary: z.strictObject({
    total_packets: offset,
    type1_packets: offset,
    type2_packets: offset,
    nop_packets: offset,
    register_writes: z
      .array(fpgaRegisterWriteSchema)
      .max(FPGA_INLINE_REGISTER_WRITES_LIMIT),
    omitted_register_writes: offset,
  }),
  frames: z.strictObject({
    frame_bytes: offset.nullable(),
    total_frames: offset,
    clb_frames: offset,
    bram_frames: offset,
    cfg_clb_frames: offset,
    other_frames: offset,
    duplicate_far_overwrites: offset,
    overwritten_fars: z.array(uint32).max(FPGA_INLINE_OVERWRITTEN_FARS_LIMIT),
    omitted_overwritten_fars: offset,
    cram_geometry: fpgaGeometrySchema.nullable(),
    bram_geometry: fpgaGeometrySchema.nullable(),
    bram_regions_extracted: offset,
  }),
  security: z.strictObject({
    encrypted: z.boolean(),
    key_source: z.enum(["efuse", "bbram", "none", "unknown"]),
    readback_security: z.enum([
      "none",
      "readback-disabled",
      "readback-and-reconfig-disabled",
      "unknown",
    ]),
    persist_enabled: z.boolean().nullable(),
    config_fallback_disabled: z.boolean().nullable(),
    icap_select: z.enum(["top", "bottom"]).nullable(),
    cbc_iv_present: z.boolean(),
    cbc_iv_hex: z.string().nullable(),
    ctl0_raw: uint32.nullable(),
    ctl1_raw: uint32.nullable(),
    cor0_raw: uint32.nullable(),
    cor1_raw: uint32.nullable(),
    crc_status: z.enum(["valid", "invalid", "absent", "present-unverified"]),
  }),
  boot: z.strictObject({
    multiboot_targets: z
      .array(fpgaMultibootTargetSchema)
      .max(FPGA_INLINE_MULTIBOOT_TARGETS_LIMIT),
    omitted_multiboot_targets: offset,
    iprog_triggered: z.boolean(),
    warmboot: z.enum(["enabled", "disabled"]).nullable(),
    nosleep: z.enum(["enabled", "disabled"]).nullable(),
    freqrange: z.enum(["low", "medium", "high"]).nullable(),
  }),
  terminated: z.boolean(),
  trailing_bytes: offset,
  trailing_padding_only: z.boolean(),
});

export type FpgaBitstreamMetadata = z.infer<typeof fpgaBitstreamMetadataSchema>;

export const fpgaBitstreamEntryRoleSchema = z.enum([
  "config-registers",
  "fabric-frames",
  "bram-region",
  "multiboot-image",
  "encrypted-payload",
  "trailing-payload",
]);

const fpgaBramRegionLocationSchema = z.strictObject({
  primitive: z.enum(["ramb18", "ice40-ebr"]),
  bank: uint8.nullable(),
  slot: uint16.nullable(),
  far_base: uint32.nullable(),
  half: z.enum(["top", "bottom"]).nullable(),
  row: uint8.nullable(),
  column: uint16.nullable(),
  tile_index: uint8.nullable(),
  y_index: uint8.nullable(),
  non_zero_bytes: offset,
});

/** Per-entry facts for one decoded FPGA bitstream region. */
export const fpgaBitstreamEntryMetadataSchema = z.strictObject({
  kind: z.literal("fpga-bitstream-entry"),
  role: fpgaBitstreamEntryRoleSchema,
  vendor: fpgaBitstreamVendorSchema,
  bram: fpgaBramRegionLocationSchema.nullable(),
  has_parity_bits: z.boolean(),
  parity_sha256: sha256Hex.nullable(),
  overwrite_count: offset,
});

export type FpgaBitstreamEntryMetadata = z.infer<
  typeof fpgaBitstreamEntryMetadataSchema
>;
