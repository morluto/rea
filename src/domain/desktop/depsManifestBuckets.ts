import { limitFailure, type DotnetDepsParseError } from "./depsJsonScanner.js";

export type DotnetDepsAssetKind = "runtime" | "native" | "resource";

export interface DotnetDepsAsset {
  readonly target: string;
  readonly library: string;
  readonly asset_path: string;
  readonly file_name: string;
  readonly asset_kind: DotnetDepsAssetKind;
}

export interface SectionBucket {
  readonly kind: DotnetDepsAssetKind | "runtimeTargets";
  readonly entries: Map<
    string,
    {
      readonly asset?: DotnetDepsAsset;
      readonly diagnostic?: string;
      readonly bytes: number;
      readonly diagnosticsBytes: number;
    }
  >;
  readonly sectionDiagnostic?: string;
  bytes: number;
  diagnosticsBytes: number;
}

export interface LibraryBucket {
  readonly sections: Map<string, SectionBucket>;
  readonly diagnostic?: string;
  bytes: number;
  diagnosticsBytes: number;
}

export interface TargetBucket {
  readonly nameBytes: number;
  readonly libraries: Map<string, LibraryBucket>;
  readonly diagnostic?: string;
  bytes: number;
  diagnosticsBytes: number;
}

export interface ParseState {
  runtimeTarget: string | null;
  readonly targets: Map<string, TargetBucket>;
  readonly maxRetainedBytes: number | undefined;
  retainedBytes: number;
}

export const DIAGNOSTIC_OVERHEAD_BYTES = 64;
export const TARGET_OVERHEAD_BYTES = 64;
export const LIBRARY_OVERHEAD_BYTES = 96;
export const SECTION_OVERHEAD_BYTES = 64;
const ASSET_OVERHEAD_BYTES = 160;

export const fileNameOf = (assetPath: string): string => {
  const slash = Math.max(
    assetPath.lastIndexOf("/"),
    assetPath.lastIndexOf("\\"),
  );
  return slash < 0 ? assetPath : assetPath.slice(slash + 1);
};

export const fitsBudget = (
  retainedBytes: number,
  growth: number,
  maxRetainedBytes: number | undefined,
): boolean =>
  maxRetainedBytes === undefined || retainedBytes + growth <= maxRetainedBytes;

export const estimateAssetBytes = (asset: {
  readonly target: string;
  readonly library: string;
  readonly assetPath: string;
  readonly fileName: string;
}): number =>
  ASSET_OVERHEAD_BYTES +
  2 *
    (asset.target.length +
      asset.library.length +
      asset.assetPath.length +
      asset.fileName.length);

export const refundTarget = (state: ParseState, targetName: string): void => {
  const existing = state.targets.get(targetName);
  if (existing === undefined) return;
  state.retainedBytes -= existing.bytes;
  state.targets.delete(targetName);
};

export const refundLibrary = (
  state: ParseState,
  target: TargetBucket,
  libraryKey: string,
): void => {
  const existing = target.libraries.get(libraryKey);
  if (existing === undefined) return;
  state.retainedBytes -= existing.bytes;
  target.bytes -= existing.bytes;
  target.diagnosticsBytes -= existing.diagnosticsBytes;
  target.libraries.delete(libraryKey);
};

export const refundSection = (
  state: ParseState,
  target: TargetBucket,
  library: LibraryBucket,
  sectionKey: string,
): void => {
  const existing = library.sections.get(sectionKey);
  if (existing === undefined) return;
  state.retainedBytes -= existing.bytes;
  target.bytes -= existing.bytes;
  library.bytes -= existing.bytes;
  target.diagnosticsBytes -= existing.diagnosticsBytes;
  library.diagnosticsBytes -= existing.diagnosticsBytes;
  library.sections.delete(sectionKey);
};

export const reserveTargetBucket = (
  state: ParseState,
  targetName: string,
): TargetBucket | DotnetDepsParseError => {
  const targetGrowth = TARGET_OVERHEAD_BYTES + 2 * targetName.length;
  if (!fitsBudget(state.retainedBytes, targetGrowth, state.maxRetainedBytes)) {
    return limitFailure(
      state.maxRetainedBytes,
      ".deps.json manifest targets exceed the retained metadata budget",
    );
  }
  state.retainedBytes += targetGrowth;
  const bucket: TargetBucket = {
    nameBytes: targetGrowth,
    libraries: new Map(),
    bytes: targetGrowth,
    diagnosticsBytes: 0,
  };
  state.targets.set(targetName, bucket);
  return bucket;
};

export const reserveLibraryBucket = (
  state: ParseState,
  targetBucket: TargetBucket,
  libraryKey: string,
  extraDiagnostic?: string,
): LibraryBucket | DotnetDepsParseError => {
  const baseGrowth = LIBRARY_OVERHEAD_BYTES + 2 * libraryKey.length;
  const diagGrowth =
    extraDiagnostic === undefined
      ? 0
      : DIAGNOSTIC_OVERHEAD_BYTES + 2 * extraDiagnostic.length;
  const growth = baseGrowth + diagGrowth;
  if (!fitsBudget(state.retainedBytes, growth, state.maxRetainedBytes)) {
    return limitFailure(
      state.maxRetainedBytes,
      ".deps.json manifest libraries exceed the retained metadata budget",
    );
  }
  state.retainedBytes += growth;
  targetBucket.bytes += growth;
  targetBucket.diagnosticsBytes += diagGrowth;
  const bucket: LibraryBucket = {
    sections: new Map(),
    ...(extraDiagnostic === undefined ? {} : { diagnostic: extraDiagnostic }),
    bytes: growth,
    diagnosticsBytes: diagGrowth,
  };
  targetBucket.libraries.set(libraryKey, bucket);
  return bucket;
};

export const reserveSectionBucket = (
  state: ParseState,
  targetBucket: TargetBucket,
  libraryBucket: LibraryBucket,
  params: {
    readonly sectionKey: string;
    readonly kind: DotnetDepsAssetKind | "runtimeTargets";
    readonly sectionDiagnostic?: string;
  },
): SectionBucket | DotnetDepsParseError => {
  const baseGrowth = SECTION_OVERHEAD_BYTES + 2 * params.sectionKey.length;
  const diagGrowth =
    params.sectionDiagnostic === undefined
      ? 0
      : DIAGNOSTIC_OVERHEAD_BYTES + 2 * params.sectionDiagnostic.length;
  const growth = baseGrowth + diagGrowth;
  if (!fitsBudget(state.retainedBytes, growth, state.maxRetainedBytes)) {
    return limitFailure(
      state.maxRetainedBytes,
      ".deps.json manifest library sections exceed the retained metadata budget",
    );
  }
  state.retainedBytes += growth;
  targetBucket.bytes += growth;
  libraryBucket.bytes += growth;
  targetBucket.diagnosticsBytes += diagGrowth;
  libraryBucket.diagnosticsBytes += diagGrowth;
  const bucket: SectionBucket = {
    kind: params.kind,
    entries: new Map(),
    ...(params.sectionDiagnostic === undefined
      ? {}
      : { sectionDiagnostic: params.sectionDiagnostic }),
    bytes: growth,
    diagnosticsBytes: diagGrowth,
  };
  libraryBucket.sections.set(params.sectionKey, bucket);
  return bucket;
};

export const chargeDiagnosticBytes = (
  state: ParseState,
  buckets: readonly { bytes: number; diagnosticsBytes: number }[],
  diagnostic: string,
): { readonly growth: number } | DotnetDepsParseError => {
  const growth = DIAGNOSTIC_OVERHEAD_BYTES + 2 * diagnostic.length;
  if (!fitsBudget(state.retainedBytes, growth, state.maxRetainedBytes))
    return limitFailure(
      state.maxRetainedBytes,
      ".deps.json manifest diagnostics exceed the retained metadata budget",
    );
  state.retainedBytes += growth;
  for (const bucket of buckets) {
    bucket.bytes += growth;
    bucket.diagnosticsBytes += growth;
  }
  return { growth };
};

const appendSectionEntries = (
  sectionBucket: SectionBucket,
  assets: DotnetDepsAsset[],
  diagnostics: string[],
): void => {
  if (sectionBucket.sectionDiagnostic !== undefined)
    diagnostics.push(sectionBucket.sectionDiagnostic);
  for (const entry of sectionBucket.entries.values()) {
    if (entry.asset !== undefined) assets.push(entry.asset);
    if (entry.diagnostic !== undefined) diagnostics.push(entry.diagnostic);
  }
};

const appendLibraryEntries = (
  libraryBucket: LibraryBucket,
  assets: DotnetDepsAsset[],
  diagnostics: string[],
): void => {
  if (libraryBucket.diagnostic !== undefined)
    diagnostics.push(libraryBucket.diagnostic);
  for (const sectionBucket of libraryBucket.sections.values())
    appendSectionEntries(sectionBucket, assets, diagnostics);
};

export const flattenParsedTargets = (
  state: ParseState,
): {
  readonly targets: string[];
  readonly assets: DotnetDepsAsset[];
  readonly diagnostics: string[];
  readonly diagnosticsBytes: number;
} => {
  const targets: string[] = [];
  const assets: DotnetDepsAsset[] = [];
  const diagnostics: string[] = [];
  let diagnosticsBytes = 0;

  for (const [targetName, targetBucket] of state.targets) {
    targets.push(targetName);
    diagnosticsBytes += targetBucket.diagnosticsBytes;
    if (targetBucket.diagnostic !== undefined)
      diagnostics.push(targetBucket.diagnostic);
    for (const libraryBucket of targetBucket.libraries.values())
      appendLibraryEntries(libraryBucket, assets, diagnostics);
  }
  return { targets, assets, diagnostics, diagnosticsBytes };
};
