import { z } from "zod";
import {
  IMAGE4_COMPRESSIONS,
  IMAGE4_MAX_ELEMENTS,
  IMAGE4_MAX_PROPERTIES,
  IMAGE4_MAX_STRING_BYTES,
  IMAGE4_PAYLOAD_MAGICS,
} from "../apple/image4.js";
import { completeOrUnknownCoverageSchema } from "../coverage.js";
import {
  MCUBOOT_FLAG_NAMES,
  MCUBOOT_INLINE_TLV_LIMIT,
  MCUBOOT_MAGIC,
} from "../firmware/mcuboot.js";
import { MATTER_OTA_FILE_IDENTIFIER } from "../firmware/matterOta.js";
import {
  ZIGBEE_OTA_FILE_IDENTIFIER,
  ZIGBEE_OTA_INLINE_SUB_ELEMENT_LIMIT,
} from "../firmware/zigbeeOta.js";
import { QUALCOMM_MBN_INLINE_SEGMENT_HASH_LIMIT } from "../qualcommMbnImage.js";
import {
  byteRange,
  offset,
  sha256Hex,
  uint8,
  uint16,
  uint32,
} from "./primitives.js";

export const uf2MetadataSchema = z.strictObject({
  kind: z.literal("uf2"),
  block_count: offset,
  trailing_bytes: offset,
  invalid_block_count: offset,
  flash_block_count: offset,
  not_main_flash_block_count: offset,
  file_container_block_count: offset,
  md5_block_count: offset,
  extension_tag_block_count: offset,
  family_count: offset,
  family_name_registry: z.string(),
  numbering_group_count: offset,
  missing_block_count: offset,
  ambiguous_numbering_group_count: offset,
  repeated_block_count: offset,
  out_of_order_block_count: offset,
  block_number_out_of_range_count: offset,
  region_count: offset,
  data_bytes: offset,
  duplicate_bytes: offset,
});
export type Uf2Metadata = z.infer<typeof uf2MetadataSchema>;

export const uf2RegionMetadataSchema = z.strictObject({
  kind: z.literal("uf2-region"),
  family_id: uint32.nullable(),
  family_name: z.string().nullable(),
  start_address: uint32,
  end_address: uint32,
  length: offset,
  block_count: offset,
  first_file_block: offset,
  last_file_block: offset,
});

export const dfuSeMetadataSchema = z.strictObject({
  kind: z.literal("dfuse"),
  image_size: uint32,
  target_count: uint32,
  element_count: offset,
  empty_element_count: offset,
  overlapping_element_count: offset,
  data_bytes: offset,
  device_version: uint32,
  product_id: uint32,
  vendor_id: uint32,
  suffix_crc: uint32,
  computed_crc: uint32,
});
export type DfuSeMetadata = z.infer<typeof dfuSeMetadataSchema>;

export const dfuSeElementMetadataSchema = z.strictObject({
  kind: z.literal("dfuse-element"),
  target_index: uint32,
  alternate_setting: uint32,
  target_name: z.string().nullable(),
  element_index: uint32,
  start_address: uint32,
  end_address: uint32,
  length: offset,
});

export const hexRecordsMetadataSchema = z.strictObject({
  kind: z.literal("hex-records"),
  encoding: z.enum(["intel-hex", "srec"]),
  variant: z
    .enum(["I8HEX", "I16HEX", "I32HEX", "S19", "S28", "S37", "mixed"])
    .nullable(),
  line_count: offset,
  record_count: offset,
  data_record_count: offset,
  data_bytes: offset,
  duplicate_bytes: offset,
  region_count: offset,
  lowest_address: uint32.nullable(),
  highest_address: uint32.nullable(),
  termination: z.enum(["present", "absent"]),
  start_address: uint32.nullable(),
  start_address_record: z.enum(["05", "S7", "S8", "S9"]).nullable(),
  start_segment_cs: uint32.nullable(),
  start_segment_ip: uint32.nullable(),
  header_hex: z
    .string()
    .regex(/^(?:[0-9a-f]{2}){0,252}$/u)
    .nullable(),
  header_text: z.string().nullable(),
  declared_data_record_count: uint32.nullable(),
});
export type HexRecordsMetadata = z.infer<typeof hexRecordsMetadataSchema>;

export const hexRecordRegionMetadataSchema = z.strictObject({
  kind: z.literal("hex-record-region"),
  start_address: uint32,
  end_address: uint32,
  length: offset,
  record_count: offset,
  first_line: offset,
  last_line: offset,
});

export const fitMetadataSchema = z.strictObject({
  kind: z.literal("fit"),
  fdt_version: uint32,
  fdt_totalsize: offset,
  external_data_base: offset,
  description: z.string().nullable(),
  timestamp: uint32.nullable(),
  address_cells: uint32.nullable(),
  default_configuration: z.string().nullable(),
  configurations: z.array(
    z.strictObject({
      name: z.string(),
      description: z.string().nullable(),
      kernel: z.array(z.string()),
      firmware: z.array(z.string()),
      fdt: z.array(z.string()),
      ramdisk: z.array(z.string()),
      loadables: z.array(z.string()),
      signature_count: uint32,
      signatures_unreadable: uint32,
      unresolved_reference_count: uint32,
      signature_algorithms: z.array(z.string()),
    }),
  ),
});
export type FitMetadata = z.infer<typeof fitMetadataSchema>;

export const fitImageMetadataSchema = z.strictObject({
  kind: z.literal("fit-image"),
  index: uint32,
  name: z.string(),
  description: z.string().nullable(),
  type: z.string().nullable(),
  arch: z.string().nullable(),
  os: z.string().nullable(),
  compression: z.string().nullable(),
  load: z.string().nullable(),
  entry: z.string().nullable(),
  data_source: z.enum(["embedded", "data-offset", "data-position"]),
  declared_offset: uint32.nullable(),
  image_data: z.string().nullable(),
  cipher_present: z.boolean(),
  cipher_algo: z.string().nullable(),
  unreadable_fields: z.array(
    z.enum([
      "description",
      "type",
      "arch",
      "os",
      "compression",
      "load",
      "entry",
      "cipher_algo",
    ]),
  ),
  hash_algorithms: z.array(z.string()),
  hashes_verified: uint32,
  hashes_unverified: uint32,
  signature_count: uint32,
  signatures_unreadable: uint32,
  signature_algorithms: z.array(z.string()),
});
export type FitImageMetadata = z.infer<typeof fitImageMetadataSchema>;

const espChipFactsSchema = z.strictObject({
  target: z.string(),
  isa: z.enum(["xtensa", "riscv"]),
  source: z.string(),
});

export const espAppDescriptorSchema = z.strictObject({
  kind: z.literal("app"),
  offset,
  observed_length: z.int().min(4).max(256),
  secure_version: uint32.nullable(),
  version: z.string().nullable(),
  project_name: z.string().nullable(),
  time: z.string().nullable(),
  date: z.string().nullable(),
  idf_ver: z.string().nullable(),
  app_elf_sha256: sha256Hex.nullable(),
  min_efuse_blk_rev_full: uint16.nullable(),
  max_efuse_blk_rev_full: uint16.nullable(),
  mmu_page_size: uint8.nullable(),
  spi_flash_mode: uint8.nullable(),
});

export const espBootloaderDescriptorSchema = z.strictObject({
  kind: z.literal("bootloader"),
  offset,
  secure_version: uint8,
  version: uint32,
  idf_ver: z.string().nullable(),
  date_time: z.string().nullable(),
});

const espImageChecksumSchema = () =>
  z.strictObject({
    offset: offset.nullable(),
    stored: uint8.nullable(),
    computed: uint8.nullable(),
    status: z.enum(["valid", "invalid", "unavailable"]),
  });

export const espImageMetadataSchema = z.strictObject({
  kind: z.literal("esp-image"),
  header: z.strictObject({
    segment_count: uint8,
    spi_mode: uint8,
    spi_speed: uint8,
    spi_size: uint8,
    entry_addr: uint32,
    wp_pin: uint8,
    spi_pin_drv: z.string().regex(/^[0-9a-f]{6}$/u),
    chip_id: uint16,
    min_chip_rev: uint8,
    min_chip_rev_full: uint16,
    max_chip_rev_full: uint16,
    reserved: z.string().regex(/^[0-9a-f]{8}$/u),
    hash_appended: z.boolean(),
  }),
  chip: espChipFactsSchema.nullable(),
  checksum: espImageChecksumSchema(),
  appended_sha256: z.strictObject({
    offset: offset.nullable(),
    stored: sha256Hex.nullable(),
    computed: sha256Hex.nullable(),
    status: z.enum(["valid", "invalid", "unavailable", "not-appended"]),
  }),
  image_end: offset.nullable(),
  signature_sector_offset: offset.nullable(),
  undescribed_trailing: z.array(byteRange),
  descriptor: z
    .discriminatedUnion("kind", [
      espAppDescriptorSchema,
      espBootloaderDescriptorSchema,
    ])
    .nullable(),
  flash_dump: z
    .strictObject({ flash_offset: uint32, table_file_offset: offset })
    .nullable(),
});
export type EspImageMetadata = z.infer<typeof espImageMetadataSchema>;

export const esp8266ImageMetadataSchema = z.strictObject({
  kind: z.literal("esp8266-image"),
  header: z.strictObject({
    segment_count: uint8,
    spi_mode: uint8,
    spi_speed: uint8,
    spi_size: uint8,
    entry_addr: uint32,
  }),
  checksum: espImageChecksumSchema(),
  image_end: offset.nullable(),
  undescribed_trailing: z.array(byteRange),
});
export type Esp8266ImageMetadata = z.infer<typeof esp8266ImageMetadataSchema>;

export const espImageSegmentMetadataSchema = z.strictObject({
  kind: z.literal("esp-image-segment"),
  index: uint8,
  load_addr: uint32,
  data_len: uint32,
  header_offset: offset,
  classification: z.enum(["mapped", "loaded", "not-loaded", "unknown"]),
});
export type EspImageSegmentMetadata = z.infer<
  typeof espImageSegmentMetadataSchema
>;

export const espImageSignatureBlockMetadataSchema = z.strictObject({
  kind: z.literal("esp-image-signature-block"),
  index: uint8,
  version: uint8,
  scheme: z.enum(["rsa", "ecdsa"]).nullable(),
  sha_version: uint8.nullable(),
  curve_id: uint8.nullable(),
  digest_algorithm: z.enum(["sha256", "sha384"]).nullable(),
  image_digest: z
    .string()
    .regex(/^(?:[0-9a-f]{64}|[0-9a-f]{96})$/u)
    .nullable(),
  image_digest_matches: z.boolean().nullable(),
  public_key_sha256: sha256Hex.nullable(),
  signature_status: z.literal("unverified"),
});
export type EspImageSignatureBlockMetadata = z.infer<
  typeof espImageSignatureBlockMetadataSchema
>;

export const espFlashPartitionMetadataSchema = z.strictObject({
  kind: z.literal("esp-flash-partition"),
  index: uint8,
  label: z.string().nullable(),
  label_hex: z
    .string()
    .regex(/^(?:[0-9a-f]{2}){1,16}$/u)
    .nullable(),
  type: uint8,
  subtype: uint8,
  type_name: z.string().nullable(),
  subtype_name: z.string().nullable(),
  flash_address: uint32,
  size: uint32,
  encrypted: z.boolean(),
  readonly: z.boolean(),
  unknown_flags: uint32,
  written_offset: uint32.nullable(),
  written_end: uint32.nullable(),
  written_bytes: uint32.nullable(),
});

export const espFlashImageFactsSchema = z.strictObject({
  status: z.enum(["esp-image", "erased", "unrecognized"]),
  image: espImageMetadataSchema.nullable(),
  segments: z.array(espImageSegmentMetadataSchema),
  signature_blocks: z.array(espImageSignatureBlockMetadataSchema),
  coverage: completeOrUnknownCoverageSchema.nullable(),
  limitations: z.array(z.string()),
});

const espOtaRecordSchema = z.strictObject({
  index: z.union([z.literal(0), z.literal(1)]),
  ota_seq: uint32,
  seq_label: z.string().regex(/^[0-9a-f]{40}$/u),
  ota_state: uint32,
  state_name: z
    .enum(["new", "pending-verify", "valid", "invalid", "aborted", "undefined"])
    .nullable(),
  crc: uint32,
  crc_matches: z.boolean(),
  valid: z.boolean(),
});

export const espFlashImageMetadataSchema = z.strictObject({
  kind: z.literal("esp-flash-image"),
  flash_offset: z.strictObject({
    value: uint32,
    source: z.enum(["default", "caller"]),
  }),
  chip: espChipFactsSchema.nullable(),
  bootloader: z
    .strictObject({
      path: z.string(),
      flash_address: uint32,
      region_size: offset,
      facts: espFlashImageFactsSchema,
    })
    .nullable(),
  partition_table: z.strictObject({
    flash_address: uint32,
    method: z.enum(["default", "caller", "scan"]),
    partition_count: uint8,
    md5: z.strictObject({
      status: z.enum(["valid", "invalid", "absent"]),
      stored: z
        .string()
        .regex(/^[0-9a-f]{32}$/u)
        .nullable(),
      computed: z
        .string()
        .regex(/^[0-9a-f]{32}$/u)
        .nullable(),
      entries_after_checksum: uint8.exactOptional(),
    }),
  }),
  partitions_outside_dump: z.array(espFlashPartitionMetadataSchema),
  apps: z.array(
    z.strictObject({
      path: z.string(),
      partition_index: uint8,
      facts: espFlashImageFactsSchema,
    }),
  ),
  otadata: z
    .strictObject({
      partition_index: uint8,
      records: z.array(espOtaRecordSchema).max(2),
    })
    .nullable(),
  boot_selection: z.strictObject({
    basis: z.enum([
      "otadata",
      "factory-fallback",
      "ota_0-fallback",
      "no-otadata",
      "none",
      "unknown",
    ]),
    active_record: z.union([z.literal(0), z.literal(1)]).nullable(),
    slot: uint8.nullable(),
    partition_index: uint8.nullable(),
    assumptions: z.array(z.string()),
    running_partition: z.literal("unknown"),
  }),
  undescribed: z.array(byteRange),
});
export type EspFlashImageMetadata = z.infer<typeof espFlashImageMetadataSchema>;

export const uImageMetadataSchema = z.strictObject({
  kind: z.literal("uimage"),
  magic: z.literal(0x27051956),
  timestamp: uint32,
  timestamp_iso: z.string(),
  payload_size: uint32,
  load_address: uint32,
  entry_point: uint32,
  header_crc32: uint32,
  data_crc32: uint32,
  crc_verified: z.boolean(),
  os: z.number().int().min(0).max(255),
  os_name: z.string(),
  arch: z.number().int().min(0).max(255),
  arch_name: z.string(),
  type: z.number().int().min(0).max(255),
  type_name: z.string(),
  compression: z.number().int().min(0).max(255),
  compression_name: z.string(),
  name: z.string().nullable(),
  name_bytes_hex: z.string().regex(/^[0-9a-f]{64}$/u),
  sub_image_count: uint32,
});
export type UImageMetadata = z.infer<typeof uImageMetadataSchema>;

export const uImageEntryMetadataSchema = z.strictObject({
  kind: z.literal("uimage-entry"),
  role: z.enum(["payload", "sub-image"]),
  index: uint32,
});
export type UImageEntryMetadata = z.infer<typeof uImageEntryMetadataSchema>;

const ubiVolumeFacts = {
  id: z.number().int().min(0).max(127),
  name: z.string(),
  name_bytes_hex: z
    .string()
    .regex(/^(?:[0-9a-f]{2}){1,127}$/u)
    .nullable(),
  type: z.enum(["dynamic", "static"]),
  reserved_pebs: uint32,
  alignment: uint32,
  data_pad: uint32,
  update_marker: z.boolean(),
  flags: z.number().int().min(0).max(255),
  autoresize: z.boolean(),
  usable_leb_size: uint32,
  used_ebs: uint32.nullable(),
  mapped_leb_count: uint32,
  stale_leb_copy_count: uint32,
  missing_leb_count: uint32,
  first_missing_leb: uint32.nullable(),
  data_bytes: offset.nullable(),
  extractable: z.boolean(),
};

export const ubiImageMetadataSchema = z.strictObject({
  kind: z.literal("ubi-image"),
  magic: z.literal("UBI#"),
  version: z.literal(1),
  peb_size: offset,
  leb_size: offset,
  vid_header_offset: uint32,
  data_offset: uint32,
  image_seq: uint32,
  peb_count: uint32,
  mapped_peb_count: uint32,
  free_peb_count: uint32,
  erased_peb_count: uint32,
  corrupt_peb_count: uint32,
  layout_peb_count: uint32,
  stale_leb_copy_count: uint32,
  ignored_leb_count: uint32,
  min_erase_counter: offset.nullable(),
  max_erase_counter: offset.nullable(),
  volume_table_slots: z.number().int().min(0).max(128),
  volume_table_copies_found: z.number().int().min(0).max(2),
  volume_table_copies_valid: z.number().int().min(0).max(2),
  volume_table_copies_agree: z.boolean().nullable(),
  volume_table_source_leb: z.union([z.literal(0), z.literal(1)]),
  data_crc_verified: z.literal(false),
  volumes: z.array(z.strictObject({ ...ubiVolumeFacts, path: z.string() })),
});
export type UbiImageMetadata = z.infer<typeof ubiImageMetadataSchema>;

export const ubiVolumeMetadataSchema = z.strictObject({
  kind: z.literal("ubi-volume"),
  ...ubiVolumeFacts,
  source_ranges: z.array(
    z.strictObject({
      lnum: uint32,
      peb: uint32,
      offset,
      length: uint32,
    }),
  ),
});
export type UbiVolumeMetadata = z.infer<typeof ubiVolumeMetadataSchema>;

/**
 * uClinux bFLT flat header facts (all fields big-endian). Header offsets count
 * from the start of the file. Revision 4 relocation entries count from the
 * byte after the header and are listed up to a fixed inline count; the full
 * table stays extractable.
 */
export const bfltMetadataSchema = z.strictObject({
  kind: z.literal("bflt"),
  revision: uint32,
  entry: uint32,
  data_start: uint32,
  data_end: uint32,
  bss_end: uint32,
  stack_size: uint32,
  reloc_start: uint32,
  reloc_count: uint32,
  flags: uint32,
  flag_names: z.array(z.string()),
  unknown_flags: uint32,
  build_date: uint32.nullable(),
  build_date_iso: z.string().nullable(),
  compression: z.enum(["none", "gzip", "gzdata"]),
  text_size: offset.nullable(),
  data_size: offset.nullable(),
  bss_size: offset.nullable(),
  inflated_bytes: offset.nullable(),
  relocations: z.array(uint32),
  relocations_truncated: z.boolean(),
  out_of_range_relocation_count: offset.nullable(),
});
export type BfltMetadata = z.infer<typeof bfltMetadataSchema>;

export const bfltSegmentMetadataSchema = z.strictObject({
  kind: z.literal("bflt-segment"),
  segment: z.enum(["text", "data", "relocations", "compressed-body"]),
  image_offset: offset.nullable(),
  length: offset,
});
export type BfltSegmentMetadata = z.infer<typeof bfltSegmentMetadataSchema>;

const qualcommMbnRangeSchema = z.strictObject({
  offset,
  length: offset,
});

export const qualcommMbnMetadataSchema = z.strictObject({
  kind: z.literal("qualcomm-mbn"),
  layout: z.enum(["legacy", "elf"]),
  header: z
    .strictObject({
      version: z.union([z.literal(3), z.literal(5), z.literal(6)]),
      header_bytes: z.union([z.literal(40), z.literal(48)]),
      image_id: uint32,
      image_source: uint32.nullable(),
      image_source_name: z
        .enum(["nand", "nor", "emmc", "emmc-user"])
        .nullable(),
      image_destination: uint32.nullable(),
      image_size: uint32,
      code_size: uint32,
      signature_pointer: uint32,
      signature_size: uint32,
      certificate_chain_pointer: uint32,
      certificate_chain_size: uint32,
      metadata0_size: uint32.nullable(),
      qti_signature_size: uint32.nullable(),
      metadata1_size: uint32.nullable(),
      qti_certificate_chain_size: uint32.nullable(),
      ranges: z.strictObject({
        header: qualcommMbnRangeSchema,
        code: qualcommMbnRangeSchema,
        signature: qualcommMbnRangeSchema,
        certificate_chain: qualcommMbnRangeSchema,
        qti_signature: qualcommMbnRangeSchema.nullable(),
        qti_certificate_chain: qualcommMbnRangeSchema.nullable(),
        metadata0: qualcommMbnRangeSchema.nullable(),
        metadata1: qualcommMbnRangeSchema.nullable(),
      }),
    })
    .nullable(),
  elf: z
    .strictObject({
      elf_class: z.union([z.literal(32), z.literal(64)]),
      byte_order: z.enum(["little", "big"]),
      machine: uint16,
      program_header_count: uint16.nullable(),
      hash_segment_program_header: uint16.nullable(),
      hash_segment_offset: offset.nullable(),
      hash_segment_file_size: offset.nullable(),
      hash_size: z
        .union([z.literal(20), z.literal(32), z.literal(48)])
        .nullable(),
      hash_count: offset.nullable(),
      segment_hashes: z
        .array(
          z.strictObject({
            program_header: uint16,
            segment_type: uint8,
            file_offset: offset.nullable(),
            file_size: offset.nullable(),
            hash_offset: offset,
          }),
        )
        .max(QUALCOMM_MBN_INLINE_SEGMENT_HASH_LIMIT),
      omitted_segment_hashes: offset,
    })
    .nullable(),
});
export type QualcommMbnMetadata = z.infer<typeof qualcommMbnMetadataSchema>;

const image4Decimal = z.string().regex(/^-?(?:0|[1-9]\d{0,39})$/u);
const image4UnsignedDecimal = z.string().regex(/^(?:0|[1-9]\d{0,39})$/u);
const image4DigestHex = z.string().regex(/^(?:[0-9a-f]{2}){0,64}$/u);

/**
 * One manifest property. Integers are decimal strings so values wider than
 * the IEEE-754 safe range, such as ECID, survive. Octet strings longer than
 * 64 bytes are omitted rather than rendered.
 */
const image4PropertySchema = z.strictObject({
  name: z.string().min(1).max(IMAGE4_MAX_STRING_BYTES),
  value: z.discriminatedUnion("type", [
    z.strictObject({
      type: z.literal("integer"),
      decimal: image4Decimal,
    }),
    z.strictObject({
      type: z.literal("boolean"),
      value: z.boolean(),
    }),
    z.strictObject({
      type: z.literal("octet"),
      hex: image4DigestHex,
    }),
    z.strictObject({
      type: z.literal("omitted"),
      byte_length: offset,
    }),
  ]),
});

const image4ObjectSchema = z.strictObject({
  name: z.string().min(1).max(IMAGE4_MAX_STRING_BYTES),
  digest_hex: image4DigestHex.nullable(),
  properties: z.array(image4PropertySchema).max(IMAGE4_MAX_PROPERTIES),
});

const image4PayloadSchema = z.strictObject({
  type: z.string().min(1).max(IMAGE4_MAX_STRING_BYTES),
  description: z.string().max(IMAGE4_MAX_STRING_BYTES).nullable(),
  offset,
  length: offset,
  compression: z.enum(IMAGE4_COMPRESSIONS),
  uncompressed_size: offset.nullable(),
  payload_magic: z.enum(IMAGE4_PAYLOAD_MAGICS).nullable(),
  encrypted: z.boolean(),
  keybag_count: z.number().int().min(0).max(IMAGE4_MAX_ELEMENTS).nullable(),
  keybag_types: z.array(uint32).max(IMAGE4_MAX_ELEMENTS).nullable(),
});

const image4ManifestSchema = z.strictObject({
  version: image4UnsignedDecimal.nullable(),
  properties: z.array(image4PropertySchema).max(IMAGE4_MAX_PROPERTIES),
  objects: z.array(image4ObjectSchema).max(IMAGE4_MAX_ELEMENTS),
  signature_size: offset.nullable(),
  certificate_chain_size: offset.nullable(),
});

const image4RestoreSchema = z.strictObject({
  properties_present: z
    .array(z.string().min(1).max(IMAGE4_MAX_STRING_BYTES))
    .max(IMAGE4_MAX_PROPERTIES),
  values: z.literal("redacted"),
});

export const image4MetadataSchema = z.strictObject({
  kind: z.literal("apple-img4"),
  magic: z.enum(["IMG4", "IM4P", "IM4M"]),
  payload: image4PayloadSchema.nullable(),
  manifest: image4ManifestSchema.nullable(),
  restore_info: image4RestoreSchema.nullable(),
  trailing_bytes: offset.nullable(),
});
export type Image4Metadata = z.infer<typeof image4MetadataSchema>;

export const image4EntryMetadataSchema = z.strictObject({
  kind: z.literal("apple-img4-entry"),
  role: z.enum(["payload", "manifest", "restore-info"]),
  decoded: z.literal(false),
  encrypted: z.boolean(),
  compression: z.enum(IMAGE4_COMPRESSIONS),
});
export type Image4EntryMetadata = z.infer<typeof image4EntryMetadataSchema>;

const mcubootDigestHex = z
  .string()
  .regex(/^(?:[0-9a-f]{64}|[0-9a-f]{96}|[0-9a-f]{128})$/u);

export const mcubootMetadataSchema = z.strictObject({
  kind: z.literal("mcuboot"),
  magic: z.literal(MCUBOOT_MAGIC),
  load_address: uint32,
  header_size: uint16,
  protected_tlv_size: uint16,
  image_size: uint32,
  flags: uint32,
  flag_names: z.array(z.enum(MCUBOOT_FLAG_NAMES)),
  unknown_flags: uint32,
  version: z.strictObject({
    major: uint8,
    minor: uint8,
    revision: uint16,
    build_num: uint32,
    text: z.string(),
  }),
  pad1: uint32,
  encrypted: z.boolean(),
  compressed: z.boolean(),
  encryption_tlvs: z.array(z.string()),
  security_counter: uint32.nullable(),
  unprotected_tlv_size: uint16.nullable(),
  trailing_bytes: offset,
  trailing_erased_only: z.boolean(),
  digests: z.array(
    z.strictObject({
      area: z.enum(["protected", "unprotected"]),
      algorithm: z.enum(["sha256", "sha384", "sha512"]),
      declared: mcubootDigestHex,
      computed: mcubootDigestHex.nullable(),
      status: z.enum(["valid", "invalid", "encrypted-unverified"]),
    }),
  ),
  signatures: z.array(
    z.strictObject({
      area: z.enum(["protected", "unprotected"]),
      type: uint16,
      algorithm: z.string(),
      length: uint16,
      keyhash: mcubootDigestHex.nullable(),
      status: z.literal("unverified"),
    }),
  ),
  dependencies: z.array(
    z.strictObject({
      image_id: uint8,
      major: uint8,
      minor: uint8,
      revision: uint16,
      build_num: uint32,
      version_text: z.string(),
    }),
  ),
  tlv_records: z
    .array(
      z.strictObject({
        area: z.enum(["protected", "unprotected"]),
        index: uint16,
        type: uint16,
        type_name: z.string().nullable(),
        offset,
        length: uint16,
      }),
    )
    .max(MCUBOOT_INLINE_TLV_LIMIT),
  omitted_tlv_records: offset,
});
export type McubootMetadata = z.infer<typeof mcubootMetadataSchema>;

export const mcubootEntryMetadataSchema = z.strictObject({
  kind: z.literal("mcuboot-entry"),
  role: z.enum(["payload", "protected-tlv", "tlv"]),
});
export type McubootEntryMetadata = z.infer<typeof mcubootEntryMetadataSchema>;

export const zigbeeOtaMetadataSchema = z.strictObject({
  kind: z.literal("zigbee-ota"),
  file_identifier: z.literal(ZIGBEE_OTA_FILE_IDENTIFIER),
  header_version: uint16,
  header_length: uint16,
  field_control: uint16,
  unknown_field_control: uint16,
  manufacturer_code: uint16,
  image_type: uint16,
  image_type_name: z.string().nullable(),
  file_version: uint32,
  stack_version: uint16,
  stack_version_name: z.string().nullable(),
  header_string: z.string(),
  total_image_size: uint32,
  security_credential_version: uint8.nullable(),
  security_credential_version_name: z.string().nullable(),
  upgrade_file_destination: z
    .string()
    .regex(/^[0-9a-f]{16}$/u)
    .nullable(),
  minimum_hardware_version: uint16.nullable(),
  maximum_hardware_version: uint16.nullable(),
  unparsed_header_bytes: uint16,
  trailing_bytes: offset,
  sub_element_count: offset,
  sub_elements: z
    .array(
      z.strictObject({
        index: offset,
        tag: uint16,
        tag_name: z.string().nullable(),
        offset,
        length: uint32,
      }),
    )
    .max(ZIGBEE_OTA_INLINE_SUB_ELEMENT_LIMIT),
  omitted_sub_elements: offset,
});
export type ZigbeeOtaMetadata = z.infer<typeof zigbeeOtaMetadataSchema>;

export const zigbeeOtaEntryMetadataSchema = z.strictObject({
  kind: z.literal("zigbee-ota-entry"),
  index: offset,
  tag: uint16,
  tag_name: z.string().nullable(),
});
export type ZigbeeOtaEntryMetadata = z.infer<
  typeof zigbeeOtaEntryMetadataSchema
>;

export const matterOtaMetadataSchema = z.strictObject({
  kind: z.literal("matter-ota"),
  file_identifier: z.literal(MATTER_OTA_FILE_IDENTIFIER),
  total_size: offset,
  header_size: uint32,
  vendor_id: uint16,
  product_id: uint16,
  software_version: uint32,
  software_version_string: z.string(),
  payload_size: offset,
  min_applicable_software_version: uint32.nullable(),
  max_applicable_software_version: uint32.nullable(),
  release_notes_url: z.string().nullable(),
  release_notes_url_credentials_redacted: z.boolean(),
  image_digest_type: uint8,
  image_digest_algorithm: z.string().nullable(),
  image_digest: z.string().regex(/^(?:[0-9a-f]{2})*$/u),
  computed_digest: z
    .string()
    .regex(/^(?:[0-9a-f]{2})*$/u)
    .nullable(),
  digest_status: z.enum(["valid", "invalid", "unsupported-algorithm"]),
  unknown_header_tags: z.array(uint8),
  non_context_header_fields: offset,
  trailing_bytes: offset,
});
export type MatterOtaMetadata = z.infer<typeof matterOtaMetadataSchema>;

export const matterOtaEntryMetadataSchema = z.strictObject({
  kind: z.literal("matter-ota-entry"),
  role: z.literal("payload"),
});
export type MatterOtaEntryMetadata = z.infer<
  typeof matterOtaEntryMetadataSchema
>;

export const romfsMetadataSchema = z.strictObject({
  kind: z.literal("romfs"),
  volume_name: z.string().nullable(),
  volume_name_hex: z
    .string()
    .regex(/^(?:[0-9a-f]{2})+$/u)
    .nullable(),
  full_size: uint32,
  file_size: offset,
  trailing_bytes: offset,
  superblock_checksum: z.strictObject({
    declared: uint32,
    computed_sum: uint32.nullable(),
    valid: z.boolean(),
  }),
  first_header_offset: offset,
  directory_count: offset,
  file_count: offset,
  symlink_count: offset,
  hardlink_count: offset,
  special_node_count: offset,
  invalid_header_checksum_count: offset,
});
export type RomfsMetadata = z.infer<typeof romfsMetadataSchema>;

export const romfsEntryMetadataSchema = z.strictObject({
  kind: z.literal("romfs-entry"),
  header_offset: offset,
  entry_type: z.enum(["directory", "file", "symlink", "hardlink"]),
  spec_info: uint32,
  executable: z.boolean(),
  header_checksum_valid: z.boolean(),
  source_name: z.string(),
  source_name_bytes_hex: z
    .string()
    .regex(/^(?:[0-9a-f]{2})+$/u)
    .exactOptional(),
  hardlink_target: z.string().nullable().exactOptional(),
});
export type RomfsEntryMetadata = z.infer<typeof romfsEntryMetadataSchema>;

export const ext4MetadataSchema = z.strictObject({
  kind: z.literal("ext4"),
  uuid: z.string(),
  volume_name: z.string().nullable(),
  last_mounted: z.string().nullable(),
  block_size: uint32,
  block_count: offset,
  inode_count: uint32,
  features: z.array(z.string()),
  directory_count: offset,
  file_count: offset,
  symlink_count: offset,
  special_node_count: offset,
});
export type Ext4Metadata = z.infer<typeof ext4MetadataSchema>;

const filesystemEntryShape = {
  mode: z.int().min(0).max(0o7777),
  uid: uint32,
  gid: uint32,
  links: uint32,
  mtime: z.int(),
  layout: z
    .enum([
      "contiguous",
      "fragmented",
      "sparse",
      "compressed",
      "empty",
      "unknown",
    ])
    .exactOptional(),
  name_hex: z
    .string()
    .regex(/^(?:[0-9a-f]{2})+$/u)
    .exactOptional(),
};

export const ext4EntryMetadataSchema = z.strictObject({
  kind: z.literal("ext4-entry"),
  inode: uint32,
  ...filesystemEntryShape,
});
export type Ext4EntryMetadata = z.infer<typeof ext4EntryMetadataSchema>;

export const erofsMetadataSchema = z.strictObject({
  kind: z.literal("erofs"),
  uuid: z.string(),
  volume_name: z.string().nullable(),
  block_size: uint32,
  block_count: offset,
  inode_count: offset,
  features: z.array(z.string()),
  compression: z.array(z.string()),
  directory_count: offset,
  file_count: offset,
  symlink_count: offset,
  special_node_count: offset,
});
export type ErofsMetadata = z.infer<typeof erofsMetadataSchema>;

export const erofsEntryMetadataSchema = z.strictObject({
  kind: z.literal("erofs-entry"),
  inode: offset,
  ...filesystemEntryShape,
});
export type ErofsEntryMetadata = z.infer<typeof erofsEntryMetadataSchema>;
