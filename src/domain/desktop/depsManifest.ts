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
  readonly diagnosticsBytes: number;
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
const DIAGNOSTIC_OVERHEAD_BYTES = 64;
const estimateAssetBytes = (
  target: string,
  library: string,
  assetPath: string,
  fileName: string,
): number =>
  ASSET_OVERHEAD_BYTES +
  2 * (target.length + library.length + assetPath.length + fileName.length);

const fitsBudget = (
  retainedBytes: number,
  growth: number,
  maxRetainedBytes: number | undefined,
): boolean =>
  maxRetainedBytes === undefined || retainedBytes + growth <= maxRetainedBytes;

const pushDiagnostic = (
  state: {
    readonly diagnostics: string[];
    readonly maxRetainedBytes: number | undefined;
    retainedBytes: number;
    diagnosticsBytes: number;
  },
  message: string,
): boolean => {
  const growth = DIAGNOSTIC_OVERHEAD_BYTES + 2 * message.length;
  if (!fitsBudget(state.retainedBytes, growth, state.maxRetainedBytes))
    return false;
  state.retainedBytes += growth;
  state.diagnosticsBytes += growth;
  state.diagnostics.push(message);
  return true;
};

const runtimeTargetAssetKind = (
  entry: unknown,
): DotnetDepsAssetKind | undefined => {
  if (!isRecord(entry) || typeof entry.assetType !== "string") return undefined;
  if (entry.assetType === "runtime") return "runtime";
  if (entry.assetType === "native") return "native";
  if (entry.assetType === "resources" || entry.assetType === "resource")
    return "resource";
  return undefined;
};

interface CollectContext {
  readonly target: string;
  readonly library: string;
  readonly assets: DotnetDepsAsset[];
  readonly diagnostics: string[];
  readonly maxRetainedBytes: number | undefined;
  retainedBytes: number;
  diagnosticsBytes: number;
}

const recordAsset = (
  context: CollectContext,
  assetPath: string,
  assetKind: DotnetDepsAssetKind,
): boolean => {
  const fileName = fileNameOf(assetPath);
  if (fileName.length === 0) return true;
  const growth = estimateAssetBytes(
    context.target,
    context.library,
    assetPath,
    fileName,
  );
  if (!fitsBudget(context.retainedBytes, growth, context.maxRetainedBytes))
    return false;
  context.retainedBytes += growth;
  context.assets.push({
    target: context.target,
    library: context.library,
    asset_path: assetPath,
    file_name: fileName,
    asset_kind: assetKind,
  });
  return true;
};

const collectSectionAssets = (
  context: CollectContext,
  section: unknown,
  assetKind: DotnetDepsAssetKind | "runtimeTargets",
): Result<undefined, DotnetDepsParseError> => {
  if (section === undefined) return ok(undefined);
  if (!isRecord(section)) {
    const label = assetKind === "runtimeTargets" ? "runtimeTargets" : assetKind;
    if (
      !pushDiagnostic(
        context,
        `Malformed ${label} section for ${context.library} in target ${context.target}.`,
      )
    )
      return err({
        kind: "limit",
        message:
          ".deps.json manifest metadata exceeds the retained metadata budget.",
      });
    return ok(undefined);
  }
  for (const [assetPath, entry] of Object.entries(section)) {
    const kind =
      assetKind === "runtimeTargets"
        ? runtimeTargetAssetKind(entry)
        : assetKind;
    if (kind === undefined) {
      if (
        !pushDiagnostic(
          context,
          `Unsupported or missing runtimeTargets assetType for ${assetPath} (${context.library} in ${context.target}).`,
        )
      )
        return err({
          kind: "limit",
          message:
            ".deps.json manifest metadata exceeds the retained metadata budget.",
        });
      continue;
    }
    if (!recordAsset(context, assetPath, kind))
      return err({
        kind: "limit",
        message:
          ".deps.json manifest assets exceed the retained metadata budget.",
      });
  }
  return ok(undefined);
};

const collectTargetLibraries = (
  state: {
    readonly targets: string[];
    readonly assets: DotnetDepsAsset[];
    readonly diagnostics: string[];
    readonly maxRetainedBytes: number | undefined;
    retainedBytes: number;
    diagnosticsBytes: number;
  },
  targetName: string,
  targetLibraries: unknown,
): Result<undefined, DotnetDepsParseError> => {
  const targetGrowth = 64 + 2 * targetName.length;
  if (!fitsBudget(state.retainedBytes, targetGrowth, state.maxRetainedBytes))
    return err({
      kind: "limit",
      message:
        ".deps.json manifest targets exceed the retained metadata budget.",
    });
  state.retainedBytes += targetGrowth;
  state.targets.push(targetName);
  if (!isRecord(targetLibraries)) {
    if (
      !pushDiagnostic(
        state,
        `Target ${targetName} in .deps.json is not an object.`,
      )
    )
      return err({
        kind: "limit",
        message:
          ".deps.json manifest metadata exceeds the retained metadata budget.",
      });
    return ok(undefined);
  }
  for (const [libraryKey, libraryEntry] of Object.entries(targetLibraries)) {
    if (!isRecord(libraryEntry)) {
      if (
        !pushDiagnostic(
          state,
          `Library ${libraryKey} in target ${targetName} is not an object.`,
        )
      )
        return err({
          kind: "limit",
          message:
            ".deps.json manifest metadata exceeds the retained metadata budget.",
        });
      continue;
    }
    for (const [section, assetKind] of [
      [libraryEntry.runtime, "runtime"],
      [libraryEntry.native, "native"],
      [libraryEntry.resources, "resource"],
      [libraryEntry.runtimeTargets, "runtimeTargets"],
    ] as const) {
      const ctx: CollectContext = {
        target: targetName,
        library: libraryKey,
        assets: state.assets,
        diagnostics: state.diagnostics,
        maxRetainedBytes: state.maxRetainedBytes,
        retainedBytes: state.retainedBytes,
        diagnosticsBytes: state.diagnosticsBytes,
      };
      const collected = collectSectionAssets(ctx, section, assetKind);
      state.retainedBytes = ctx.retainedBytes;
      state.diagnosticsBytes = ctx.diagnosticsBytes;
      if (!collected.ok) return collected;
    }
  }
  return ok(undefined);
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

  const retainedBytes = runtimeTarget === null ? 0 : 2 * runtimeTarget.length;
  if (!fitsBudget(retainedBytes, 0, maxRetainedBytes))
    return err({
      kind: "limit",
      message:
        ".deps.json manifest metadata exceeds the retained metadata budget.",
    });

  const state = {
    targets: [] as string[],
    assets: [] as DotnetDepsAsset[],
    diagnostics: [] as string[],
    maxRetainedBytes,
    retainedBytes,
    diagnosticsBytes: 0,
  };

  for (const [targetName, targetLibraries] of Object.entries(parsed.targets)) {
    const collected = collectTargetLibraries(
      state,
      targetName,
      targetLibraries,
    );
    if (!collected.ok) return collected;
  }

  return ok({
    manifest: {
      runtime_target: runtimeTarget,
      targets: state.targets,
      assets: state.assets,
    },
    diagnostics: state.diagnostics,
    diagnosticsBytes: state.diagnosticsBytes,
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
