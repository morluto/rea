import { err, ok, type Result } from "../result.js";
import { isStrictUtf8 } from "../strictUtf8.js";
import {
  DepsJsonScanner,
  limitFailure,
  malformedJson,
  remainingBudgetForDepth,
  type DotnetDepsParseError,
} from "./depsJsonScanner.js";

export type { DotnetDepsParseError } from "./depsJsonScanner.js";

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

const fileNameOf = (assetPath: string): string => {
  const slash = Math.max(
    assetPath.lastIndexOf("/"),
    assetPath.lastIndexOf("\\"),
  );
  return slash < 0 ? assetPath : assetPath.slice(slash + 1);
};

const ASSET_OVERHEAD_BYTES = 160;
const DIAGNOSTIC_OVERHEAD_BYTES = 64;
const TARGET_OVERHEAD_BYTES = 64;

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

interface ParseState {
  runtimeTarget: string | null;
  targets: string[];
  assets: DotnetDepsAsset[];
  diagnostics: string[];
  readonly maxRetainedBytes: number | undefined;
  retainedBytes: number;
  diagnosticsBytes: number;
}

const pushDiagnostic = (state: ParseState, message: string): boolean => {
  const growth = DIAGNOSTIC_OVERHEAD_BYTES + 2 * message.length;
  if (!fitsBudget(state.retainedBytes, growth, state.maxRetainedBytes))
    return false;
  state.retainedBytes += growth;
  state.diagnosticsBytes += growth;
  state.diagnostics.push(message);
  return true;
};

const recordAsset = (
  state: ParseState,
  asset: {
    readonly target: string;
    readonly library: string;
    readonly assetPath: string;
    readonly assetKind: DotnetDepsAssetKind;
  },
): boolean => {
  const fileName = fileNameOf(asset.assetPath);
  if (fileName.length === 0) return true;
  const growth = estimateAssetBytes(
    asset.target,
    asset.library,
    asset.assetPath,
    fileName,
  );
  if (!fitsBudget(state.retainedBytes, growth, state.maxRetainedBytes))
    return false;
  state.retainedBytes += growth;
  state.assets.push({
    target: asset.target,
    library: asset.library,
    asset_path: asset.assetPath,
    file_name: fileName,
    asset_kind: asset.assetKind,
  });
  return true;
};

const mapRuntimeTargetAssetType = (
  assetType: string | undefined,
): DotnetDepsAssetKind | undefined => {
  if (assetType === "runtime") return "runtime";
  if (assetType === "native") return "native";
  if (assetType === "resources" || assetType === "resource") return "resource";
  return undefined;
};

const parseRuntimeTargetValue = (
  scanner: DepsJsonScanner,
  state: ParseState,
): DotnetDepsParseError | undefined => {
  if (scanner.peek() !== 0x7b) {
    if (state.runtimeTarget !== null) {
      state.retainedBytes -= 2 * state.runtimeTarget.length;
      state.runtimeTarget = null;
    }
    return scanner.skipValue(1);
  }
  let nameValue: string | null = null;
  const errObj = scanner.readObjectEntries(2, () => {
    const keyRes = scanner.readKnownKeyOrSkip(4);
    if (!keyRes.ok) return keyRes.error;
    const colErr = scanner.expectColon();
    if (colErr !== undefined) return colErr;
    if (keyRes.value !== "name") return scanner.skipValue(2);
    if (scanner.peek() !== 0x22) {
      nameValue = null;
      return scanner.skipValue(2);
    }
    const prevBytes =
      state.runtimeTarget === null ? 0 : 2 * state.runtimeTarget.length;
    const rem = remainingBudgetForDepth(state, 2);
    const valRes = scanner.readString(
      2,
      rem === undefined ? undefined : rem + prevBytes,
    );
    if (!valRes.ok) return valRes.error;
    nameValue = valRes.value;
    return undefined;
  });
  if (errObj !== undefined) return errObj;
  const prevBytes =
    state.runtimeTarget === null ? 0 : 2 * state.runtimeTarget.length;
  state.retainedBytes -= prevBytes;
  if (nameValue !== null) {
    const nextStr: string = nameValue;
    if (
      !fitsBudget(
        state.retainedBytes,
        2 * nextStr.length,
        state.maxRetainedBytes,
      )
    )
      return limitFailure();
    state.retainedBytes += 2 * nextStr.length;
    state.runtimeTarget = nextStr;
  } else {
    state.runtimeTarget = null;
  }
  return undefined;
};

const parseRuntimeTargetsEntry = (
  scanner: DepsJsonScanner,
): Result<DotnetDepsAssetKind | undefined, DotnetDepsParseError> => {
  if (scanner.peek() !== 0x7b) {
    const skipErr = scanner.skipValue(6);
    return skipErr !== undefined ? err(skipErr) : ok(undefined);
  }
  let kind: DotnetDepsAssetKind | undefined;
  const objErr = scanner.readObjectEntries(6, () => {
    const keyRes = scanner.readKnownKeyOrSkip(9);
    if (!keyRes.ok) return keyRes.error;
    const colErr = scanner.expectColon();
    if (colErr !== undefined) return colErr;
    if (keyRes.value !== "assetType") return scanner.skipValue(6);
    if (scanner.peek() !== 0x22) {
      kind = undefined;
      return scanner.skipValue(6);
    }
    const valRes = scanner.readKnownKeyOrSkip(16);
    if (!valRes.ok) return valRes.error;
    kind =
      valRes.value === null
        ? undefined
        : mapRuntimeTargetAssetType(valRes.value);
    return undefined;
  });
  return objErr !== undefined ? err(objErr) : ok(kind);
};

interface SectionSpec {
  readonly target: string;
  readonly library: string;
  readonly assetKind: DotnetDepsAssetKind | "runtimeTargets";
}

const parseSectionObject = (
  scanner: DepsJsonScanner,
  state: ParseState,
  spec: SectionSpec,
): DotnetDepsParseError | undefined => {
  if (scanner.peek() !== 0x7b) {
    const skipErr = scanner.skipValue(4);
    if (skipErr !== undefined) return skipErr;
    const label =
      spec.assetKind === "runtimeTargets" ? "runtimeTargets" : spec.assetKind;
    if (
      !pushDiagnostic(
        state,
        `Malformed ${label} section for ${spec.library} in target ${spec.target}.`,
      )
    )
      return limitFailure();
    return undefined;
  }
  return scanner.readObjectEntries(5, () => {
    const keyRes = scanner.readString(5, remainingBudgetForDepth(state, 5));
    if (!keyRes.ok) return keyRes.error;
    const colErr = scanner.expectColon();
    if (colErr !== undefined) return colErr;
    let resolvedKind: DotnetDepsAssetKind | undefined;
    if (spec.assetKind === "runtimeTargets") {
      const kindRes = parseRuntimeTargetsEntry(scanner);
      if (!kindRes.ok) return kindRes.error;
      resolvedKind = kindRes.value;
    } else {
      const skipErr = scanner.skipValue(5);
      if (skipErr !== undefined) return skipErr;
      resolvedKind = spec.assetKind;
    }
    if (resolvedKind === undefined) {
      if (
        !pushDiagnostic(
          state,
          `Unsupported or missing runtimeTargets assetType for ${keyRes.value} (${spec.library} in ${spec.target}).`,
        )
      )
        return limitFailure();
      return undefined;
    }
    if (
      !recordAsset(state, {
        target: spec.target,
        library: spec.library,
        assetPath: keyRes.value,
        assetKind: resolvedKind,
      })
    )
      return limitFailure(
        ".deps.json manifest assets exceed the retained metadata budget.",
      );
    return undefined;
  });
};

const SECTION_KIND_BY_KEY: Readonly<
  Record<string, DotnetDepsAssetKind | "runtimeTargets">
> = {
  runtime: "runtime",
  native: "native",
  resources: "resource",
  runtimeTargets: "runtimeTargets",
};

const parseLibraryObject = (
  scanner: DepsJsonScanner,
  state: ParseState,
  target: string,
  library: string,
): DotnetDepsParseError | undefined =>
  scanner.readObjectEntries(4, () => {
    const keyRes = scanner.readKnownKeyOrSkip(14);
    if (!keyRes.ok) return keyRes.error;
    const colErr = scanner.expectColon();
    if (colErr !== undefined) return colErr;
    const assetKind =
      keyRes.value === null ? undefined : SECTION_KIND_BY_KEY[keyRes.value];
    return assetKind === undefined
      ? scanner.skipValue(4)
      : parseSectionObject(scanner, state, { target, library, assetKind });
  });

const parseTargetLibrariesObject = (
  scanner: DepsJsonScanner,
  state: ParseState,
  targetName: string,
): DotnetDepsParseError | undefined =>
  scanner.readObjectEntries(3, () => {
    const keyRes = scanner.readString(3, remainingBudgetForDepth(state, 3));
    if (!keyRes.ok) return keyRes.error;
    const colErr = scanner.expectColon();
    if (colErr !== undefined) return colErr;
    if (scanner.peek() !== 0x7b) {
      const skipErr = scanner.skipValue(3);
      if (skipErr !== undefined) return skipErr;
      if (
        !pushDiagnostic(
          state,
          `Library ${keyRes.value} in target ${targetName} is not an object.`,
        )
      )
        return limitFailure();
      return undefined;
    }
    return parseLibraryObject(scanner, state, targetName, keyRes.value);
  });

const parseTargetsObject = (
  scanner: DepsJsonScanner,
  state: ParseState,
): DotnetDepsParseError | undefined =>
  scanner.readObjectEntries(2, () => {
    const keyRes = scanner.readString(2, remainingBudgetForDepth(state, 2));
    if (!keyRes.ok) return keyRes.error;
    const targetName = keyRes.value;
    const targetGrowth = TARGET_OVERHEAD_BYTES + 2 * targetName.length;
    if (!fitsBudget(state.retainedBytes, targetGrowth, state.maxRetainedBytes))
      return limitFailure(
        ".deps.json manifest targets exceed the retained metadata budget.",
      );
    state.retainedBytes += targetGrowth;
    state.targets.push(targetName);
    const colErr = scanner.expectColon();
    if (colErr !== undefined) return colErr;
    if (scanner.peek() !== 0x7b) {
      const skipErr = scanner.skipValue(2);
      if (skipErr !== undefined) return skipErr;
      if (
        !pushDiagnostic(
          state,
          `Target ${targetName} in .deps.json is not an object.`,
        )
      )
        return limitFailure();
      return undefined;
    }
    return parseTargetLibrariesObject(scanner, state, targetName);
  });

/**
 * Parse a .NET `.deps.json` manifest into its declared targets, deployed
 * runtime/native/resource assets, and any non-fatal entry diagnostics.
 * Scans JSON iteratively while bounding allocation and `maxRetainedBytes`
 * before materializing retained targets, assets, diagnostics, or deep subtrees.
 */
export const parseDotnetDepsJson = (
  source: string | Uint8Array,
  maxRetainedBytes?: number,
): Result<DotnetDepsParseResult, DotnetDepsParseError> => {
  if (typeof source !== "string" && !isStrictUtf8(source))
    return err({
      kind: "malformed",
      message:
        "Invalid .deps.json UTF-8 encoding: file contains malformed byte sequences.",
    });

  const state: ParseState = {
    runtimeTarget: null,
    targets: [],
    assets: [],
    diagnostics: [],
    maxRetainedBytes,
    retainedBytes: 0,
    diagnosticsBytes: 0,
  };
  const scanner = new DepsJsonScanner(source, state);
  const first = scanner.peek();
  if (first === -1) return err(malformedJson("Unexpected end of JSON input"));
  if (first !== 0x7b) {
    const skipErr = scanner.skipValue(0);
    if (skipErr !== undefined) return err(skipErr);
    scanner.skipWhitespace();
    return err(
      scanner.atEnd
        ? {
            kind: "malformed",
            message: ".deps.json manifest is missing a targets object.",
          }
        : malformedJson("Unexpected trailing tokens"),
    );
  }

  let hasTargetsObject = false;
  const resetTargets = (): void => {
    state.targets = [];
    state.assets = [];
    state.diagnostics = [];
    state.diagnosticsBytes = 0;
    state.retainedBytes =
      state.runtimeTarget === null ? 0 : 2 * state.runtimeTarget.length;
  };

  const rootErr = scanner.readObjectEntries(1, () => {
    const keyRes = scanner.readKnownKeyOrSkip(13);
    if (!keyRes.ok) return keyRes.error;
    const colErr = scanner.expectColon();
    if (colErr !== undefined) return colErr;
    if (keyRes.value === "runtimeTarget")
      return parseRuntimeTargetValue(scanner, state);
    if (keyRes.value === "targets") {
      resetTargets();
      hasTargetsObject = scanner.peek() === 0x7b;
      return hasTargetsObject
        ? parseTargetsObject(scanner, state)
        : scanner.skipValue(1);
    }
    return scanner.skipValue(1);
  });
  if (rootErr !== undefined) return err(rootErr);
  scanner.skipWhitespace();
  if (!scanner.atEnd)
    return err(malformedJson("Unexpected trailing tokens after root object"));
  if (!hasTargetsObject)
    return err({
      kind: "malformed",
      message: ".deps.json manifest is missing a targets object.",
    });

  return ok({
    manifest: {
      runtime_target: state.runtimeTarget,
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
