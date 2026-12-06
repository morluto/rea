/** Bundle directories that binary routes open through their declared program file. */
export const OPENABLE_APPLE_BUNDLE_EXTENSIONS = [
  ".app",
  ".appex",
  ".framework",
  ".xpc",
  ".systemextension",
  ".bundle",
  ".plugin",
  // Audio plug-ins: Audio Unit, VST, VST3, AAX and CLAP. On macOS each is a
  // loadable bundle whose Info.plist declares its program file. A Windows or
  // Linux VST3 or AAX directory has no Info.plist, so it fails closed like
  // any other bundle without one.
  ".component",
  ".vst",
  ".vst3",
  ".aaxplugin",
  ".clap",
] as const;

export type OpenableAppleBundleExtension =
  (typeof OPENABLE_APPLE_BUNDLE_EXTENSIONS)[number];

/** Select an openable bundle type from a directory extension, ignoring case. */
export const openableAppleBundleExtension = (
  extension: string,
): OpenableAppleBundleExtension | undefined => {
  const lower = extension.toLowerCase();
  return OPENABLE_APPLE_BUNDLE_EXTENSIONS.find(
    (candidate) => candidate === lower,
  );
};

/**
 * Apple bundle directories that binary routes recognize but do not open, so
 * they are refused as unsupported rather than offered another directory route.
 */
const UNOPENED_APPLE_BUNDLE_EXTENSIONS: readonly string[] = [
  ".dext",
  ".kext",
  ".qlgenerator",
  ".mdimporter",
];

/** Whether a directory extension names an Apple bundle type that is not opened. */
export const isUnopenedAppleBundleExtension = (extension: string): boolean =>
  UNOPENED_APPLE_BUNDLE_EXTENSIONS.includes(extension.toLowerCase());

/**
 * Directory extensions the artifact inventory classifies as Apple bundles:
 * every type binary routes open, plus unopened types other than kernel
 * extensions.
 */
const INVENTORIED_APPLE_BUNDLE_EXTENSIONS: ReadonlySet<string> = new Set([
  ...OPENABLE_APPLE_BUNDLE_EXTENSIONS,
  ".dext",
  ".qlgenerator",
  ".mdimporter",
]);

/** Whether a directory name ends in an extension the inventory classifies as an Apple bundle. */
export const isInventoriedAppleBundleName = (name: string): boolean => {
  const dot = name.lastIndexOf(".");
  return (
    dot >= 0 &&
    INVENTORIED_APPLE_BUNDLE_EXTENSIONS.has(name.slice(dot).toLowerCase())
  );
};

/** Caller-facing list of the bundle directories binary routes open. */
export const OPENABLE_APPLE_BUNDLE_TYPES_TEXT =
  OPENABLE_APPLE_BUNDLE_EXTENSIONS.join(", ");

/** Decoded representation allowance for a binary or XML Info.plist, in MiB. */
export const INFO_PLIST_DECODE_MIB = 16;
