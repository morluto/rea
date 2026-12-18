import type { AsarHeaderAdmission } from "../config/asarHeaderAdmission.js";
import type { ArtifactIntegrityPolicyName } from "../domain/artifactIntegrityPolicy.js";
import {
  ARTIFACT_FORMAT_IDS,
  type ArtifactFormatId,
} from "../domain/artifactGraph.js";
import type { EspFlashSelection } from "../domain/firmware/espFlashLocation.js";
import { resolveArtifactReaderLimits } from "../domain/artifactReaderLimits.js";
import { ANDROID_OTA_PAYLOAD_LIMITATIONS } from "../domain/firmware/androidOtaPayload.js";
import { ANDROID_SPARSE_IMAGE_LIMITATIONS } from "../domain/firmware/androidSparseImage.js";
import { ESP_IMAGE_LIMITATIONS } from "../domain/firmware/espImageFacts.js";
import { MCUBOOT_INVENTORY_SCOPE } from "../domain/firmware/mcuboot.js";
import { UBI_IMAGE_LIMITATIONS } from "../domain/firmware/ubiImage.js";
import { AUDITD_RETAINED_EVENT_SCOPE } from "../domain/linux/auditdLog.js";
import {
  ZIP_PACKAGE_FORMATS,
  type ZipPackageFormat,
} from "../domain/zipPackageFormat.js";
import {
  ArtifactReaderFailure,
  type ArtifactReader,
  DirectoryArtifactReader,
  ZipArtifactReader,
} from "../resources/index.js";
import type { ArtifactReaderAdmission } from "./ArtifactReaderAdmission.js";
import { AndroidBootImageArtifactReader } from "./AndroidBootImageArtifactReader.js";
import { AndroidDtboArtifactReader } from "./AndroidDtboArtifactReader.js";
import { AndroidVbmetaArtifactReader } from "./AndroidVbmetaArtifactReader.js";
import {
  AsarArtifactReader,
  type AsarAdmission,
} from "./AsarArtifactReader.js";
import type { BunStandaloneAdmission } from "./bun/BunStandaloneAdmission.js";
import { BunStandaloneArtifactReader } from "./BunStandaloneArtifactReader.js";
import type { DenoStandaloneAdmission } from "./deno/DenoStandaloneAdmission.js";
import { DenoStandaloneArtifactReader } from "./DenoStandaloneArtifactReader.js";
import { DfuSeArtifactReader } from "./DfuSeArtifactReader.js";
import type { DotnetBundleAdmission } from "./dotnet/DotnetBundleAdmission.js";
import { DotnetBundleArtifactReader } from "./DotnetBundleArtifactReader.js";
import {
  EspFlashImageArtifactReader,
  type EspFlashAdmission,
} from "./EspFlashImageArtifactReader.js";
import { EspImageArtifactReader } from "./EspImageArtifactReader.js";
import { SwfArtifactReader } from "./SwfArtifactReader.js";
import {
  isNuitkaAdmission,
  type NuitkaAdmission,
} from "./nuitka/NuitkaAdmission.js";
import { NuitkaArtifactReader } from "./nuitka/NuitkaArtifactReader.js";
import { FitArtifactReader } from "./FitArtifactReader.js";
import { McubootArtifactReader } from "./McubootArtifactReader.js";
import { WindowsPrefetchArtifactReader } from "./WindowsPrefetchArtifactReader.js";
import type { GodotPckAdmission } from "./GodotPckLocation.js";
import { GodotPckArtifactReader } from "./GodotPckArtifactReader.js";
import { QtResourceArtifactReader } from "./QtResourceArtifactReader.js";
import type { QtResourceAdmission } from "./QtResourceLocation.js";
import { HeaderOnlyArtifactReader } from "./HeaderOnlyArtifactReader.js";
import { InesArtifactReader } from "./InesArtifactReader.js";
import {
  GameBoyRomArtifactReader,
  GbaRomArtifactReader,
} from "./HandheldRomArtifactReader.js";
import { MegaDriveRomArtifactReader } from "./MegaDriveRomArtifactReader.js";
import { N64RomArtifactReader } from "./N64RomArtifactReader.js";
import { PsxExeArtifactReader } from "./PsxExeArtifactReader.js";
import { LuaBytecodeArtifactReader } from "./LuaBytecodeArtifactReader.js";
import { RenpyArchiveArtifactReader } from "./RenpyArchiveArtifactReader.js";
import { AnvilRegionArtifactReader } from "./AnvilRegionArtifactReader.js";
import { NdsRomArtifactReader } from "./NdsRomArtifactReader.js";
import { Iso9660ArtifactReader } from "./Iso9660ArtifactReader.js";
import { Image4ArtifactReader } from "./Image4ArtifactReader.js";
import { ApplePefArtifactReader } from "./ApplePefArtifactReader.js";
import { MqlProgramArtifactReader } from "./MqlProgramArtifactReader.js";
import { QualcommMbnArtifactReader } from "./QualcommMbnArtifactReader.js";
import { HexRecordArtifactReader } from "./HexRecordArtifactReader.js";
import { MachOSliceArtifactReader } from "./MachOSliceArtifactReader.js";
import { MacosPkgArtifactReader } from "./MacosPkgArtifactReader.js";
import { NativeDmgArtifactReader } from "./NativeDmgArtifactReader.js";
import type { NodeSeaAdmission } from "./nodeSea/NodeSeaAdmission.js";
import { NodeSeaArtifactReader } from "./NodeSeaArtifactReader.js";
import type { PyInstallerAdmission } from "./pyinstaller/PyInstallerAdmission.js";
import { PyInstallerArtifactReader } from "./PyInstallerArtifactReader.js";
import { UefiArtifactReader } from "../uefi/UefiArtifactReader.js";
import { Uf2ArtifactReader } from "./Uf2ArtifactReader.js";
import { NtfsMftArtifactReader } from "./NtfsMftArtifactReader.js";
import { AuditdLogArtifactReader } from "./AuditdLogArtifactReader.js";
import { KubernetesAuditLogArtifactReader } from "./KubernetesAuditLogArtifactReader.js";
import { AndroidOtaPayloadArtifactReader } from "./AndroidOtaPayloadArtifactReader.js";
import { AndroidSuperImageArtifactReader } from "./AndroidSuperImageArtifactReader.js";
import { ANDROID_SUPER_INVENTORY_SCOPE } from "../domain/firmware/androidSuperImage.js";
import { SystemdJournalArtifactReader } from "./SystemdJournalArtifactReader.js";
import { AndroidSparseImageArtifactReader } from "./AndroidSparseImageArtifactReader.js";
import { UbiImageArtifactReader } from "./UbiImageArtifactReader.js";
import { Ext4ArtifactReader } from "./Ext4ArtifactReader.js";
import { ErofsArtifactReader } from "./ErofsArtifactReader.js";
import { RomfsArtifactReader } from "./RomfsArtifactReader.js";
import { UImageArtifactReader } from "./UImageArtifactReader.js";
import { AmigaHunkArtifactReader } from "./AmigaHunkArtifactReader.js";
import { BfltArtifactReader } from "./BfltArtifactReader.js";
import { SwitchExecutableArtifactReader } from "./SwitchExecutableArtifactReader.js";
import { UnityFsArtifactReader } from "./UnityFsArtifactReader.js";
import { JimageArtifactReader } from "./JimageArtifactReader.js";
import { WxapkgArtifactReader } from "./WxapkgArtifactReader.js";
import { ArArtifactReader } from "./ArArtifactReader.js";
import { DotnetAssemblyArtifactReader } from "./DotnetAssemblyArtifactReader.js";
import type { DotnetAssemblyAdmission } from "./dotnet/DotnetAssemblyAdmission.js";
import { DotnetResourcesArtifactReader } from "./DotnetResourcesArtifactReader.js";
import { TarArtifactReader } from "./tar/TarArtifactReader.js";
import {
  GpuAssetArtifactReader,
  type GpuAssetFormat,
} from "./gpuAsset/GpuAssetArtifactReader.js";
import {
  MediaAssetArtifactReader,
  type MediaAssetFormat,
} from "./mediaAsset/MediaAssetArtifactReader.js";

export type AbsentInventory = "platform" | "universal" | "unavailable" | "root";

export interface ArtifactReaderConstruction {
  readonly readerLimits?:
    | import("../domain/artifactReaderLimits.js").ArtifactReaderLimits
    | undefined;
  readonly environment: Readonly<NodeJS.ProcessEnv>;
  readonly unreadableDirectories: "fail" | "omit";
  readonly admission?: ArtifactReaderAdmission | undefined;
  readonly asarHeaderAdmission?: AsarHeaderAdmission | undefined;
  readonly espFlashSelection?: EspFlashSelection | undefined;
  readonly selectedPath?: string | undefined;
  readonly integrity?: ArtifactIntegrityPolicyName | undefined;
}

export interface FormatDescriptor {
  readonly id: ArtifactFormatId;
  readonly occurrenceContainer: boolean;
  readonly roleContainer: boolean;
  /**
   * Path role for a format whose bytes say nothing about executability, such as
   * a text log. Without it those formats fall through to `executable`.
   */
  readonly role?: "resource" | undefined;
  readonly retainClassifiedSource: boolean;
  readonly extractable: boolean;
  readonly requiresDarwin: boolean;
  readonly absentInventory: AbsentInventory;
  readonly readerScope?: "root";
  readonly readerLimitation?: string;
  readonly createReader?:
    | ((path: string, options: ArtifactReaderConstruction) => ArtifactReader)
    | undefined;
}

const sourceOf = (options: ArtifactReaderConstruction) => {
  const admission = options.admission;
  return admission !== undefined && "kind" in admission
    ? admission.source
    : admission;
};

function admittedAs(
  kind: "asar",
  options: ArtifactReaderConstruction,
): AsarAdmission | ReturnType<typeof sourceOf>;
function admittedAs(
  kind: "dotnet-assembly",
  options: ArtifactReaderConstruction,
): DotnetAssemblyAdmission | ReturnType<typeof sourceOf>;
function admittedAs(
  kind: "dotnet-bundle",
  options: ArtifactReaderConstruction,
): DotnetBundleAdmission | ReturnType<typeof sourceOf>;
function admittedAs(
  kind: "bun-standalone",
  options: ArtifactReaderConstruction,
): BunStandaloneAdmission | ReturnType<typeof sourceOf>;
function admittedAs(
  kind: "deno-standalone",
  options: ArtifactReaderConstruction,
): DenoStandaloneAdmission | ReturnType<typeof sourceOf>;
function admittedAs(
  kind: "godot-pck",
  options: ArtifactReaderConstruction,
): GodotPckAdmission | ReturnType<typeof sourceOf>;
function admittedAs(
  kind: "qt-rcc",
  options: ArtifactReaderConstruction,
): QtResourceAdmission | ReturnType<typeof sourceOf>;
function admittedAs(
  kind: "pyinstaller",
  options: ArtifactReaderConstruction,
): PyInstallerAdmission | ReturnType<typeof sourceOf>;
function admittedAs(
  kind: "node-sea",
  options: ArtifactReaderConstruction,
): NodeSeaAdmission | ReturnType<typeof sourceOf>;
function admittedAs(
  kind: "esp-flash-image",
  options: ArtifactReaderConstruction,
): EspFlashAdmission | ReturnType<typeof sourceOf>;
function admittedAs(
  kind: "nuitka",
  options: ArtifactReaderConstruction,
): NuitkaAdmission | ReturnType<typeof sourceOf>;
function admittedAs(
  kind: string,
  options: ArtifactReaderConstruction,
): ArtifactReaderAdmission | ReturnType<typeof sourceOf> {
  const admission = options.admission;
  return admission !== undefined &&
    "kind" in admission &&
    admission.kind === kind
    ? admission
    : sourceOf(options);
}

const ZIP_FAMILY_CAPABILITIES = {
  occurrenceContainer: true,
  roleContainer: false,
  retainClassifiedSource: true,
  extractable: true,
  requiresDarwin: false,
  absentInventory: "unavailable",
} as const satisfies Omit<FormatDescriptor, "id" | "createReader">;

type FormatCapabilities = Omit<FormatDescriptor, "id" | "createReader">;
type ReaderFn = (
  path: string,
  options: ArtifactReaderConstruction,
) => ArtifactReader;

const withReader = <Id extends ArtifactFormatId>(
  id: Id,
  capabilities: FormatCapabilities,
  createReader: ReaderFn,
) => ({ id, ...capabilities, createReader });

const withoutReader = <Id extends ArtifactFormatId>(
  id: Id,
  capabilities: FormatCapabilities,
) => ({ id, ...capabilities });

const zipDescriptor = (id: ZipPackageFormat) =>
  withReader(
    id,
    ZIP_FAMILY_CAPABILITIES,
    (path, options) =>
      new ZipArtifactReader(path, id, {
        admitted: sourceOf(options),
        expandedBytes: options.readerLimits?.expanded_bytes,
        memberCount: options.readerLimits?.zip.member_count,
        integrity: options.integrity,
        memberNames: id === "zip" ? "windows-folders" : "recorded",
      }),
  );

function described<Id extends ArtifactFormatId>(
  id: Id,
  descriptor: FormatCapabilities & { readonly createReader: ReaderFn },
): ReturnType<typeof withReader<Id>>;
function described<Id extends ArtifactFormatId>(
  id: Id,
  descriptor: FormatCapabilities,
): ReturnType<typeof withoutReader<Id>>;
function described<Id extends ArtifactFormatId>(
  id: Id,
  descriptor: FormatCapabilities & { readonly createReader?: ReaderFn },
) {
  const { createReader, ...capabilities } = descriptor;
  return createReader === undefined
    ? withoutReader(id, capabilities)
    : withReader(id, capabilities, createReader);
}

const plain = {
  occurrenceContainer: false,
  roleContainer: false,
  retainClassifiedSource: false,
  extractable: false,
  requiresDarwin: false,
  absentInventory: "root",
} as const satisfies Omit<FormatDescriptor, "id" | "createReader">;

const headerOnly = { ...plain, readerScope: "root" } as const;

function container<Id extends ArtifactFormatId>(
  id: Id,
  descriptor: Partial<FormatCapabilities> & { readonly createReader: ReaderFn },
): ReturnType<typeof withReader<Id>>;
function container<Id extends ArtifactFormatId>(
  id: Id,
  descriptor?: Partial<FormatCapabilities>,
): ReturnType<typeof withoutReader<Id>>;
function container<Id extends ArtifactFormatId>(
  id: Id,
  descriptor: Partial<FormatCapabilities> & {
    readonly createReader?: ReaderFn;
  } = {},
) {
  const { createReader, ...rest } = descriptor;
  const capabilities = {
    ...plain,
    occurrenceContainer: true as const,
    ...rest,
  };
  return createReader === undefined
    ? withoutReader(id, capabilities)
    : withReader(id, capabilities, createReader);
}

const EXTRACTABLE_ROLE_CONTAINER = {
  roleContainer: true,
  retainClassifiedSource: true,
  extractable: true,
  absentInventory: "unavailable",
} as const satisfies Partial<FormatCapabilities>;

const gpuAsset = <Id extends GpuAssetFormat>(id: Id) =>
  container(id, {
    ...EXTRACTABLE_ROLE_CONTAINER,
    readerLimitation:
      "GPU asset inventory reports declared header fields and the byte regions they name. Texture, mesh and image payloads are not decoded or decompressed.",
    createReader: (path, options) =>
      new GpuAssetArtifactReader(path, id, sourceOf(options)),
  });

const mediaAsset = <Id extends MediaAssetFormat>(id: Id) =>
  container(id, {
    ...EXTRACTABLE_ROLE_CONTAINER,
    readerLimitation:
      "Media asset inventory reports declared header fields and the byte regions they name. Audio, video and pipeline-cache payloads are not decoded.",
    createReader: (path, options) =>
      new MediaAssetArtifactReader(
        path,
        id,
        sourceOf(options),
        options.readerLimits?.media_asset,
      ),
  });

const switchExecutable = <Id extends "nso" | "nro">(id: Id) =>
  container(id, {
    ...EXTRACTABLE_ROLE_CONTAINER,
    readerLimitation:
      id === "nso"
        ? "NSO inventory reports header facts and text, rodata and data segments. LZ4-compressed segments are decompressed within artifact_limits.expanded_bytes and hashed against the header; code is not disassembled or executed."
        : "NRO inventory reports header facts, text, rodata and data segments and the ASET icon, NACP and RomFS ranges. Asset contents are not interpreted, and code is not disassembled or executed.",
    createReader: (path, options) =>
      new SwitchExecutableArtifactReader(
        path,
        id,
        sourceOf(options),
        options.readerLimits?.expanded_bytes,
      ),
  });

const NON_ZIP_FORMATS = {
  "dotnet-assembly": container("dotnet-assembly", {
    retainClassifiedSource: true,
    absentInventory: "root",
    readerLimitation:
      ".NET assembly inventory lists each manifest resource embedded in the CLI Resources directory as its stored bytes; nothing is decoded, and linked resources are named but live in other files.",
    createReader: (path, options) =>
      new DotnetAssemblyArtifactReader(
        path,
        admittedAs("dotnet-assembly", options),
        options.readerLimits?.dotnet_assembly,
      ),
  }),
  "dotnet-bundle": container("dotnet-bundle", {
    retainClassifiedSource: true,
    absentInventory: "root",
    createReader: (path, options) =>
      new DotnetBundleArtifactReader(
        path,
        admittedAs("dotnet-bundle", options),
        options.readerLimits?.dotnet_bundle,
      ),
  }),
  "bun-standalone": container("bun-standalone", {
    retainClassifiedSource: true,
    absentInventory: "unavailable",
    createReader: (path, options) =>
      new BunStandaloneArtifactReader(
        path,
        admittedAs("bun-standalone", options),
        options.readerLimits?.bun,
        options.readerLimits?.expanded_bytes,
      ),
  }),
  "deno-standalone": container("deno-standalone", {
    retainClassifiedSource: true,
    absentInventory: "unavailable",
    readerLimitation:
      "Deno compile inventory reports the embedded virtual filesystem, remote modules, and recorded options. Environment-file values and CA certificate bytes are retained in local Evidence with their counts and byte lengths. The npm snapshot is not decoded, and the executable is not run.",
    createReader: (path, options) =>
      new DenoStandaloneArtifactReader(
        path,
        admittedAs("deno-standalone", options),
        options.readerLimits?.deno,
        options.readerLimits?.expanded_bytes,
      ),
  }),
  dmg: container("dmg", {
    requiresDarwin: true,
    absentInventory: "platform",
    createReader: (path, options) =>
      new NativeDmgArtifactReader(path, options.environment),
  }),
  pkg: container("pkg", {
    ...EXTRACTABLE_ROLE_CONTAINER,
    readerLimitation:
      "macOS flat installer inventory reads the XAR header, zlib TOC, Distribution/PackageInfo, gzip cpio Scripts and gzip cpio Payload members. XAR signatures are not verified. pbzx/xz payloads, Bom contents and installer JavaScript are not decoded or executed.",
    createReader: (path, options) =>
      new MacosPkgArtifactReader(
        path,
        sourceOf(options),
        options.readerLimits?.expanded_bytes,
      ),
  }),
  asar: container("asar", {
    retainClassifiedSource: true,
    extractable: true,
    absentInventory: "unavailable",
    createReader: (path, options) => {
      const admission = admittedAs("asar", options);
      const admitted =
        admission !== undefined && "kind" in admission
          ? admission.source
          : admission;
      const admittedExtents =
        admission !== undefined && "kind" in admission
          ? {
              extents: admission.extents,
              headerAdmission: admission.headerAdmission,
            }
          : undefined;
      return new AsarArtifactReader(path, {
        ...(options.asarHeaderAdmission === undefined
          ? {}
          : { headerAdmission: options.asarHeaderAdmission }),
        ...(options.selectedPath === undefined
          ? {}
          : { selectedPath: options.selectedPath }),
        ...(admitted === undefined ? {} : { admitted }),
        ...(admittedExtents === undefined ? {} : { admittedExtents }),
      });
    },
  }),
  ines: container("ines", {
    ...EXTRACTABLE_ROLE_CONTAINER,
    createReader: (path, options) => {
      const source = sourceOf(options);
      if (source === undefined)
        throw new ArtifactReaderFailure(
          "integrity",
          "iNES inventory requires its admitted source descriptor",
          { integrityCheck: "inventory-node" },
        );
      return new InesArtifactReader(path, source);
    },
  }),
  "godot-pck": container("godot-pck", {
    ...EXTRACTABLE_ROLE_CONTAINER,
    readerLimitation:
      "PCK inventory establishes packaged bytes and metadata; scenes, binary resources, GDScript bytecode and runtime signal behavior were not decoded.",
    createReader: (path, options) =>
      new GodotPckArtifactReader(
        path,
        admittedAs("godot-pck", options),
        options.readerLimits?.godot,
        options.readerLimits?.expanded_bytes,
      ),
  }),
  "qt-rcc": container("qt-rcc", {
    ...EXTRACTABLE_ROLE_CONTAINER,
    readerLimitation:
      "Qt resource inventory lists the files that a Qt program can open under :/ paths. Resources in separate .rcc files, plugins and other libraries are not followed, and compiled QML is not decoded.",
    createReader: (path, options) =>
      new QtResourceArtifactReader(
        path,
        admittedAs("qt-rcc", options),
        options.readerLimits?.qt_rcc,
        options.readerLimits?.expanded_bytes,
      ),
  }),
  unityfs: container("unityfs", {
    ...EXTRACTABLE_ROLE_CONTAINER,
    readerLimitation:
      "UnityFS inventory establishes packaged bytes and metadata; serialized objects, textures, meshes and runtime asset behavior were not decoded.",
    createReader: (path, options) =>
      new UnityFsArtifactReader(path, sourceOf(options)),
  }),
  wxapkg: container("wxapkg", {
    ...EXTRACTABLE_ROLE_CONTAINER,
    readerLimitation:
      "wxapkg inventory establishes packaged member names and stored bytes; wxml/wxss sources, compiled bundles and runtime behavior are not reconstructed. V1MMWX-encrypted packages are unsupported.",
    createReader: (path, options) =>
      new WxapkgArtifactReader(
        path,
        sourceOf(options),
        options.readerLimits?.wxapkg,
        options.readerLimits?.expanded_bytes,
      ),
  }),
  jimage: container("jimage", {
    ...EXTRACTABLE_ROLE_CONTAINER,
    readerLimitation:
      "jimage inventory lists module resources with their stored bytes. The /modules and /packages lookup records are counted, not listed, and no class from the image is loaded or decompiled.",
    createReader: (path, options) =>
      new JimageArtifactReader(
        path,
        sourceOf(options),
        options.readerLimits?.jimage,
        options.readerLimits?.expanded_bytes,
      ),
  }),
  ar: container("ar", {
    ...EXTRACTABLE_ROLE_CONTAINER,
    readerLimitation:
      "Unix ar inventory reports stored members and thin archive references. Archive symbol tables are counted and external members are never opened.",
    createReader: (path, options) =>
      new ArArtifactReader(path, sourceOf(options), options.readerLimits?.ar),
  }),
  "dotnet-resources": container("dotnet-resources", {
    ...EXTRACTABLE_ROLE_CONTAINER,
    readerLimitation:
      ".NET resource set inventory lists each named resource as a member: strings as their UTF-8 bytes, byte arrays and streams as their payload, primitives as their stored bytes with a decoded value. Serialized objects are listed by type name and never deserialized.",
    createReader: (path, options) =>
      new DotnetResourcesArtifactReader(
        path,
        sourceOf(options),
        options.readerLimits?.dotnet_resources,
      ),
  }),
  tar: container("tar", {
    ...EXTRACTABLE_ROLE_CONTAINER,
    readerLimitation:
      "tar inventory lists ustar, pax and GNU members of a plain or gzip-compressed tar stream. Hard links, devices, FIFOs and sparse members are reported as omissions and not read; member bytes are not interpreted.",
    createReader: (path, options) =>
      new TarArtifactReader(
        path,
        sourceOf(options),
        options.readerLimits?.expanded_bytes,
        options.readerLimits?.tar,
      ),
  }),
  "game-boy-rom": container("game-boy-rom", {
    ...EXTRACTABLE_ROLE_CONTAINER,
    readerLimitation:
      "Game Boy ROM inventory reports the cartridge header at 0x100..0x150: entry code, boot logo match, title, CGB and SGB flags, cartridge type, declared ROM and RAM sizes, licensee codes, version, and the declared and computed header and global checksums. header.bin and program.bin are stored ranges. Nothing is executed or patched; a checksum, logo or size disagreement is a limitation.",
    createReader: (path, options) =>
      new GameBoyRomArtifactReader(
        path,
        sourceOf(options),
        options.readerLimits?.expanded_bytes,
      ),
  }),
  "gba-rom": container("gba-rom", {
    ...EXTRACTABLE_ROLE_CONTAINER,
    readerLimitation:
      "Game Boy Advance ROM inventory reports the cartridge header at 0x00..0xC0: entry branch, boot logo match, title, game and maker codes, fixed value, unit and device type, version, the declared and computed complement check, and whether the multiboot fields could apply. header.bin and program.bin are stored ranges. Nothing is executed or patched; a logo or complement disagreement is a limitation.",
    createReader: (path, options) =>
      new GbaRomArtifactReader(
        path,
        sourceOf(options),
        options.readerLimits?.expanded_bytes,
      ),
  }),
  nds: container("nds", {
    ...EXTRACTABLE_ROLE_CONTAINER,
    readerLimitation:
      "Nintendo DS ROM inventory reports cartridge header facts and lists the ARM9 and ARM7 binaries, the declared icon/title banner, overlay files and NitroROM filesystem files as stored byte ranges. Secure-area encryption, compression and NitroARC archives inside files are not decoded.",
    createReader: (path, options) =>
      new NdsRomArtifactReader(
        path,
        sourceOf(options),
        options.readerLimits?.expanded_bytes,
      ),
  }),
  "renpy-archive": container("renpy-archive", {
    ...EXTRACTABLE_ROLE_CONTAINER,
    readerLimitation:
      "Ren'Py archive inventory reads version 2.0 and 3.0 indexes as pickle data without executing them and serves members stored as one byte range. Members split over several ranges or partly held in the index are listed without bytes, and compiled scripts are not decompiled.",
    createReader: (path, options) =>
      new RenpyArchiveArtifactReader(
        path,
        sourceOf(options),
        options.readerLimits?.expanded_bytes,
      ),
  }),
  "anvil-region": container("anvil-region", {
    ...EXTRACTABLE_ROLE_CONTAINER,
    readerLimitation:
      "Anvil region inventory reads the chunk location and timestamp tables and lists each chunk's stored payload with its declared compression type. Payloads are not decompressed, NBT is not decoded, and external .mcc files are not opened.",
    createReader: (path, options) =>
      new AnvilRegionArtifactReader(
        path,
        sourceOf(options),
        options.readerLimits?.expanded_bytes,
      ),
  }),
  "lua-bytecode": container("lua-bytecode", {
    ...EXTRACTABLE_ROLE_CONTAINER,
    readerLimitation:
      "Lua bytecode inventory reports the precompiled-chunk header each Lua version writes (5.1, 5.2, 5.3 and 5.4: version, byte order, declared sizes and conversion checks; LuaJIT 2.0 and 2.1: version, flags, byte order and optional chunk name) and lists every function prototype's instruction array as a stored byte range, with its line range, declared counts and nesting. Instructions are not disassembled, constant values are not decoded, and nothing is decompiled or executed.",
    createReader: (path, options) =>
      new LuaBytecodeArtifactReader(
        path,
        sourceOf(options),
        options.readerLimits?.expanded_bytes,
      ),
  }),
  "mega-drive-rom": container("mega-drive-rom", {
    ...EXTRACTABLE_ROLE_CONTAINER,
    readerLimitation:
      "Mega Drive ROM inventory reports the 68000 vector table and the header at 0x100, checks the declared checksum against the word sum from 0x200 through the declared ROM end, and serves vectors.bin, header.bin and program.bin. An SMD copier dump is de-interleaved into that program image. 32X and Sega CD strings are reported and not decoded further. Nothing is executed.",
    createReader: (path, options) =>
      new MegaDriveRomArtifactReader(path, sourceOf(options)),
  }),
  "n64-rom": container("n64-rom", {
    ...EXTRACTABLE_ROLE_CONTAINER,
    readerLimitation:
      "Nintendo 64 ROM inventory reports cartridge header facts, the IPL3/CIC variant and the CRC pair when that variant is known. header.bin, ipl3.bin and program.z64 are big-endian ranges: stored when the dump is z64, decoded when it is v64 or n64. Nothing is executed or patched. A CRC mismatch is a limitation.",
    createReader: (path, options) =>
      new N64RomArtifactReader(
        path,
        sourceOf(options),
        options.readerLimits?.expanded_bytes,
      ),
  }),
  "psx-exe": container("psx-exe", {
    ...EXTRACTABLE_ROLE_CONTAINER,
    readerLimitation:
      "PS-X EXE inventory reports the 2048-byte header: initial PC and GP, text, data and BSS ranges, stack base and offset, the region marker, and whether the file length agrees with the declared text size. header.bin and text.bin are stored ranges. Nothing is executed or patched; a size disagreement is a limitation.",
    createReader: (path, options) =>
      new PsxExeArtifactReader(
        path,
        sourceOf(options),
        options.readerLimits?.expanded_bytes,
      ),
  }),
  dds: gpuAsset("dds"),
  glb: gpuAsset("glb"),
  ktx: gpuAsset("ktx"),
  ktx2: gpuAsset("ktx2"),
  "ogg-opus": mediaAsset("ogg-opus"),
  "riff-xma2": mediaAsset("riff-xma2"),
  bink2: mediaAsset("bink2"),
  "vulkan-pipeline-cache": mediaAsset("vulkan-pipeline-cache"),
  uimage: container("uimage", {
    ...EXTRACTABLE_ROLE_CONTAINER,
    readerLimitation:
      "uImage inventory establishes the 64-byte legacy header facts and stored payload bytes. Compressed payloads are not decompressed, and the image is not executed.",
    createReader: (path, options) =>
      new UImageArtifactReader(path, sourceOf(options), options.integrity),
  }),
  nso: switchExecutable("nso"),
  nro: switchExecutable("nro"),
  "android-boot-image": container("android-boot-image", {
    ...EXTRACTABLE_ROLE_CONTAINER,
    readerLimitation:
      "Android boot image inventory establishes header facts and stored component bytes. Payloads are not decompressed, the v4 signature and AVB footer are not verified, and the image is not executed.",
    createReader: (path, options) =>
      new AndroidBootImageArtifactReader(path, sourceOf(options)),
  }),
  "android-dtbo": container("android-dtbo", {
    ...EXTRACTABLE_ROLE_CONTAINER,
    readerLimitation:
      "Android DTBO inventory establishes dt_table_header and dt_table_entry table facts, verifies leading 0xd00dfeed FDT magic on uncompressed entries, and bounds stored entry bytes. Compressed payloads are not decompressed, device trees are not overlaid, and images are not executed.",
    createReader: (path, options) =>
      new AndroidDtboArtifactReader(
        path,
        sourceOf(options),
        options.readerLimits?.android_dtbo,
        options.readerLimits?.expanded_bytes,
      ),
  }),
  "android-ota-payload": container("android-ota-payload", {
    ...EXTRACTABLE_ROLE_CONTAINER,
    readerLimitation: ANDROID_OTA_PAYLOAD_LIMITATIONS.inventoryScope,
    createReader: (path, options) =>
      new AndroidOtaPayloadArtifactReader(path, sourceOf(options)),
  }),
  "android-vbmeta": container("android-vbmeta", {
    ...EXTRACTABLE_ROLE_CONTAINER,
    readerLimitation:
      "Android vbmeta inventory exposes the authentication block, public key, public key metadata, and decoded descriptors as stored children. AVB footers on partition images other than boot images are out of scope.",
    createReader: (path, options) =>
      new AndroidVbmetaArtifactReader(
        path,
        sourceOf(options),
        options.readerLimits?.android_vbmeta,
      ),
  }),
  "android-sparse-image": container("android-sparse-image", {
    ...EXTRACTABLE_ROLE_CONTAINER,
    readerLimitation: ANDROID_SPARSE_IMAGE_LIMITATIONS.inventoryScope,
    createReader: (path, options) =>
      new AndroidSparseImageArtifactReader(
        path,
        sourceOf(options),
        options.readerLimits?.android_sparse_image,
        options.readerLimits?.expanded_bytes,
      ),
  }),
  "android-super-image": container("android-super-image", {
    roleContainer: true,
    retainClassifiedSource: true,
    absentInventory: "unavailable",
    readerLimitation: ANDROID_SUPER_INVENTORY_SCOPE,
    createReader: (path, options) =>
      new AndroidSuperImageArtifactReader(
        path,
        sourceOf(options),
        options.readerLimits?.android_super_image,
      ),
  }),
  "ubi-image": container("ubi-image", {
    ...EXTRACTABLE_ROLE_CONTAINER,
    readerLimitation: UBI_IMAGE_LIMITATIONS.inventoryScope,
    createReader: (path, options) =>
      new UbiImageArtifactReader(
        path,
        sourceOf(options),
        options.readerLimits?.ubi_image,
      ),
  }),
  romfs: container("romfs", {
    roleContainer: true,
    retainClassifiedSource: true,
    extractable: true,
    absentInventory: "unavailable",
    readerLimitation:
      "romfs inventory verifies superblock and per-header word-sum checksums, walks directories within fixed depth, entry, filename and path bounds, retains symlink targets without following them, lists hardlinks without dereferencing, omits block/character devices, sockets and FIFOs, and serves regular files as stored byte ranges. Nothing is mounted or executed.",
    createReader: (path, options) =>
      new RomfsArtifactReader(
        path,
        sourceOf(options),
        options.readerLimits?.expanded_bytes,
      ),
  }),
  ext4: container("ext4", {
    ...EXTRACTABLE_ROLE_CONTAINER,
    readerLimitation:
      "ext4 inventory lists the files, directories and symbolic links that the directory tree reaches. Deleted files, the journal, extended attributes such as SELinux labels, and metadata checksums are not examined, and nothing is mounted or executed.",
    createReader: (path, options) =>
      new Ext4ArtifactReader(
        path,
        sourceOf(options),
        options.readerLimits?.ext4,
        options.readerLimits?.expanded_bytes,
      ),
  }),
  erofs: container("erofs", {
    ...EXTRACTABLE_ROLE_CONTAINER,
    readerLimitation:
      "EROFS inventory lists the files, directories and symbolic links that the directory tree reaches. Extended attributes such as SELinux labels and metadata checksums are not examined, and nothing is mounted or executed.",
    createReader: (path, options) =>
      new ErofsArtifactReader(
        path,
        sourceOf(options),
        options.readerLimits?.erofs,
        options.readerLimits?.expanded_bytes,
      ),
  }),
  iso9660: container("iso9660", {
    ...EXTRACTABLE_ROLE_CONTAINER,
    readerLimitation:
      "ISO 9660 inventory establishes volume descriptor facts, the directory tree (Joliet names when present) and stored file bytes. Rock Ridge alternate names are read from primary directory records only. Rock Ridge continuation areas, UDF structures and El Torito boot images are not decoded, and nothing is mounted or executed.",
    createReader: (path, options) =>
      new Iso9660ArtifactReader(
        path,
        sourceOf(options),
        options.readerLimits?.expanded_bytes,
        options.readerLimits?.iso9660,
      ),
  }),
  "javascript-bundle": described("javascript-bundle", plain),
  "source-map": described("source-map", plain),
  "mach-o-universal": described("mach-o-universal", {
    ...plain,
    retainClassifiedSource: true,
    extractable: true,
    requiresDarwin: true,
    absentInventory: "universal",
    createReader: (path, options) =>
      new MachOSliceArtifactReader(
        path,
        options.environment,
        undefined,
        sourceOf(options),
        options.integrity,
        options.readerLimits?.expanded_bytes,
      ),
  }),
  "mach-o": described("mach-o", plain),
  elf: described("elf", plain),
  pe: described("pe", plain),
  "dos-mz": described("dos-mz", plain),
  "dos-com": described("dos-com", plain),
  "raw-binary": described("raw-binary", plain),
  "gamecube-dol": described("gamecube-dol", plain),
  hopper: described("hopper", plain),
  "analysis-database": described("analysis-database", plain),
  uefi: described("uefi", {
    ...plain,
    retainClassifiedSource: true,
    absentInventory: "unavailable",
    createReader: (path, options) =>
      new UefiArtifactReader(path, sourceOf(options)),
  }),
  plist: described("plist", {
    ...headerOnly,
    createReader: (path, options) =>
      new HeaderOnlyArtifactReader(path, "plist", sourceOf(options)),
  }),
  evtx: described("evtx", {
    ...headerOnly,
    createReader: (path, options) =>
      new HeaderOnlyArtifactReader(path, "evtx", sourceOf(options)),
  }),
  nettrace: described("nettrace", {
    ...headerOnly,
    createReader: (path, options) =>
      new HeaderOnlyArtifactReader(path, "nettrace", sourceOf(options)),
  }),
  "windows-minidump": described("windows-minidump", {
    ...headerOnly,
    createReader: (path, options) =>
      new HeaderOnlyArtifactReader(path, "windows-minidump", sourceOf(options)),
  }),
  sqlite: described("sqlite", {
    ...headerOnly,
    createReader: (path, options) =>
      new HeaderOnlyArtifactReader(path, "sqlite", sourceOf(options)),
  }),
  "windows-shortcut": described("windows-shortcut", {
    ...headerOnly,
    createReader: (path, options) =>
      new HeaderOnlyArtifactReader(path, "windows-shortcut", sourceOf(options)),
  }),
  "python-pyc": described("python-pyc", plain),
  "delphi-map": described("delphi-map", plain),
  "maven-pom": described("maven-pom", plain),
  "openapi-json": described("openapi-json", plain),
  "jvm-class": described("jvm-class", { ...plain, role: "resource" }),
  baml: described("baml", {
    ...headerOnly,
    createReader: (path, options) =>
      new HeaderOnlyArtifactReader(path, "baml", sourceOf(options)),
  }),
  devicetree: described("devicetree", plain),
  "esp-nvs": described("esp-nvs", plain),
  deb: described("deb", plain),
  "labview-rsrc": described("labview-rsrc", {
    ...headerOnly,
    createReader: (path, options) =>
      new HeaderOnlyArtifactReader(path, "labview-rsrc", sourceOf(options)),
  }),
  "hermes-bytecode": described("hermes-bytecode", {
    ...headerOnly,
    role: "resource",
    createReader: (path, options) =>
      new HeaderOnlyArtifactReader(path, "hermes-bytecode", sourceOf(options)),
  }),
  entitlements: described("entitlements", plain),
  directory: container("directory", {
    absentInventory: "unavailable",
    createReader: (path, options) =>
      new DirectoryArtifactReader(path, options.unreadableDirectories),
  }),
  file: described("file", plain),
  pyinstaller: container("pyinstaller", {
    retainClassifiedSource: true,
    createReader: (path, options) =>
      new PyInstallerArtifactReader(path, admittedAs("pyinstaller", options)),
  }),
  "node-sea": container("node-sea", {
    retainClassifiedSource: true,
    absentInventory: "unavailable",
    readerLimitation:
      "Node SEA inventory establishes the injected blob, flags, fuse sentinel, main script, optional code cache, snapshot, and assets. V8 snapshots and code cache are not deserialized, and the application is not executed.",
    createReader: (path, options) =>
      new NodeSeaArtifactReader(
        path,
        admittedAs("node-sea", options),
        options.readerLimits?.node_sea,
        options.readerLimits?.expanded_bytes,
      ),
  }),
  nuitka: container("nuitka", {
    retainClassifiedSource: true,
    extractable: true,
    absentInventory: "unavailable",
    readerLimitation:
      "Nuitka inventory requires a classifier admission carrying validated structure facts. The admitted reader lists only the members declared by the confirmed KAX/KAY payload; traversal coverage stays unknown beyond those declarations, and nothing is executed.",
    createReader: (path, options) => {
      const admission = admittedAs("nuitka", options);
      if (!isNuitkaAdmission(admission))
        throw new ArtifactReaderFailure(
          "integrity",
          "Nuitka inventory requires its classifier admission carrying validated structure facts",
          { integrityCheck: "inventory-node" },
        );
      return new NuitkaArtifactReader(
        path,
        admission,
        options.readerLimits?.nuitka ?? resolveArtifactReaderLimits().nuitka,
        options.integrity,
      );
    },
  }),
  "intel-hex": container("intel-hex", {
    ...EXTRACTABLE_ROLE_CONTAINER,
    readerLimitation:
      "Intel HEX/S-record inventory decodes data records into address-contiguous regions. It does not establish CPU, byte order, memory map, or that a declared start address is executable; gaps are unwritten, not zero.",
    createReader: (path, options) =>
      new HexRecordArtifactReader(path, "intel-hex", sourceOf(options)),
  }),
  srec: container("srec", {
    ...EXTRACTABLE_ROLE_CONTAINER,
    readerLimitation:
      "Intel HEX/S-record inventory decodes data records into address-contiguous regions. It does not establish CPU, byte order, memory map, or that a declared start address is executable; gaps are unwritten, not zero.",
    createReader: (path, options) =>
      new HexRecordArtifactReader(path, "srec", sourceOf(options)),
  }),
  "esp-image": container("esp-image", {
    ...EXTRACTABLE_ROLE_CONTAINER,
    readerLimitation: ESP_IMAGE_LIMITATIONS.inventoryScope,
    createReader: (path, options) =>
      new EspImageArtifactReader(path, sourceOf(options)),
  }),
  "esp8266-image": container("esp8266-image", {
    ...EXTRACTABLE_ROLE_CONTAINER,
    readerLimitation: ESP_IMAGE_LIMITATIONS.esp8266InventoryScope,
    createReader: (path, options) =>
      new EspImageArtifactReader(path, sourceOf(options), "esp8266-image"),
  }),
  uf2: container("uf2", {
    ...EXTRACTABLE_ROLE_CONTAINER,
    readerLimitation:
      "UF2 inventory decodes main-flash block payloads into address-contiguous regions per familyID. It does not establish CPU, byte order, memory map, or an entry point; a familyID names a target family, and gaps are unwritten, not zero.",
    createReader: (path, options) =>
      new Uf2ArtifactReader(path, sourceOf(options)),
  }),
  dfuse: container("dfuse", {
    ...EXTRACTABLE_ROLE_CONTAINER,
    readerLimitation:
      "DfuSe inventory lists each target element as one region at its declared address. It does not establish CPU, byte order, memory map, or an entry point; an alternate setting selects a device memory, not an address space REA can interpret.",
    createReader: (path, options) =>
      new DfuSeArtifactReader(path, sourceOf(options)),
  }),
  "amiga-hunk": container("amiga-hunk", {
    roleContainer: true,
    retainClassifiedSource: true,
    extractable: true,
    absentInventory: "unavailable",
    readerLimitation:
      "Amiga Hunk inventory lists hunks, memory flags, relocation counts, symbol names and debug presence, and serves each stored code and data hunk at its file range. Relocations are not applied, the executable is not run, and the container does not name a CPU.",
    createReader: (path, options) =>
      new AmigaHunkArtifactReader(path, sourceOf(options)),
  }),
  bflt: container("bflt", {
    ...EXTRACTABLE_ROLE_CONTAINER,
    readerLimitation:
      "bFLT inventory reports the flat header and serves text (header included), data and the relocation table at their loader offsets. gzip bodies are inflated in memory under artifact_limits.expanded_bytes (capped at 128 MiB); relocations are not applied, and the executable is not run. The header does not name a CPU.",
    createReader: (path, options) =>
      new BfltArtifactReader(
        path,
        sourceOf(options),
        options.readerLimits?.expanded_bytes,
      ),
  }),
  "esp-flash-image": container("esp-flash-image", {
    ...EXTRACTABLE_ROLE_CONTAINER,
    readerLimitation:
      "ESP flash layout inventory reads a dump's bootloader region, partition table and partitions and decodes the bootloader and app partitions as ESP images. The OTA selection is derived without app rollback or anti-rollback, and the running partition is unknown. Partitions, nvs_keys included, are extracted as ordinary data; nothing is decrypted.",
    createReader: (path, options) =>
      new EspFlashImageArtifactReader(
        path,
        admittedAs("esp-flash-image", options),
        options.espFlashSelection,
      ),
  }),
  swf: container("swf", {
    ...EXTRACTABLE_ROLE_CONTAINER,
    readerLimitation:
      "SWF inventory covers top-level tags, DefineBinaryData payloads, button and clip actions and script blocks on movie and sprite timelines. Embedded SWF signatures are candidates that can be inspected after extraction. Inspection does not execute scripts or simulate playback.",
    createReader: (path, options) =>
      new SwfArtifactReader(
        path,
        sourceOf(options),
        options.readerLimits?.swf,
        options.readerLimits?.expanded_bytes,
      ),
  }),
  fit: container("fit", {
    ...EXTRACTABLE_ROLE_CONTAINER,
    readerLimitation:
      "FIT inventory reports each /images node's stored bytes and its declared type, architecture, OS, compression, load and entry. Image data is not decompressed or decrypted, signatures are not verified, nothing is executed, and load and entry addresses are declarations.",
    createReader: (path, options) =>
      new FitArtifactReader(
        path,
        sourceOf(options),
        options.integrity,
        options.readerLimits?.expanded_bytes,
      ),
  }),
  "windows-prefetch": container("windows-prefetch", {
    roleContainer: true,
    retainClassifiedSource: true,
    absentInventory: "unavailable",
    readerLimitation:
      "Windows Prefetch inventory reports the recorded executable name, its name hash, the declared file size beside the observed size, the recorded run count and whether a last-run timestamp is present. The timestamp value, the volume list and the read-ahead file list are not decoded; MAM-compressed containers are identified without being decoded, and nothing is executed or read from a live endpoint.",
    createReader: (path, options) =>
      new WindowsPrefetchArtifactReader(path, sourceOf(options)),
  }),
  "apple-img4": container("apple-img4", {
    ...EXTRACTABLE_ROLE_CONTAINER,
    readerLimitation:
      "Image4 inventory reports IM4P, IM4M and IMG4 structure. Payload bytes are ranged as stored. Keybags are reported and not decrypted. Signatures and certificates are not checked. Compressed payloads are not expanded.",
    createReader: (path, options) =>
      new Image4ArtifactReader(path, sourceOf(options)),
  }),
  "apple-pef": container("apple-pef", {
    ...EXTRACTABLE_ROLE_CONTAINER,
    readerLimitation:
      "PEF inventory reports Joy!peff container headers, section headers and CFM loader import/export tables and serves stored section bytes. Pattern-initialized data (pidata) is not expanded, relocations are not applied, and code is not executed.",
    createReader: (path, options) =>
      new ApplePefArtifactReader(
        path,
        sourceOf(options),
        options.readerLimits?.expanded_bytes,
      ),
  }),
  "mql-program": container("mql-program", {
    ...EXTRACTABLE_ROLE_CONTAINER,
    readerLimitation:
      "MetaTrader EX4 and EX5 inventory reports the container, program type, build value, the copyright, link and version properties, and the resource table. The code body and resource payloads are listed as stored byte ranges; REA does not decrypt, decompress, disassemble or decompile them. #property description and other source facts are not in the readable header.",
    createReader: (path, options) =>
      new MqlProgramArtifactReader(
        path,
        sourceOf(options),
        options.readerLimits?.expanded_bytes,
      ),
  }),
  mcuboot: container("mcuboot", {
    roleContainer: true,
    retainClassifiedSource: true,
    extractable: true,
    absentInventory: "unavailable",
    readerLimitation: MCUBOOT_INVENTORY_SCOPE,
    createReader: (path, options) =>
      new McubootArtifactReader(path, sourceOf(options), options.integrity),
  }),
  "qualcomm-mbn": container("qualcomm-mbn", {
    ...EXTRACTABLE_ROLE_CONTAINER,
    readerLimitation:
      "Qualcomm MBN inventory reports the header fields (40 bytes for v3 and v5, 48 for v6) and the stored code, signature, certificate-chain and metadata ranges. For an ELF image whose program headers declare a Qualcomm hash segment it decodes the hash-segment header, hash count and per-program-header hash positions, listing the first 64 positions inline. Signatures and certificates are located, not verified; hashes are not recomputed and nothing is executed. Ranges outside the file or the ELF hash segment are reported as limitations and omitted from inventory.",
    createReader: (path, options) =>
      new QualcommMbnArtifactReader(path, sourceOf(options)),
  }),
  "ntfs-mft": described("ntfs-mft", {
    ...plain,
    retainClassifiedSource: true,
    readerLimitation:
      "MFT inventory reports whole-stream counts and up to 32 physical FILE record details, including fixup coverage, supported names, timestamps, declared sizes and attributes. Bounded attribute-list links expose verified metadata from acquired extension records, with explicit reference outcomes and omissions. Nonresident list values and file contents are not recovered; full paths and complete change history are not established. Use inspect_ntfs_journal for caller-paired journal events.",
    createReader: (path, options) =>
      new NtfsMftArtifactReader(path, sourceOf(options)),
  }),
  "systemd-journal": described("systemd-journal", {
    ...plain,
    role: "resource",
    retainClassifiedSource: true,
    readerLimitation:
      "Systemd journal inventory reports the file header and the first 32 object headers, including counts by object type, declared header and arena sizes, and object extents; later object headers page through inspect_analysis_view's format_record_headers collection, which re-reads the unchanged file. Object payloads are not decompressed or decoded, so entries, fields, timestamps and boot filters are not available; file integrity and authenticity are not established.",
    createReader: (path, options) =>
      new SystemdJournalArtifactReader(path, sourceOf(options)),
  }),
  "auditd-log": described("auditd-log", {
    ...plain,
    role: "resource",
    retainClassifiedSource: true,
    readerLimitation: `auditd log inventory reports record and event totals, per-type counts and a sample of events joined by node, timestamp and serial. It counts out-of-order and malformed records. Duplicate record and interleaving checks cover only ${AUDITD_RETAINED_EVENT_SCOPE}. Records for other events still contribute to the totals. Record key-value fields, hex and escaped values, argument ordering and decoded syscall or permission meanings are not interpreted. The log is not treated as complete or authentic. Set artifact_limits.auditd_log.file_bytes to change the file-size allowance.`,
    createReader: (path, options) =>
      new AuditdLogArtifactReader(
        path,
        sourceOf(options),
        options.readerLimits?.auditd_log,
      ),
  }),
  "kubernetes-audit-log": described("kubernetes-audit-log", {
    ...plain,
    role: "resource",
    retainClassifiedSource: true,
    readerLimitation:
      "Kubernetes audit log inventory reports line, stage and verb totals and a bounded sample of requests joined by auditID. It counts malformed lines, oversized record skips, repeated stages, and requests without a recorded terminal stage. Set artifact_limits.kubernetes_audit_log.line_bytes to change the per-record allowance and file_bytes to change the file-size allowance. Request and response object bodies, annotations, user uid/extra fields and audit policy are not interpreted. Source completeness and authenticity are unknown.",
    createReader: (path, options) =>
      new KubernetesAuditLogArtifactReader(
        path,
        sourceOf(options),
        options.readerLimits?.kubernetes_audit_log,
      ),
  }),
  unknown: described("unknown", plain),
} satisfies Record<
  Exclude<ArtifactFormatId, ZipPackageFormat>,
  FormatDescriptor
>;

const ZIP_FORMATS = Object.fromEntries(
  ZIP_PACKAGE_FORMATS.map((id) => [id, zipDescriptor(id)]),
) as {
  readonly [Id in ZipPackageFormat]: ReturnType<typeof zipDescriptor>;
};

const ARTIFACT_FORMAT_REGISTRY = {
  ...NON_ZIP_FORMATS,
  ...ZIP_FORMATS,
};

export const ARTIFACT_FORMATS: {
  readonly [Id in ArtifactFormatId]: (typeof ARTIFACT_FORMAT_REGISTRY)[Id];
} = ARTIFACT_FORMAT_REGISTRY;

const listedFormatIds: readonly ArtifactFormatId[] = ARTIFACT_FORMAT_IDS;

export const artifactFormatDescriptor = (
  format: string,
): FormatDescriptor | undefined =>
  listedFormatIds.some((id) => id === format)
    ? ARTIFACT_FORMATS[format as ArtifactFormatId]
    : undefined;
