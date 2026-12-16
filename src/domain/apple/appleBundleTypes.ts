export const APPLE_BUNDLE_EXTENSION =
  /\.(?:app|appex|xpc|framework|systemextension|dext|bundle|plugin|qlgenerator|mdimporter)$/iu;

export const OPENABLE_APPLE_BUNDLE_EXTENSIONS = [
  ".app",
  ".appex",
  ".framework",
  ".xpc",
  ".systemextension",
  ".bundle",
  ".plugin",
] as const;

export type OpenableAppleBundleExtension =
  (typeof OPENABLE_APPLE_BUNDLE_EXTENSIONS)[number];

export const openableAppleBundleExtension = (
  extension: string,
): OpenableAppleBundleExtension | undefined => {
  const lower = extension.toLowerCase();
  return OPENABLE_APPLE_BUNDLE_EXTENSIONS.find(
    (candidate) => candidate === lower,
  );
};

const UNOPENED_APPLE_BUNDLE_EXTENSIONS: readonly string[] = [
  ".dext",
  ".kext",
  ".qlgenerator",
  ".mdimporter",
];

export const isUnopenedAppleBundleExtension = (extension: string): boolean =>
  UNOPENED_APPLE_BUNDLE_EXTENSIONS.includes(extension.toLowerCase());

export const OPENABLE_APPLE_BUNDLE_TYPES_TEXT =
  OPENABLE_APPLE_BUNDLE_EXTENSIONS.join(", ");

export const INFO_PLIST_DECODE_MIB = 16;
