import { err, ok, type Result } from "../result.js";
import { isStrictUtf8 } from "../strictUtf8.js";
import {
  DepsJsonScanner,
  limitFailure,
  malformedJson,
  remainingBudgetForDepth,
  type DotnetDepsParseError,
} from "./depsJsonScanner.js";
import {
  chargeDiagnosticBytes,
  DIAGNOSTIC_OVERHEAD_BYTES,
  estimateAssetBytes,
  fileNameOf,
  fitsBudget,
  flattenParsedTargets,
  refundLibrary,
  refundSection,
  refundTarget,
  TARGET_OVERHEAD_BYTES,
  type DotnetDepsAsset,
  type DotnetDepsAssetKind,
  type LibraryBucket,
  type ParseState,
  type SectionBucket,
  type TargetBucket,
} from "./depsManifestBuckets.js";

export type { DotnetDepsParseError } from "./depsJsonScanner.js";
export type {
  DotnetDepsAsset,
  DotnetDepsAssetKind,
} from "./depsManifestBuckets.js";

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

interface SectionParseContext {
  readonly targetName: string;
  readonly targetBucket: TargetBucket;
  readonly libraryKey: string;
  readonly libraryBucket: LibraryBucket;
  readonly sectionKey: string;
  readonly assetKind: DotnetDepsAssetKind | "runtimeTargets";
}

const refundAssetEntry = (
  state: ParseState,
  ctx: SectionParseContext,
  sectionBucket: SectionBucket,
  assetPath: string,
): void => {
  const prev = sectionBucket.entries.get(assetPath);
  if (prev === undefined) return;
  state.retainedBytes -= prev.bytes;
  ctx.targetBucket.bytes -= prev.bytes;
  ctx.libraryBucket.bytes -= prev.bytes;
  sectionBucket.bytes -= prev.bytes;
  ctx.targetBucket.diagnosticsBytes -= prev.diagnosticsBytes;
  ctx.libraryBucket.diagnosticsBytes -= prev.diagnosticsBytes;
  sectionBucket.diagnosticsBytes -= prev.diagnosticsBytes;
  sectionBucket.entries.delete(assetPath);
};

const recordSectionEntry = (
  state: ParseState,
  ctx: SectionParseContext,
  sectionBucket: SectionBucket,
  entry: {
    readonly assetPath: string;
    readonly kind: DotnetDepsAssetKind | undefined;
  },
): DotnetDepsParseError | undefined => {
  refundAssetEntry(state, ctx, sectionBucket, entry.assetPath);
  if (entry.kind === undefined) {
    const diagnostic = `Unsupported or missing runtimeTargets assetType for ${entry.assetPath} (${ctx.libraryKey} in ${ctx.targetName}).`;
    const charged = chargeDiagnosticBytes(
      state,
      [ctx.targetBucket, ctx.libraryBucket, sectionBucket],
      diagnostic,
    );
    if ("kind" in charged) return charged;
    sectionBucket.entries.set(entry.assetPath, {
      diagnostic,
      bytes: charged.growth,
      diagnosticsBytes: charged.growth,
    });
    return undefined;
  }
  const fileName = fileNameOf(entry.assetPath);
  if (fileName.length === 0) return undefined;
  const growth = estimateAssetBytes({
    target: ctx.targetName,
    library: ctx.libraryKey,
    assetPath: entry.assetPath,
    fileName,
  });
  if (!fitsBudget(state.retainedBytes, growth, state.maxRetainedBytes))
    return limitFailure(
      ".deps.json manifest assets exceed the retained metadata budget.",
    );
  state.retainedBytes += growth;
  ctx.targetBucket.bytes += growth;
  ctx.libraryBucket.bytes += growth;
  sectionBucket.bytes += growth;
  sectionBucket.entries.set(entry.assetPath, {
    asset: {
      target: ctx.targetName,
      library: ctx.libraryKey,
      asset_path: entry.assetPath,
      file_name: fileName,
      asset_kind: entry.kind,
    },
    bytes: growth,
    diagnosticsBytes: 0,
  });
  return undefined;
};

const parseSectionObject = (
  scanner: DepsJsonScanner,
  state: ParseState,
  ctx: SectionParseContext,
): DotnetDepsParseError | undefined => {
  refundSection(state, ctx.targetBucket, ctx.libraryBucket, ctx.sectionKey);
  if (scanner.peek() !== 0x7b) {
    const skipErr = scanner.skipValue(4);
    if (skipErr !== undefined) return skipErr;
    const label =
      ctx.assetKind === "runtimeTargets" ? "runtimeTargets" : ctx.assetKind;
    const diagnostic = `Malformed ${label} section for ${ctx.libraryKey} in target ${ctx.targetName}.`;
    const charged = chargeDiagnosticBytes(
      state,
      [ctx.targetBucket, ctx.libraryBucket],
      diagnostic,
    );
    if ("kind" in charged) return charged;
    ctx.libraryBucket.sections.set(ctx.sectionKey, {
      kind: ctx.assetKind,
      entries: new Map(),
      sectionDiagnostic: diagnostic,
      bytes: charged.growth,
      diagnosticsBytes: charged.growth,
    });
    return undefined;
  }
  const sectionBucket: SectionBucket = {
    kind: ctx.assetKind,
    entries: new Map(),
    bytes: 0,
    diagnosticsBytes: 0,
  };
  ctx.libraryBucket.sections.set(ctx.sectionKey, sectionBucket);

  return scanner.readObjectEntries(5, () => {
    const keyRes = scanner.readString(5, remainingBudgetForDepth(state, 5));
    if (!keyRes.ok) return keyRes.error;
    const colErr = scanner.expectColon();
    if (colErr !== undefined) return colErr;
    let resolvedKind: DotnetDepsAssetKind | undefined;
    if (ctx.assetKind === "runtimeTargets") {
      const kindRes = parseRuntimeTargetsEntry(scanner);
      if (!kindRes.ok) return kindRes.error;
      resolvedKind = kindRes.value;
    } else {
      const skipErr = scanner.skipValue(5);
      if (skipErr !== undefined) return skipErr;
      resolvedKind = ctx.assetKind;
    }
    return recordSectionEntry(state, ctx, sectionBucket, {
      assetPath: keyRes.value,
      kind: resolvedKind,
    });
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
  target: {
    readonly name: string;
    readonly bucket: TargetBucket;
    readonly libraryKey: string;
  },
): DotnetDepsParseError | undefined => {
  const libraryBucket: LibraryBucket = {
    sections: new Map(),
    bytes: 0,
    diagnosticsBytes: 0,
  };
  target.bucket.libraries.set(target.libraryKey, libraryBucket);
  return scanner.readObjectEntries(4, () => {
    const keyRes = scanner.readKnownKeyOrSkip(14);
    if (!keyRes.ok) return keyRes.error;
    const colErr = scanner.expectColon();
    if (colErr !== undefined) return colErr;
    const assetKind =
      keyRes.value === null ? undefined : SECTION_KIND_BY_KEY[keyRes.value];
    if (assetKind === undefined || keyRes.value === null)
      return scanner.skipValue(4);
    return parseSectionObject(scanner, state, {
      targetName: target.name,
      targetBucket: target.bucket,
      libraryKey: target.libraryKey,
      libraryBucket,
      sectionKey: keyRes.value,
      assetKind,
    });
  });
};

const parseTargetLibrariesObject = (
  scanner: DepsJsonScanner,
  state: ParseState,
  targetName: string,
  targetBucket: TargetBucket,
): DotnetDepsParseError | undefined =>
  scanner.readObjectEntries(3, () => {
    const keyRes = scanner.readString(3, remainingBudgetForDepth(state, 3));
    if (!keyRes.ok) return keyRes.error;
    const libraryKey = keyRes.value;
    const colErr = scanner.expectColon();
    if (colErr !== undefined) return colErr;
    refundLibrary(state, targetBucket, libraryKey);
    if (scanner.peek() !== 0x7b) {
      const skipErr = scanner.skipValue(3);
      if (skipErr !== undefined) return skipErr;
      const diagnostic = `Library ${libraryKey} in target ${targetName} is not an object.`;
      const charged = chargeDiagnosticBytes(state, [targetBucket], diagnostic);
      if ("kind" in charged) return charged;
      targetBucket.libraries.set(libraryKey, {
        sections: new Map(),
        diagnostic,
        bytes: charged.growth,
        diagnosticsBytes: charged.growth,
      });
      return undefined;
    }
    return parseLibraryObject(scanner, state, {
      name: targetName,
      bucket: targetBucket,
      libraryKey,
    });
  });

const parseTargetsObject = (
  scanner: DepsJsonScanner,
  state: ParseState,
): DotnetDepsParseError | undefined =>
  scanner.readObjectEntries(2, () => {
    const keyRes = scanner.readString(2, remainingBudgetForDepth(state, 2));
    if (!keyRes.ok) return keyRes.error;
    const targetName = keyRes.value;
    refundTarget(state, targetName);
    const targetGrowth = TARGET_OVERHEAD_BYTES + 2 * targetName.length;
    if (!fitsBudget(state.retainedBytes, targetGrowth, state.maxRetainedBytes))
      return limitFailure(
        ".deps.json manifest targets exceed the retained metadata budget.",
      );
    state.retainedBytes += targetGrowth;
    const targetBucket: TargetBucket = {
      nameBytes: targetGrowth,
      libraries: new Map(),
      bytes: targetGrowth,
      diagnosticsBytes: 0,
    };
    state.targets.set(targetName, targetBucket);
    const colErr = scanner.expectColon();
    if (colErr !== undefined) return colErr;
    if (scanner.peek() !== 0x7b) {
      const skipErr = scanner.skipValue(2);
      if (skipErr !== undefined) return skipErr;
      const diagnostic = `Target ${targetName} in .deps.json is not an object.`;
      const growth = DIAGNOSTIC_OVERHEAD_BYTES + 2 * diagnostic.length;
      if (!fitsBudget(state.retainedBytes, growth, state.maxRetainedBytes))
        return limitFailure();
      state.retainedBytes += growth;
      targetBucket.bytes += growth;
      targetBucket.diagnosticsBytes += growth;
      targetBucket.libraries.set("", {
        sections: new Map(),
        diagnostic,
        bytes: growth,
        diagnosticsBytes: growth,
      });
      return undefined;
    }
    return parseTargetLibrariesObject(scanner, state, targetName, targetBucket);
  });

/**
 * Parse a .NET `.deps.json` manifest into its declared targets, deployed
 * runtime/native/resource assets, and any non-fatal entry diagnostics.
 * Scans JSON iteratively while bounding allocation and `maxRetainedBytes`
 * before materializing retained targets, assets, diagnostics, or deep subtrees,
 * and follows RFC 8259 / JSON.parse last-key-wins semantics on duplicates.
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
    targets: new Map(),
    maxRetainedBytes,
    retainedBytes: 0,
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
    state.targets.clear();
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

  const flattened = flattenParsedTargets(state);
  return ok({
    manifest: {
      runtime_target: state.runtimeTarget,
      targets: flattened.targets,
      assets: flattened.assets,
    },
    diagnostics: flattened.diagnostics,
    diagnosticsBytes: flattened.diagnosticsBytes,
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
