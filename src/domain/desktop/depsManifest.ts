export type DotnetDepsAssetKind = "runtime" | "native" | "resource";

export interface DotnetDepsAsset {
  readonly target: string;
  readonly library: string;
  readonly asset_path: string;
  readonly file_name: string;
  readonly asset_kind: DotnetDepsAssetKind;
}

export interface DotnetDepsManifest {
  readonly runtime_target: string | null;
  readonly targets: readonly string[];
  readonly assets: readonly DotnetDepsAsset[];
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const fileNameOf = (assetPath: string): string => {
  const slash = Math.max(
    assetPath.lastIndexOf("/"),
    assetPath.lastIndexOf("\\"),
  );
  return slash < 0 ? assetPath : assetPath.slice(slash + 1);
};

const collectSectionAssets = (
  target: string,
  library: string,
  section: unknown,
  assetKind: DotnetDepsAssetKind,
  assets: DotnetDepsAsset[],
): void => {
  if (!isRecord(section)) return;
  for (const assetPath of Object.keys(section)) {
    const fileName = fileNameOf(assetPath);
    if (fileName.length === 0) continue;
    assets.push({
      target,
      library,
      asset_path: assetPath,
      file_name: fileName,
      asset_kind: assetKind,
    });
  }
};

/**
 * Parse a .NET `.deps.json` manifest into its declared targets and deployed
 * runtime/native/resource assets, or undefined if the text is not a valid
 * `.deps.json` object.
 */
export const parseDotnetDepsJson = (
  text: string,
): DotnetDepsManifest | undefined => {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (!isRecord(parsed) || !isRecord(parsed.targets)) return undefined;

  const runtimeTarget =
    isRecord(parsed.runtimeTarget) &&
    typeof parsed.runtimeTarget.name === "string"
      ? parsed.runtimeTarget.name
      : null;

  const targets: string[] = [];
  const assets: DotnetDepsAsset[] = [];

  for (const [targetName, targetLibraries] of Object.entries(parsed.targets)) {
    targets.push(targetName);
    if (!isRecord(targetLibraries)) continue;
    for (const [libraryKey, libraryEntry] of Object.entries(targetLibraries)) {
      if (!isRecord(libraryEntry)) continue;
      collectSectionAssets(
        targetName,
        libraryKey,
        libraryEntry.runtime,
        "runtime",
        assets,
      );
      collectSectionAssets(
        targetName,
        libraryKey,
        libraryEntry.native,
        "native",
        assets,
      );
      collectSectionAssets(
        targetName,
        libraryKey,
        libraryEntry.resources,
        "resource",
        assets,
      );
    }
  }

  return {
    runtime_target: runtimeTarget,
    targets,
    assets,
  };
};

/**
 * Look up a deployed DLL (or asset filename) in a parsed `.deps.json`
 * manifest, returning every matching target, library key (`Name/Version`), and
 * asset path.
 */
export const lookupDotnetDepsDll = (
  manifest: DotnetDepsManifest,
  dllName: string,
  target?: string,
): readonly DotnetDepsAsset[] => {
  const needle = fileNameOf(dllName).toLowerCase();
  if (needle.length === 0) return [];
  return manifest.assets.filter(
    (asset) =>
      asset.file_name.toLowerCase() === needle &&
      (target === undefined || asset.target === target),
  );
};
