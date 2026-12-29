import { z } from "zod";
import { arEntryMetadataSchema, arMetadataSchema } from "./arFormat.js";
import {
  jarEntryMetadataSchema,
  jarManifestMetadataSchema,
} from "./formatMetadata/jarMetadata.js";
import {
  applePefEntryMetadataSchema,
  applePefMetadataSchema,
} from "./formatMetadata/applePefMetadata.js";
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
  qtResourceEntryMetadataSchema,
  qtResourceMetadataSchema,
  nodeSeaEntryMetadataSchema,
  nodeSeaMetadataSchema,
  pyInstallerEntryMetadataSchema,
  pyInstallerMetadataSchema,
  unityFsEntryMetadataSchema,
  unityFsMetadataSchema,
  jimageMetadataSchema,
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
  ext4MetadataSchema,
  ext4EntryMetadataSchema,
  erofsMetadataSchema,
  erofsEntryMetadataSchema,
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
  arscDocumentMetadataSchema,
  arscMetadataSchema,
  axmlDocumentMetadataSchema,
  axmlMetadataSchema,
  androidVbmetaEntryMetadataSchema,
  androidVbmetaDescriptorEntryMetadataSchema,
  androidVbmetaMetadataSchema,
  androidSparseImageMetadataSchema,
  auditdLogMetadataSchema,
  kubernetesAuditLogMetadataSchema,
  iso9660EntryMetadataSchema,
  iso9660MetadataSchema,
  ntfsMftMetadataSchema,
  prefetchMetadataSchema,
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
  swfScriptMetadataSchema,
  swfSoundMetadataSchema,
  swfImageAlphaMetadataSchema,
  swfImageMetadataSchema,
  swfShapeMetadataSchema,
  swfSoundBlockMetadataSchema,
  swfSoundStreamMetadataSchema,
} from "./formatMetadata/swfMetadata.js";
import {
  mqlProgramEntryMetadataSchema,
  mqlProgramMetadataSchema,
} from "./formatMetadata/mqlProgramMetadata.js";
import {
  luaBytecodeEntryMetadataSchema,
  luaBytecodeMetadataSchema,
} from "./luaBytecode.js";
import { javaCardCapMetadataSchema } from "./formatMetadata/javaCardCapMetadata.js";
import {
  renpyArchiveEntryMetadataSchema,
  renpyArchiveMetadataSchema,
} from "./formatMetadata/renpyArchiveMetadata.js";
import {
  anvilChunkMetadataSchema,
  anvilRegionMetadataSchema,
} from "./formatMetadata/anvilRegionMetadata.js";
import { ndsEntryMetadataSchema, ndsMetadataSchema } from "./ndsRom.js";

import { jvmClassMetadataSchema } from "./formatMetadata/jvmClassMetadata.js";

export const artifactFormatMetadataSchema = z.discriminatedUnion("kind", [
  jvmClassMetadataSchema,
  z.strictObject({
    kind: z.literal("document-header"),
    leading_bytes: z.string().regex(/^(?:[0-9a-f]{2}){1,16}$/u),
  }),
  godotPckMetadataSchema,
  godotPckEntryMetadataSchema,
  qtResourceMetadataSchema,
  qtResourceEntryMetadataSchema,
  unityFsMetadataSchema,
  unityFsEntryMetadataSchema,
  jimageMetadataSchema,
  wxapkgMetadataSchema,
  wxapkgEntryMetadataSchema,
  tarMetadataSchema,
  tarEntryMetadataSchema,
  arMetadataSchema,
  arEntryMetadataSchema,
  jarManifestMetadataSchema,
  jarEntryMetadataSchema,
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
  axmlMetadataSchema,
  axmlDocumentMetadataSchema,
  arscMetadataSchema,
  arscDocumentMetadataSchema,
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
  ext4MetadataSchema,
  ext4EntryMetadataSchema,
  erofsMetadataSchema,
  erofsEntryMetadataSchema,
  espImageMetadataSchema,
  espImageSegmentMetadataSchema,
  espImageSignatureBlockMetadataSchema,
  uf2MetadataSchema,
  uf2RegionMetadataSchema,
  ntfsMftMetadataSchema,
  prefetchMetadataSchema,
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
  swfScriptMetadataSchema,
  swfSoundMetadataSchema,
  swfImageAlphaMetadataSchema,
  swfImageMetadataSchema,
  swfShapeMetadataSchema,
  swfSoundBlockMetadataSchema,
  swfSoundStreamMetadataSchema,
  swfBinaryDataMetadataSchema,
  image4EntryMetadataSchema,
  image4MetadataSchema,
  applePefEntryMetadataSchema,
  applePefMetadataSchema,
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
  javaCardCapMetadataSchema,
  renpyArchiveEntryMetadataSchema,
  renpyArchiveMetadataSchema,
  anvilRegionMetadataSchema,
  anvilChunkMetadataSchema,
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

const declaredFields = <Key extends string>(...keys: readonly Key[]) => ({
  declaration: (metadata: Readonly<Record<Key, unknown>>) => {
    const facts: Record<string, unknown> = {};
    for (const key of keys) facts[key] = metadata[key];
    return facts;
  },
});

const declarationsByKind: {
  readonly [Kind in FormatMetadataKind]:
    | {
        readonly declaration: (
          metadata: FormatMetadataByKind[Kind],
        ) => FormatMetadataDeclaration["facts"] | undefined;
        readonly unreadable?: (
          metadata: FormatMetadataByKind[Kind],
        ) => FormatMetadataDeclaration["unreadable"];
      }
    | string;
} = {
  "document-header":
    "The leading bytes are part of the document covered by content comparison.",
  "jvm-class":
    "The name, version, flags and counts come from the original class bytes, which content comparison covers.",
  "qt-rcc":
    "Table offsets and counts are layout; the listed files carry the content.",
  "qt-rcc-entry": declaredFields("language", "territory"),
  "godot-pck":
    "Its fields come from the pack's own bytes, which content comparison covers.",
  "godot-pck-entry":
    "index and declared_offset are layout; md5_status and the encryption flag repeat occurrence facts; the delta flag says how to read the stored bytes, which content comparison covers; source_path spells Godot's lookup path in a version-dependent way. docs/godot-pck.md gives the evidence.",
  unityfs:
    "Its fields come from the bundle's own bytes, which content comparison covers.",
  "unityfs-entry": declaredFields("source_path", "flags"),
  jimage:
    "Its fields come from the image's own bytes, which content comparison covers.",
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
  "jar-entry": {
    ...declaredFields("stored_name"),
    unreadable: (metadata) =>
      metadata.stored_name === null ? ["stored_name"] : [],
  },
  "jar-manifest":
    "The manifest status and multi-release declaration come from ZIP directory and member bytes, which content comparison covers.",
  axml: "Its fields come from the document's own chunk stream, which content comparison covers.",
  "axml-document":
    "The counts describe the decoded document, and length follows from them; the region's bytes are compared by content.",
  arsc: "Its fields come from the table's own chunk stream, which content comparison covers.",
  "arsc-document":
    "The counts describe the decoded table projection, and length follows from them; the region's bytes are compared by content.",
  "dotnet-resources":
    "The headers, type table and hash checks come from the resource set's own bytes, which content comparison covers.",
  "dotnet-resources-entry": declaredFields(
    "value_kind",
    "type_code",
    "user_type_name",
  ),
  "dotnet-assembly":
    "The resource rows and directory come from the assembly's own bytes, which content comparison covers.",
  "dotnet-assembly-resource": declaredFields("flags"),
  tar: "Its fields come from the archive's own bytes, which content comparison covers.",
  "tar-entry": declaredFields("typeflag", "mode", "link_name"),
  pyinstaller:
    "Its fields come from the archive's own bytes, which content comparison covers.",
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
  ext4: "Its superblock facts and counts come from the filesystem image's own bytes, which content comparison covers.",
  "ext4-entry": declaredFields("mode", "uid", "gid"),
  erofs:
    "Its superblock facts and counts come from the filesystem image's own bytes, which content comparison covers.",
  "erofs-entry": declaredFields("mode", "uid", "gid"),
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
  "esp-image-segment": declaredFields("load_addr", "data_len"),
  "esp-image-signature-block":
    "Its fields come from the block's own bytes, which content comparison covers, and image_digest_matches follows the image's content.",
  uf2: "Its counts come from the file's own blocks, which content comparison covers, and family_name_registry names REA's label registry.",
  "uf2-region":
    "Its familyID and addresses are in its path, family_name is REA's label for the familyID, and its block counts and positions are layout; content comparison covers its bytes.",
  "ntfs-mft":
    "Its fields come from the file's own FILE record headers and resident file-name attributes, which content comparison covers.",
  "windows-prefetch":
    "Its fields come from the Prefetch header's own bytes, which content comparison covers.",
  "systemd-journal":
    "Its fields come from the file's own header and object headers, which content comparison covers.",
  "auditd-log":
    "Its fields come from the file's own record headers, which content comparison covers.",
  "kubernetes-audit-log":
    "Its fields come from the file's own audit event lines, which content comparison covers.",
  dfuse:
    "Its fields come from the file's own prefix, target headers and suffix, which content comparison covers.",
  "dfuse-element": declaredFields("alternate_setting", "target_name"),
  bflt: "Its fields come from the file's own 64-byte header and relocation table, which content comparison covers.",
  "bflt-segment":
    "Its segment name is in its path and its offset and length are layout; content comparison covers its bytes.",
  "amiga-hunk":
    "Its fields come from the file's own hunk header and blocks, which content comparison covers.",
  "amiga-hunk-entry": declaredFields(
    "memory",
    "extended_flags",
    "declared_bytes",
  ),
  "esp-flash-image":
    "Its fields come from the dump's bytes and from the caller's flash_offset and partition_table_offset, which are target identity; each partition's range, compared by content, reflects them.",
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
  "java-card-cap":
    "Its identities and component list come from ZIP directory and member bytes, which content comparison covers.",
  "renpy-archive":
    "Its header and index facts come from the archive's own bytes, which content comparison covers.",
  "renpy-archive-entry":
    "index and segment count are layout, and the stored name restates the entry's path; member bytes are compared by content when they can be read.",
  "anvil-region":
    "Its table facts come from the region file's own bytes, which content comparison covers.",
  "anvil-chunk":
    "Coordinates and compression restate the entry's path, and its sector range is layout; the timestamp comes from the region file's table, which the file's content comparison covers.",
  nds: "Its header and table facts come from the ROM's own bytes, which content comparison covers.",
  "lua-bytecode":
    "Its header facts come from the chunk's own bytes, which content comparison covers.",
  "lua-bytecode-entry": {
    declaration: (metadata) => ({
      source: metadata.source,
      linedefined: metadata.linedefined,
      lastlinedefined: metadata.lastlinedefined,
      parameters: metadata.parameters,
      is_vararg: metadata.is_vararg,
      max_stack: metadata.max_stack,
      instructions: metadata.instructions,
      constants: metadata.constants,
      upvalues: metadata.upvalues,
      ...(metadata.children === null ? {} : { children: metadata.children }),
      line_info: metadata.line_info,
      ...(metadata.luajit === undefined
        ? {}
        : {
            luajit: {
              sizekgc: metadata.luajit.sizekgc,
              sizekn: metadata.luajit.sizekn,
            },
          }),
    }),
  },
  "n64-rom":
    "Its header, CIC and CRC facts come from the ROM's own bytes, which content comparison covers. source_order names the dump, not a change in the served image.",
  "n64-rom-entry":
    "role repeats the member path. source_order and decoded name the dump order; the served bytes are compared by content.",
  "psx-exe":
    "Its header facts come from the executable's own bytes, which content comparison covers.",
  "psx-exe-entry":
    "role repeats the member path and load_address is in the header bytes; content comparison covers its bytes.",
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
  "swf-script": {
    declaration: ({
      tag_code,
      init_sprite_id,
      timeline,
      clip,
      button,
      abc_flags,
      abc_name,
    }) => ({
      tag_code,
      init_sprite_id,
      timeline: timeline ?? null,
      clip: clip ?? null,
      button: button ?? null,
      abc_flags,
      abc_name,
    }),
  },
  "swf-binary-data": declaredFields("symbol_names"),
  "swf-image": {
    declaration: ({ tag_code, character_id, deblock_raw, bitmap_format }) => ({
      tag_code,
      character_id,
      ...(tag_code === 90 ? { deblock_raw: deblock_raw ?? null } : {}),
      ...(tag_code === 20 || tag_code === 36
        ? { bitmap_format: bitmap_format ?? null }
        : {}),
    }),
    unreadable: ({ character_id, tag_code, deblock_raw, bitmap_format }) => {
      const fields = character_id === null ? ["character_id"] : [];
      if (tag_code === 90 && deblock_raw === undefined)
        fields.push("deblock_raw");
      if ((tag_code === 20 || tag_code === 36) && bitmap_format === undefined)
        fields.push("bitmap_format");
      return fields;
    },
  },
  "swf-image-alpha": declaredFields(
    "tag_code",
    "character_id",
    "width",
    "height",
  ),
  "swf-shape": {
    ...declaredFields("tag_code", "character_id"),
    unreadable: ({ character_id }) =>
      character_id === null ? ["character_id"] : [],
  },
  "swf-sound-block": {
    ...declaredFields(
      "header_code",
      "sprite_id",
      "frame",
      "sound_format",
      "rate_code",
      "sample_bits",
      "channels",
      "samples_per_block",
      "latency_seek",
      "sample_count",
      "seek_samples",
    ),
    unreadable: ({ sound_format, sample_count, seek_samples }) => {
      if (sound_format !== 2 || seek_samples !== null) return [];
      return sample_count === null
        ? ["sample_count", "seek_samples"]
        : ["seek_samples"];
    },
  },
  "swf-sound-stream": declaredFields(
    "header_code",
    "sprite_id",
    "sound_format",
    "rate_code",
    "sample_bits",
    "channels",
    "samples_per_block",
    "latency_seek",
    "first_frame",
    "last_frame",
    "block_count",
    "sample_count",
  ),
  "swf-sound": declaredFields(
    "sound_format",
    "rate_code",
    "sample_bits",
    "channels",
    "sample_count",
    "seek_samples",
  ),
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
  "apple-pef":
    "Its header, section table and loader table facts come from the container's own bytes, which content comparison covers.",
  "apple-pef-entry":
    "Role, section index and section kind restate the entry path and root section table; stored bytes are compared by content.",
};

export const COMPARED_FORMAT_METADATA_KINDS = Object.entries(
  declarationsByKind,
).flatMap(([kind, entry]) => (typeof entry === "string" ? [] : [kind]));

export interface FormatMetadataDeclaration {
  readonly kind: FormatMetadataKind;
  readonly facts: Readonly<Record<string, unknown>>;
  readonly unreadable: readonly string[];
}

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

export const formatMetadataDeclaration = (
  metadata: ArtifactFormatMetadata | undefined,
): FormatMetadataDeclaration | undefined =>
  metadata === undefined ? undefined : declarationOf(metadata.kind, metadata);
