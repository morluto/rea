import { z } from "zod";
import { arEntryMetadataSchema, arMetadataSchema } from "./arFormat.js";
import {
  dotnetAssemblyMetadataSchema,
  dotnetAssemblyResourceMetadataSchema,
} from "./formatMetadata/dotnetAssemblyMetadata.js";
import {
  dotnetResourcesEntryMetadataSchema,
  dotnetResourcesMetadataSchema,
} from "./formatMetadata/dotnetResourcesMetadata.js";
import {
  androidSuperImageMetadataSchema,
  androidSuperPartitionMetadataSchema,
} from "./formatMetadata/androidSuperImageMetadata.js";
import {
  gameBoyRomEntryMetadataSchema,
  gameBoyRomMetadataSchema,
  gbaRomEntryMetadataSchema,
  gbaRomMetadataSchema,
} from "./formatMetadata/handheldRomMetadata.js";
import {
  psxExeEntryMetadataSchema,
  psxExeMetadataSchema,
} from "./formatMetadata/psxExeMetadata.js";
import {
  macosPkgEntryMetadataSchema,
  macosPkgMetadataSchema,
} from "./formatMetadata/macosPkgMetadata.js";
import {
  bunStandaloneEntryMetadataSchema,
  bunStandaloneMetadataSchema,
  denoStandaloneEntryMetadataSchema,
  denoStandaloneMetadataSchema,
  dotnetBundleEntryMetadataSchema,
  godotPckEntryMetadataSchema,
  godotPckMetadataSchema,
  nodeSeaEntryMetadataSchema,
  nodeSeaMetadataSchema,
  pyInstallerEntryMetadataSchema,
  pyInstallerMetadataSchema,
  unityFsEntryMetadataSchema,
  unityFsMetadataSchema,
  wxapkgEntryMetadataSchema,
  wxapkgMetadataSchema,
  tarMetadataSchema,
  tarEntryMetadataSchema,
  switchExecutableMetadataSchema,
  switchExecutableEntryMetadataSchema,
  amigaHunkMetadataSchema,
  amigaHunkEntryMetadataSchema,
  megaDriveRomMetadataSchema,
  megaDriveRomEntryMetadataSchema,
  n64RomEntryMetadataSchema,
  n64RomMetadataSchema,
} from "./formatMetadata/packageAndGameMetadata.js";
import {
  bfltMetadataSchema,
  bfltSegmentMetadataSchema,
  dfuSeElementMetadataSchema,
  dfuSeMetadataSchema,
  espFlashImageMetadataSchema,
  esp8266ImageMetadataSchema,
  espFlashPartitionMetadataSchema,
  espImageMetadataSchema,
  espImageSegmentMetadataSchema,
  espImageSignatureBlockMetadataSchema,
  fitImageMetadataSchema,
  fitMetadataSchema,
  hexRecordRegionMetadataSchema,
  hexRecordsMetadataSchema,
  image4EntryMetadataSchema,
  image4MetadataSchema,
  mcubootEntryMetadataSchema,
  mcubootMetadataSchema,
  qualcommMbnMetadataSchema,
  uf2MetadataSchema,
  uf2RegionMetadataSchema,
  ubiImageMetadataSchema,
  ubiVolumeMetadataSchema,
  romfsMetadataSchema,
  romfsEntryMetadataSchema,
  uImageEntryMetadataSchema,
  uImageMetadataSchema,
} from "./formatMetadata/firmwareMetadata.js";
import {
  androidBootImageEntryMetadataSchema,
  androidBootImageMetadataSchema,
  androidDtboEntryMetadataSchema,
  androidDtboMetadataSchema,
  androidOtaPartitionMetadataSchema,
  androidOtaPayloadMetadataSchema,
  androidVbmetaEntryMetadataSchema,
  androidVbmetaDescriptorEntryMetadataSchema,
  androidVbmetaMetadataSchema,
  androidSparseImageMetadataSchema,
  compoundFileEntryMetadataSchema,
  compoundFileMetadataSchema,
  auditdLogMetadataSchema,
  kubernetesAuditLogMetadataSchema,
  iso9660EntryMetadataSchema,
  iso9660MetadataSchema,
  ntfsMftMetadataSchema,
  systemdJournalMetadataSchema,
} from "./formatMetadata/androidAndSystemMetadata.js";
import {
  ddsMetadataSchema,
  glbMetadataSchema,
  gpuAssetRegionMetadataSchema,
  ktx2MetadataSchema,
  ktxMetadataSchema,
} from "./formatMetadata/gpuAssetMetadata.js";
import {
  bink2MetadataSchema,
  mediaAssetRegionMetadataSchema,
  oggOpusMetadataSchema,
  riffXma2MetadataSchema,
  vulkanPipelineCacheMetadataSchema,
} from "./formatMetadata/mediaAssetMetadata.js";
import {
  swfBinaryDataMetadataSchema,
  swfMetadataSchema,
} from "./formatMetadata/swfMetadata.js";
import {
  mqlProgramEntryMetadataSchema,
  mqlProgramMetadataSchema,
} from "./formatMetadata/mqlProgramMetadata.js";
import {
  luaBytecodeEntryMetadataSchema,
  luaBytecodeMetadataSchema,
} from "./luaBytecode.js";
import { ndsEntryMetadataSchema, ndsMetadataSchema } from "./ndsRom.js";

export const artifactFormatMetadataSchema = z.discriminatedUnion("kind", [
  godotPckMetadataSchema,
  godotPckEntryMetadataSchema,
  unityFsMetadataSchema,
  unityFsEntryMetadataSchema,
  wxapkgMetadataSchema,
  wxapkgEntryMetadataSchema,
  tarMetadataSchema,
  tarEntryMetadataSchema,
  arMetadataSchema,
  arEntryMetadataSchema,
  dotnetResourcesMetadataSchema,
  dotnetResourcesEntryMetadataSchema,
  dotnetAssemblyMetadataSchema,
  dotnetAssemblyResourceMetadataSchema,
  switchExecutableMetadataSchema,
  switchExecutableEntryMetadataSchema,
  amigaHunkMetadataSchema,
  amigaHunkEntryMetadataSchema,
  pyInstallerMetadataSchema,
  pyInstallerEntryMetadataSchema,
  dotnetBundleEntryMetadataSchema,
  bunStandaloneMetadataSchema,
  bunStandaloneEntryMetadataSchema,
  denoStandaloneMetadataSchema,
  denoStandaloneEntryMetadataSchema,
  nodeSeaMetadataSchema,
  nodeSeaEntryMetadataSchema,
  hexRecordsMetadataSchema,
  hexRecordRegionMetadataSchema,
  uImageMetadataSchema,
  uImageEntryMetadataSchema,
  androidOtaPayloadMetadataSchema,
  androidOtaPartitionMetadataSchema,
  macosPkgMetadataSchema,
  macosPkgEntryMetadataSchema,
  androidSparseImageMetadataSchema,
  androidSuperImageMetadataSchema,
  androidSuperPartitionMetadataSchema,
  ubiImageMetadataSchema,
  ubiVolumeMetadataSchema,
  romfsMetadataSchema,
  romfsEntryMetadataSchema,
  espImageMetadataSchema,
  espImageSegmentMetadataSchema,
  espImageSignatureBlockMetadataSchema,
  uf2MetadataSchema,
  uf2RegionMetadataSchema,
  ntfsMftMetadataSchema,
  compoundFileMetadataSchema,
  compoundFileEntryMetadataSchema,
  systemdJournalMetadataSchema,
  auditdLogMetadataSchema,
  kubernetesAuditLogMetadataSchema,
  dfuSeMetadataSchema,
  dfuSeElementMetadataSchema,
  bfltMetadataSchema,
  bfltSegmentMetadataSchema,
  espFlashImageMetadataSchema,
  espFlashPartitionMetadataSchema,
  fitMetadataSchema,
  fitImageMetadataSchema,
  swfMetadataSchema,
  swfBinaryDataMetadataSchema,
  image4EntryMetadataSchema,
  image4MetadataSchema,
  mqlProgramMetadataSchema,
  mqlProgramEntryMetadataSchema,
  mcubootMetadataSchema,
  mcubootEntryMetadataSchema,
  qualcommMbnMetadataSchema,
  esp8266ImageMetadataSchema,
  androidBootImageMetadataSchema,
  androidBootImageEntryMetadataSchema,
  androidDtboMetadataSchema,
  androidDtboEntryMetadataSchema,
  androidVbmetaMetadataSchema,
  androidVbmetaEntryMetadataSchema,
  androidVbmetaDescriptorEntryMetadataSchema,
  iso9660MetadataSchema,
  iso9660EntryMetadataSchema,
  ddsMetadataSchema,
  glbMetadataSchema,
  ktxMetadataSchema,
  ktx2MetadataSchema,
  gpuAssetRegionMetadataSchema,
  oggOpusMetadataSchema,
  riffXma2MetadataSchema,
  bink2MetadataSchema,
  vulkanPipelineCacheMetadataSchema,
  mediaAssetRegionMetadataSchema,
  ndsMetadataSchema,
  ndsEntryMetadataSchema,
  luaBytecodeMetadataSchema,
  luaBytecodeEntryMetadataSchema,
  megaDriveRomMetadataSchema,
  megaDriveRomEntryMetadataSchema,
  gameBoyRomMetadataSchema,
  gameBoyRomEntryMetadataSchema,
  gbaRomMetadataSchema,
  gbaRomEntryMetadataSchema,
  n64RomMetadataSchema,
  n64RomEntryMetadataSchema,
  psxExeMetadataSchema,
  psxExeEntryMetadataSchema,
]);
export type ArtifactFormatMetadata = z.infer<
  typeof artifactFormatMetadataSchema
>;

type FormatMetadataByKind = {
  readonly [Metadata in ArtifactFormatMetadata as Metadata["kind"]]: Metadata;
};
type FormatMetadataKind = keyof FormatMetadataByKind;

/** Project required declaration fields in their declared comparison order. */
const declaredFields = <Key extends string>(...keys: readonly Key[]) => ({
  declaration: (metadata: Readonly<Record<Key, unknown>>) => {
    const facts: Record<string, unknown> = {};
    for (const key of keys) facts[key] = metadata[key];
    return facts;
  },
});

/**
 * What each kind declares beyond its own bytes, which artifact comparison
 * compares, or why comparison uses none of its facts. Every kind needs an
 * entry, so a new kind does not compile without this decision; a new field
 * of an existing kind still needs a review of its projection. For a node-less
 * metadata record, the projection is all of its format metadata that
 * comparison checks.
 */
const declarationsByKind: {
  readonly [Kind in FormatMetadataKind]:
    | {
        readonly declaration: (
          metadata: FormatMetadataByKind[Kind],
        ) => FormatMetadataDeclaration["facts"] | undefined;
        /** Projected fields the producer could not interpret. */
        readonly unreadable?: (
          metadata: FormatMetadataByKind[Kind],
        ) => FormatMetadataDeclaration["unreadable"];
      }
    | string;
} = {
  "godot-pck":
    "Its fields come from the pack's own bytes, which content comparison covers.",
  "godot-pck-entry":
    "index and declared_offset are layout; flags and md5_status repeat occurrence facts; source_path spells Godot's lookup path in a version-dependent way. docs/godot-pck.md gives the evidence.",
  unityfs:
    "Its fields come from the bundle's own bytes, which content comparison covers.",
  /** What the directory declares for a member: its source path and raw node flags. Index and offset are layout. */
  "unityfs-entry": declaredFields("source_path", "flags"),
  wxapkg:
    "Its fields come from the package's own bytes, which content comparison covers.",
  "wxapkg-entry":
    "index is layout. source_path keeps the declared name, including a producer root prefix the occurrence path strips.",
  ar: "The archive kind and symbol table count are properties of the carrier bytes.",
  "ar-entry": {
    unreadable: (metadata) => (metadata.mode === null ? ["mode"] : []),
    declaration: (metadata) => ({
      mode: metadata.mode,
      external: metadata.external,
      ...(metadata.external
        ? {
            source_path: metadata.source_path,
            member_bytes: metadata.member_bytes,
            ...(metadata.nested_member_offset === undefined
              ? {}
              : { nested_member_offset: metadata.nested_member_offset }),
          }
        : {}),
    }),
  },
  "dotnet-resources":
    "The headers, type table and hash checks come from the resource set's own bytes, which content comparison covers.",
  /** Value identity that member bytes alone do not carry. */
  "dotnet-resources-entry": declaredFields(
    "value_kind",
    "type_code",
    "user_type_name",
  ),
  "dotnet-assembly":
    "The resource rows and directory come from the assembly's own bytes, which content comparison covers.",
  /** What the manifest declares beyond the bytes: its visibility flags. The offset is layout. */
  "dotnet-assembly-resource": declaredFields("flags"),
  tar: "Its fields come from the archive's own bytes, which content comparison covers.",
  /**
   * What a header declares about a member beyond its bytes: its type, its
   * permission bits and its link target. Offsets are layout; owners and
   * times vary between otherwise equal builds.
   */
  "tar-entry": declaredFields("typeflag", "mode", "link_name"),
  pyinstaller:
    "Its fields come from the archive's own bytes, which content comparison covers.",
  /** Declaration identity that is stable across archive layout changes. */
  "pyinstaller-entry": declaredFields(
    "container",
    "container_name",
    "source_name",
    "type_code",
  ),
  "dotnet-bundle-entry":
    "Its fields come from the host's bundle manifest, whose bytes the host's content comparison covers.",
  "bun-standalone":
    "Its fields come from the carrier's own bytes, which content comparison covers.",
  "bun-standalone-entry":
    "Its fields come from the carrier's module graph, whose bytes the carrier's content comparison covers.",
  "deno-standalone":
    "Its fields come from the carrier's own bytes, which content comparison covers.",
  "deno-standalone-entry":
    "Its fields come from the carrier's Deno section, whose bytes the carrier's content comparison covers.",
  "node-sea":
    "Its fields come from the carrier's own bytes, which content comparison covers.",
  /** Runtime member identity, independent of blob layout and directory order. */
  "node-sea-entry": declaredFields("role", "source_path"),
  "hex-records":
    "Its fields come from the file's own records, which content comparison covers.",
  "hex-record-region":
    "start_address and end_address restate the region's path, and length follows from them; record and line counts are layout.",
  "switch-executable":
    "Its header facts come from the executable's own bytes, which content comparison covers.",
  "switch-executable-entry":
    "role restates the entry's path, offsets and sizes are layout, and declared and observed hashes come from the executable's bytes, which content comparison covers.",
  uimage:
    "Its header facts come from the image's own bytes, which content comparison covers.",
  "uimage-entry":
    "role and index restate the entry's path; its stored bytes are compared by content.",
  "android-boot-image":
    "Its header facts come from the image's own bytes, which content comparison covers.",
  "android-boot-image-entry":
    "role and index restate the entry's path, compression is observed from its bytes, and load addresses, names and board IDs come from the image header or vendor ramdisk table, which the image's content comparison covers.",
  "android-dtbo":
    "Its header facts come from the image's own bytes, which content comparison covers.",
  "android-dtbo-entry":
    "index, offset, size, id, rev, flags, custom words, compression, and FDT magic observation come from the container's table and stored entry bytes, which container and entry content comparison cover.",
  "android-vbmeta":
    "Its header and descriptor facts come from the image's own bytes, which content comparison covers. Signatures and digests are recorded and not verified.",
  "android-vbmeta-entry":
    "role restates the entry's path; its stored bytes are compared by content.",
  "android-vbmeta-descriptor":
    "index and tag name restate the entry's path; its stored descriptor bytes are compared by content.",
  iso9660:
    "Its fields come from the image's own volume descriptors, which content comparison covers.",
  "iso9660-entry":
    "index, extent location and extent layout are layout; identifier restates the entry's path with its stored version suffix, and flags and dates come from directory records, which the image's content comparison covers.",
  "android-ota-payload":
    "Its header and manifest facts come from the payload's own bytes, which content comparison covers. Signatures are counted, not verified.",
  "android-ota-partition":
    "name and index restate the entry's path; reconstructed partition bytes are compared by content when they are extractable.",
  "macos-pkg":
    "Its fields come from the package's own bytes, which content comparison covers.",
  "macos-pkg-entry":
    "role and layout restate the entry; stored bytes are compared by content.",
  "android-sparse-image":
    "Its header and chunk facts come from the image's own bytes, which content comparison covers. Checksums are recorded, not verified.",
  "android-super-image":
    "Its geometry and metadata copy facts come from the image's own bytes, which content comparison covers.",
  "android-super-partition":
    "Partition and extent declarations come from the checksummed metadata. Partition payloads have no independent content comparison.",
  "ubi-image":
    "Its header layout, eraseblock counts and volume table come from the image's own bytes, which content comparison covers.",
  romfs:
    "Its superblock facts and walk counts come from the filesystem image's own bytes, which content comparison covers.",
  /**
   * What a romfs entry header declares beyond its bytes: its type, executable
   * bit, and for a hard link the logical path of its target. Header offsets are
   * layout, so a hard link compares by target path, and an unresolved target
   * stays unknown. The stored name compares exactly, since the logical path
   * normalizes it to NFC or replaces an unsafe name. A name stored as
   * non-UTF-8 bytes also compares by those bytes, so its Latin-1 spelling never
   * equals the same characters stored as UTF-8.
   */
  "romfs-entry": {
    declaration: (metadata) =>
      metadata.entry_type === "hardlink"
        ? {
            entry_type: metadata.entry_type,
            executable: metadata.executable,
            source_name: metadata.source_name,
            source_name_bytes_hex: metadata.source_name_bytes_hex ?? null,
            hardlink_target: metadata.hardlink_target ?? null,
          }
        : {
            entry_type: metadata.entry_type,
            executable: metadata.executable,
            source_name: metadata.source_name,
            source_name_bytes_hex: metadata.source_name_bytes_hex ?? null,
          },
    unreadable: (metadata) =>
      metadata.entry_type === "hardlink" && metadata.hardlink_target == null
        ? ["hardlink_target"]
        : [],
  },
  /**
   * How the volume table declares a volume, independent of PEB placement.
   * The volume ID is a lookup identity, so renumbering is a change.
   */
  "ubi-volume": declaredFields(
    "id",
    "name",
    "name_bytes_hex",
    "type",
    "reserved_pebs",
    "alignment",
    "update_marker",
    "flags",
  ),
  "esp-image":
    "Its fields come from the image's own bytes, which content comparison covers.",
  "esp8266-image":
    "Its fields come from the image's own bytes, which content comparison covers.",
  /**
   * What a segment header declares: where its bytes load and how many there
   * are. Header offsets are layout, and the classification is derived.
   */
  "esp-image-segment": declaredFields("load_addr", "data_len"),
  "esp-image-signature-block":
    "Its fields come from the block's own bytes, which content comparison covers, and image_digest_matches follows the image's content.",
  uf2: "Its counts come from the file's own blocks, which content comparison covers, and family_name_registry names REA's label registry.",
  "uf2-region":
    "Its familyID and addresses are in its path, family_name is REA's label for the familyID, and its block counts and positions are layout; content comparison covers its bytes.",
  "ntfs-mft":
    "Its fields come from the file's own FILE record headers and resident file-name attributes, which content comparison covers.",
  "compound-file":
    "Its counts and offsets come from the file's own header, allocation tables and directory entries, which content comparison covers.",
  /**
   * What a directory entry declares about itself, independent of where the
   * directory places it: its role, its declared type, its declared name and,
   * for a stream, the size the directory records. A mini stream has no content
   * node, so its declared size is the only comparison that reports a size
   * change. The declared name is compared because an entry that cannot claim a
   * logical path is listed under a source ordinal; without its name a rename
   * at the same ordinal would compare as unchanged. Index, parent_index, the
   * tree links, starting_sector and storage/contiguous are placement or
   * allocation-table facts.
   */
  "compound-file-entry": {
    declaration: (metadata) => ({
      role: metadata.role,
      declared_type: metadata.declared_type,
      declared_name: metadata.declared_name,
      stream_size: metadata.stream_size,
    }),
    // A damaged name and an unrepresentable stream size can both be
    // unreadable. A storage, in contrast, does not declare a stream size.
    unreadable: (metadata) => [
      ...(metadata.declared_name === null ? ["declared_name"] : []),
      ...(metadata.role === "stream" && metadata.stream_size === null
        ? ["stream_size"]
        : []),
    ],
  },
  "systemd-journal":
    "Its fields come from the file's own header and object headers, which content comparison covers.",
  "auditd-log":
    "Its fields come from the file's own record headers, which content comparison covers.",
  "kubernetes-audit-log":
    "Its fields come from the file's own audit event lines, which content comparison covers.",
  dfuse:
    "Its fields come from the file's own prefix, target headers and suffix, which content comparison covers.",
  /** The device memory an element targets, which its path and bytes do not show. */
  "dfuse-element": declaredFields("alternate_setting", "target_name"),
  bflt: "Its fields come from the file's own 64-byte header and relocation table, which content comparison covers.",
  "bflt-segment":
    "Its segment name is in its path and its offset and length are layout; content comparison covers its bytes.",
  "amiga-hunk":
    "Its fields come from the file's own hunk header and blocks, which content comparison covers.",
  /**
   * Memory, extended memory flags and the allocated size are header facts. The hunk index and role
   * are the entry path, and content comparison covers the stored bytes.
   */
  "amiga-hunk-entry": declaredFields(
    "memory",
    "extended_flags",
    "declared_bytes",
  ),
  "esp-flash-image":
    "Its fields come from the dump's bytes and from the caller's flash_offset and partition_table_offset, which are target identity; each partition's range, compared by content, reflects them.",
  /**
   * What a partition entry declares; its index is layout, and the written
   * fields are observed from its bytes, which content comparison covers.
   */
  "esp-flash-partition": declaredFields(
    "label",
    "label_hex",
    "type",
    "subtype",
    "flash_address",
    "size",
    "encrypted",
    "readonly",
    "unknown_flags",
  ),
  dds: "Its header facts come from the texture's own bytes, which content comparison covers.",
  glb: "Its header, chunk and JSON facts come from the model's own bytes, which content comparison covers.",
  ktx: "Its header facts come from the texture's own bytes, which content comparison covers.",
  ktx2: "Its header and index facts come from the texture's own bytes, which content comparison covers.",
  "gpu-asset-region":
    "role and index restate the region's path; its stored bytes are compared by content.",
  "ogg-opus":
    "Its header facts come from the stream's own bytes, which content comparison covers.",
  "riff-xma2":
    "Its chunk and fmt facts come from the WAVE's own bytes, which content comparison covers.",
  bink2:
    "Its header facts come from the video's own bytes, which content comparison covers.",
  "vulkan-pipeline-cache":
    "Its header facts come from the cache's own bytes, which content comparison covers.",
  "media-asset-region":
    "role and index restate the region's path; its stored bytes are compared by content.",
  nds: "Its header and table facts come from the ROM's own bytes, which content comparison covers.",
  "lua-bytecode":
    "Its header facts come from the chunk's own bytes, which content comparison covers.",
  /** What the prototype declares beyond its instruction bytes. The code range is layout. */
  "lua-bytecode-entry": declaredFields(
    "source",
    "linedefined",
    "lastlinedefined",
    "parameters",
    "is_vararg",
    "max_stack",
    "instructions",
    "constants",
    "upvalues",
    "children",
    "line_info",
  ),
  "n64-rom":
    "Its header, CIC and CRC facts come from the ROM's own bytes, which content comparison covers. source_order names the dump, not a change in the served image.",
  "n64-rom-entry":
    "role repeats the member path. source_order and decoded name the dump order; the served bytes are compared by content.",
  "psx-exe":
    "Its header facts come from the executable's own bytes, which content comparison covers.",
  "psx-exe-entry":
    "role repeats the member path and load_address is in the header bytes; content comparison covers its bytes.",
  /**
   * CPU load and entry addresses and overlay RAM and initialization facts.
   * The role restates the path, and the file and overlay IDs describe layout.
   * Ordinary filesystem files (`role: "file"`) declare neither CPU nor overlay
   * facts, so they return no declaration and compare purely by content against
   * extracted directories.
   */
  "nds-entry": {
    declaration: ({ role, ram_address, entry_address, overlay }) =>
      role === "file"
        ? undefined
        : {
            ram_address,
            entry_address,
            overlay:
              overlay === null
                ? null
                : {
                    ram_address: overlay.ram_address,
                    ram_size: overlay.ram_size,
                    bss_size: overlay.bss_size,
                    static_init_start: overlay.static_init_start,
                    static_init_end: overlay.static_init_end,
                    flags: overlay.flags,
                  },
          },
  },
  "game-boy-rom":
    "Its header and checksum facts come from the ROM's own bytes, which content comparison covers.",
  "game-boy-rom-entry":
    "Its role is in its path; content comparison covers its bytes.",
  "gba-rom":
    "Its header and checksum facts come from the ROM's own bytes, which content comparison covers.",
  "gba-rom-entry":
    "Its role is in its path; content comparison covers its bytes.",
  "mega-drive-rom":
    "Its header and vector facts come from the ROM's own bytes, which content comparison covers.",
  "mega-drive-rom-entry":
    "Its role is in its path and its image offset is layout; content comparison covers its bytes.",
  swf: "The carrier and normalized digests identify the stored file and its decoded representation. Content comparison covers stored bytes.",
  "swf-binary-data": declaredFields("symbol_names"),
  fit: "Its fields come from the FIT's own bytes, which content comparison covers.",
  mcuboot:
    "Its header and TLV facts come from the image's own bytes, which content comparison covers.",
  "mcuboot-entry":
    "role restates the entry's path; stored bytes are compared by content when unencrypted.",
  "qualcomm-mbn":
    "Its header and hash-segment facts come from the image's own bytes, which content comparison covers. Signatures are located, not verified.",
  "apple-img4":
    "Its fields come from the container's own DER, which content comparison covers. Keybag values are not recorded.",
  "mql-program":
    "Its fields come from the program's own header and resource table, which content comparison covers.",
  /**
   * A resource's record fields live in the resource table, outside the stored
   * payload that content comparison hashes. Role and table index are layout;
   * the body declares nothing. A resource whose name is not well-formed UTF-16LE
   * has no readable name, which is unknown rather than a declared value.
   */
  "mql-program-entry": {
    unreadable: ({ role, name }) =>
      role === "resource" && name === null ? ["name"] : [],
    declaration: ({ role, name, resource_kind, record_index, unpacked_size }) =>
      role === "body"
        ? undefined
        : { name, resource_kind, record_index, unpacked_size },
  },
  "apple-img4-entry":
    "Role, encryption and compression restate the entry path and the root facts; decoded is always false.",
  /**
   * Payload interpretation and sharing declarations, independent of FIT
   * placement: the image's name, index and data position are layout.
   */
  "fit-image": {
    ...declaredFields(
      "type",
      "arch",
      "os",
      "compression",
      "load",
      "entry",
      "image_data",
      "cipher_present",
      "cipher_algo",
    ),
    unreadable: (metadata) => metadata.unreadable_fields,
  },
};

/** Kinds whose declarations artifact comparison compares, in table order. */
export const COMPARED_FORMAT_METADATA_KINDS = Object.entries(
  declarationsByKind,
).flatMap(([kind, entry]) => (typeof entry === "string" ? [] : [kind]));

/** A declaration that artifact comparison compares within its kind. */
export interface FormatMetadataDeclaration {
  readonly kind: FormatMetadataKind;
  readonly facts: Readonly<Record<string, unknown>>;
  /** Facts whose value is unknown, which compare as neither equal nor changed. */
  readonly unreadable: readonly string[];
}

// Generic in the kind, so each projection receives its own metadata type.
const declarationOf = <Kind extends FormatMetadataKind>(
  kind: Kind,
  metadata: FormatMetadataByKind[Kind],
): FormatMetadataDeclaration | undefined => {
  const entry = declarationsByKind[kind];
  if (typeof entry === "string") return undefined;
  const facts = entry.declaration(metadata);
  return facts === undefined
    ? undefined
    : {
        kind,
        facts,
        unreadable: entry.unreadable?.(metadata) ?? [],
      };
};

/** The compared declaration, or undefined when comparison uses none. */
export const formatMetadataDeclaration = (
  metadata: ArtifactFormatMetadata | undefined,
): FormatMetadataDeclaration | undefined =>
  metadata === undefined ? undefined : declarationOf(metadata.kind, metadata);
