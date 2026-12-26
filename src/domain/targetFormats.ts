import {
  ZIP_PACKAGE_FORMATS,
  type ZipPackageFormat,
} from "./zipPackageFormat.js";

export const BINARY_TARGET_FORMAT_KINDS = {
  "analysis-database": "database",
  "mach-o": "executable",
  "mach-o-universal": "executable",
  elf: "executable",
  pe: "executable",
  "dos-mz": "executable",
  "dos-com": "executable",
  "raw-binary": "executable",
  "gamecube-dol": "executable",
  ...(Object.fromEntries(
    ZIP_PACKAGE_FORMATS.map((format) => [format, "archive"]),
  ) as Record<ZipPackageFormat, "archive">),
  asar: "archive",
  ines: "archive",
  "game-boy-rom": "archive",
  "gba-rom": "archive",
  nds: "archive",
  "renpy-archive": "archive",
  "anvil-region": "archive",
  "lua-bytecode": "archive",
  "mega-drive-rom": "archive",
  "n64-rom": "archive",
  "psx-exe": "archive",
  "godot-pck": "archive",
  unityfs: "archive",
  wxapkg: "archive",
  jimage: "archive",
  tar: "archive",
  ar: "archive",
  "dotnet-resources": "archive",
  dds: "archive",
  glb: "archive",
  ktx: "archive",
  ktx2: "archive",
  "ogg-opus": "archive",
  "riff-xma2": "archive",
  bink2: "archive",
  "vulkan-pipeline-cache": "archive",
  uimage: "archive",
  nso: "archive",
  nro: "archive",
  "android-boot-image": "archive",
  "android-dtbo": "archive",
  "android-ota-payload": "archive",
  "android-vbmeta": "archive",
  "android-sparse-image": "archive",
  "android-super-image": "archive",
  "ubi-image": "archive",
  romfs: "archive",
  ext4: "archive",
  erofs: "archive",
  iso9660: "archive",
  "qualcomm-mbn": "archive",
  "apple-img4": "archive",
  "apple-pef": "archive",
  "mql-program": "archive",
  dmg: "archive",
  pkg: "archive",
  "intel-hex": "archive",
  srec: "archive",
  "esp-image": "archive",
  uf2: "archive",
  dfuse: "archive",
  "amiga-hunk": "archive",
  bflt: "archive",
  "esp-flash-image": "archive",
  fit: "archive",
  "windows-prefetch": "archive",
  swf: "archive",
  mcuboot: "archive",
  "esp8266-image": "archive",
  "ntfs-mft": "archive",
  "systemd-journal": "archive",
  "auditd-log": "archive",
  "kubernetes-audit-log": "archive",
  plist: "artifact",
  javascript: "artifact",
  uefi: "artifact",
  evtx: "artifact",
  nettrace: "artifact",
  "windows-minidump": "artifact",
  sqlite: "artifact",
  "windows-shortcut": "artifact",
  "python-pyc": "artifact",
  "delphi-map": "artifact",
  "maven-pom": "artifact",
  "openapi-json": "artifact",
  "jvm-class": "artifact",
  baml: "artifact",
  devicetree: "artifact",
  "esp-nvs": "artifact",
  deb: "artifact",
  "labview-rsrc": "artifact",
  "hermes-bytecode": "artifact",
  "source-map": "artifact",
} as const;

export type TargetFormat = keyof typeof BINARY_TARGET_FORMAT_KINDS;
type TargetKind = (typeof BINARY_TARGET_FORMAT_KINDS)[TargetFormat];
export const binaryTargetKindMatches = (
  format: TargetFormat,
  kind: TargetKind,
): boolean =>
  BINARY_TARGET_FORMAT_KINDS[format] === kind ||
  (format === "psx-exe" && kind === "executable");

export type TargetFormatsOfKind<Kind extends TargetKind> = {
  [
    Format in TargetFormat
  ]: (typeof BINARY_TARGET_FORMAT_KINDS)[Format] extends Kind ? Format : never;
}[TargetFormat];

export const BINARY_TARGET_FORMATS = Object.keys(
  BINARY_TARGET_FORMAT_KINDS,
) as readonly TargetFormat[];

export const targetFormatsOfKind = <Kind extends TargetKind>(
  kind: Kind,
): TargetFormatsOfKind<Kind>[] =>
  BINARY_TARGET_FORMATS.filter(
    (format): format is TargetFormatsOfKind<Kind> =>
      BINARY_TARGET_FORMAT_KINDS[format] === kind,
  );

export const TARGET_FORMAT_HINTS = [
  "dos-com",
  "raw-binary",
  "gamecube-dol",
  "esp-flash-image",
  "esp8266-image",
] as const satisfies readonly TargetFormat[];

export type TargetFormatHint = (typeof TARGET_FORMAT_HINTS)[number];

export const CALLER_SELECTED_ROOT_FORMATS = [
  "esp8266-image",
] as const satisfies readonly TargetFormatHint[];
export type CallerSelectedRootFormat =
  (typeof CALLER_SELECTED_ROOT_FORMATS)[number];

export const callerSelectedRootFormat = (
  format: string,
): CallerSelectedRootFormat | undefined =>
  CALLER_SELECTED_ROOT_FORMATS.find((selected) => selected === format);
