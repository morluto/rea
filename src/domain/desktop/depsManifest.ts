import { err, ok, type Result } from "../result.js";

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

export interface DotnetDepsParseResult {
  readonly manifest: DotnetDepsManifest;
  readonly diagnostics: readonly string[];
}

export type DotnetDepsParseError =
  | { readonly kind: "malformed"; readonly message: string }
  | { readonly kind: "limit"; readonly message: string };

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const fileNameOf = (assetPath: string): string => {
  const slash = Math.max(
    assetPath.lastIndexOf("/"),
    assetPath.lastIndexOf("\\"),
  );
  return slash < 0 ? assetPath : assetPath.slice(slash + 1);
};

const ASSET_OVERHEAD_BYTES = 160;
const estimateAssetBytes = (
  target: string,
  library: string,
  assetPath: string,
  fileName: string,
): number =>
  ASSET_OVERHEAD_BYTES +
  2 * (target.length + library.length + assetPath.length + fileName.length);

const collectSectionAssets = (
  context: {
    readonly target: string;
    readonly library: string;
    readonly assetKind: DotnetDepsAssetKind;
    readonly assets: DotnetDepsAsset[];
    readonly maxRetainedBytes: number | undefined;
    retainedBytes: number;
  },
  section: unknown,
  diagnostics: string[],
): boolean => {
  if (section === undefined) return true;
  if (!isRecord(section)) {
    diagnostics.push(
      `Malformed ${context.assetKind} section for ${context.library} in target ${context.target}.`,
    );
    return true;
  }
  for (const assetPath of Object.keys(section)) {
    const fileName = fileNameOf(assetPath);
    if (fileName.length === 0) continue;
    const growth = estimateAssetBytes(
      context.target,
      context.library,
      assetPath,
      fileName,
    );
    if (
      context.maxRetainedBytes !== undefined &&
      context.retainedBytes + growth > context.maxRetainedBytes
    )
      return false;
    context.retainedBytes += growth;
    context.assets.push({
      target: context.target,
      library: context.library,
      asset_path: assetPath,
      file_name: fileName,
      asset_kind: context.assetKind,
    });
  }
  return true;
};

/**
 * Parse a .NET `.deps.json` manifest into its declared targets, deployed
 * runtime/native/resource assets, and any non-fatal entry diagnostics.
 * Checks `maxRetainedBytes` before allocating each asset when provided.
 */
export const parseDotnetDepsJson = (
  text: string,
  maxRetainedBytes?: number,
): Result<DotnetDepsParseResult, DotnetDepsParseError> => {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (cause: unknown) {
    return err({
      kind: "malformed",
      message: `Invalid .deps.json JSON: ${cause instanceof Error ? cause.message : String(cause)}`,
    });
  }
  if (!isRecord(parsed) || !isRecord(parsed.targets))
    return err({
      kind: "malformed",
      message: ".deps.json manifest is missing a targets object.",
    });

  const runtimeTarget =
    isRecord(parsed.runtimeTarget) &&
    typeof parsed.runtimeTarget.name === "string"
      ? parsed.runtimeTarget.name
      : null;

  const targets: string[] = [];
  const assets: DotnetDepsAsset[] = [];
  const diagnostics: string[] = [];
  let retainedBytes = runtimeTarget === null ? 0 : 2 * runtimeTarget.length;

  for (const [targetName, targetLibraries] of Object.entries(parsed.targets)) {
    targets.push(targetName);
    retainedBytes += 2 * targetName.length;
    if (!isRecord(targetLibraries)) {
      diagnostics.push(`Target ${targetName} in .deps.json is not an object.`);
      continue;
    }
    for (const [libraryKey, libraryEntry] of Object.entries(targetLibraries)) {
      if (!isRecord(libraryEntry)) {
        diagnostics.push(
          `Library ${libraryKey} in target ${targetName} is not an object.`,
        );
        continue;
      }
      for (const [section, assetKind] of [
        [libraryEntry.runtime, "runtime"],
        [libraryEntry.native, "native"],
        [libraryEntry.resources, "resource"],
      ] as const) {
        const ctx = {
          target: targetName,
          library: libraryKey,
          assetKind,
          assets,
          maxRetainedBytes,
          retainedBytes,
        };
        const withinBudget = collectSectionAssets(ctx, section, diagnostics);
        retainedBytes = ctx.retainedBytes;
        if (!withinBudget)
          return err({
            kind: "limit",
            message:
              ".deps.json manifest assets exceed the retained metadata budget.",
          });
      }
    }
  }

  return ok({
    manifest: {
      runtime_target: runtimeTarget,
      targets,
      assets,
    },
    diagnostics,
  });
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
