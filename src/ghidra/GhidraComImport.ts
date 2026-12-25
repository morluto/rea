import { isPrintableAsciiByte } from "../domain/printableAscii.js";
import { sha256Hex } from "../kernel/sha256Hex.js";
import { hasDosMzMagic } from "../domain/dosMz.js";
import type { ArtifactResourceScope } from "../resources/index.js";
import { AnalysisArtifactChangedError } from "../domain/analysisErrorCore.js";
import type { AnalysisError } from "../domain/analysisErrorBase.js";
import { err, ok, type Result } from "../domain/result.js";
import { classifyProviderFailure } from "../providers/classifyProviderFailure.js";
import {
  ghidraFileDialect,
  readGhidraProfileArtifact,
} from "./GhidraFileArtifacts.js";
import { ghidraSnapshotFileName } from "./GhidraTargetSnapshot.js";

const COM_SCORE_THRESHOLD = 12;

export const GHIDRA_COM_EXECUTABLE_FORMAT = "Old-style DOS Executable (COM)";
export const GHIDRA_COM_LOADER = "ComLoader";
export const GHIDRA_COM_BINARY_LOADER = "BinaryLoader";
export const GHIDRA_COM_LOAD_ADDRESS = "0000:0100";
export const GHIDRA_COM_LINEAR_ADDRESS = "0x100";
export const GHIDRA_COM_LOAD_SEGMENT = "0x0";
export const GHIDRA_COM_SEGMENT_REGISTER = "0x0";
export const GHIDRA_COM_BINARY_LOAD_ADDRESS = "1000:0100";
export const GHIDRA_COM_BINARY_LINEAR_ADDRESS = "0x10100";
export const GHIDRA_COM_BINARY_LOAD_SEGMENT = "0x1000";
export const GHIDRA_COM_BINARY_SEGMENT_REGISTER = "0x1000";

export const GHIDRA_COM_LOADER_REJECTIONS = [
  "filename_extension",
  "mz_signature",
  "recognition_score",
] as const;

export type GhidraComLoaderRejection =
  (typeof GHIDRA_COM_LOADER_REJECTIONS)[number];

export interface GhidraComImportSelection {
  readonly loader: typeof GHIDRA_COM_LOADER | typeof GHIDRA_COM_BINARY_LOADER;
  readonly loadAddress:
    | typeof GHIDRA_COM_LOAD_ADDRESS
    | typeof GHIDRA_COM_BINARY_LOAD_ADDRESS;
  readonly loadSegment:
    | typeof GHIDRA_COM_LOAD_SEGMENT
    | typeof GHIDRA_COM_BINARY_LOAD_SEGMENT;
  readonly linearAddress:
    | typeof GHIDRA_COM_LINEAR_ADDRESS
    | typeof GHIDRA_COM_BINARY_LINEAR_ADDRESS;
  readonly segmentRegister:
    | typeof GHIDRA_COM_SEGMENT_REGISTER
    | typeof GHIDRA_COM_BINARY_SEGMENT_REGISTER;
  readonly executableFormat: typeof GHIDRA_COM_EXECUTABLE_FORMAT | "Raw Binary";
  readonly fallback?: {
    readonly loader: typeof GHIDRA_COM_LOADER;
    readonly reason: GhidraComLoaderRejection;
  };
}

const binaryFallback = (
  reason: GhidraComLoaderRejection,
): GhidraComImportSelection => ({
  loader: GHIDRA_COM_BINARY_LOADER,
  loadAddress: GHIDRA_COM_BINARY_LOAD_ADDRESS,
  loadSegment: GHIDRA_COM_BINARY_LOAD_SEGMENT,
  linearAddress: GHIDRA_COM_BINARY_LINEAR_ADDRESS,
  segmentRegister: GHIDRA_COM_BINARY_SEGMENT_REGISTER,
  executableFormat: "Raw Binary",
  fallback: { loader: GHIDRA_COM_LOADER, reason },
});

const comLoaderSelection = (): GhidraComImportSelection => ({
  loader: GHIDRA_COM_LOADER,
  loadAddress: GHIDRA_COM_LOAD_ADDRESS,
  loadSegment: GHIDRA_COM_LOAD_SEGMENT,
  linearAddress: GHIDRA_COM_LINEAR_ADDRESS,
  segmentRegister: GHIDRA_COM_SEGMENT_REGISTER,
  executableFormat: GHIDRA_COM_EXECUTABLE_FORMAT,
});

const countDollarStrings = (data: Uint8Array): number => {
  let count = 0;
  const minLength = 4;
  const limit = data.length - minLength;
  let index = 0;
  while (index < limit && count < 3) {
    if (!isPrintableAsciiByte(data[index]!)) {
      index += 1;
      continue;
    }
    let end = index + 1;
    while (end < data.length && isPrintableAsciiByte(data[end]!)) end += 1;
    let start = index;
    while (start < limit && start < end && count < 3) {
      let dollar = start + minLength;
      while (dollar < end && data[dollar] !== 0x24) dollar += 1;
      if (dollar >= end) break;
      count += 1;
      start = dollar + 1;
    }
    index = end;
  }
  return count;
};

export const ghidraComRecognitionScore = (data: Uint8Array): number => {
  let score = 0;
  for (
    let index = 0;
    index < data.length - 2 && score < COM_SCORE_THRESHOLD;
    index++
  ) {
    if (data[index] !== 0xcd) continue;
    if (data[index + 1] === 0x21) {
      score += 2;
      if (index >= 2 && (data[index - 2] === 0xb4 || data[index - 2] === 0xb0))
        score += 3;
      if (index >= 3 && data[index - 3] === 0xb8) score += 2;
      if (score >= COM_SCORE_THRESHOLD) return score;
    } else if (data[index + 1] === 0x20) {
      score += 2;
      if (score >= COM_SCORE_THRESHOLD) return score;
    }
    if (index > 1 && (data[index - 2] === 0xb4 || data[index - 2] === 0xb0))
      score += 2;
    if (index > 2 && data[index - 3] === 0xb8) score += 2;
    if (score >= COM_SCORE_THRESHOLD) return score;
  }
  const dollarStrings = countDollarStrings(data);
  if (dollarStrings > 0) score += 3;
  if (dollarStrings > 2) score += 2;
  return score;
};

export const selectGhidraComImport = (
  filename: string,
  bytes: Uint8Array,
): GhidraComImportSelection => {
  if (!filename.toLowerCase().endsWith(".com"))
    return binaryFallback("filename_extension");
  if (hasDosMzMagic(bytes)) return binaryFallback("mz_signature");
  if (ghidraComRecognitionScore(bytes) < COM_SCORE_THRESHOLD)
    return binaryFallback("recognition_score");
  return comLoaderSelection();
};

export const resolveGhidraComImport = async (
  target: { readonly path: string; readonly sha256: string },
  resources: ArtifactResourceScope,
  signal?: AbortSignal,
): Promise<Result<GhidraComImportSelection, AnalysisError>> => {
  let bytes: Buffer;
  try {
    bytes = await readGhidraProfileArtifact(
      target.path,
      0xff00,
      resources,
      signal,
      (value) => value,
    );
  } catch (cause: unknown) {
    return err(
      classifyProviderFailure(
        cause,
        ghidraFileDialect("resolve_analysis_profile", { path: target.path }),
      ),
    );
  }
  if (sha256Hex(bytes) !== target.sha256)
    return err(
      new AnalysisArtifactChangedError(
        "resolve_analysis_profile",
        target.path,
        "DOS COM bytes changed before import selection",
      ),
    );
  return ok(
    selectGhidraComImport(
      ghidraSnapshotFileName(target.path, target.sha256),
      bytes,
    ),
  );
};

export const ghidraProfileComImport = (
  parameters: Readonly<Record<string, unknown>>,
): Result<GhidraComImportSelection, string> => {
  const loader = parameters.loader;
  if (loader === GHIDRA_COM_LOADER && parameters.loader_fallback === undefined)
    return ok(comLoaderSelection());
  if (loader === GHIDRA_COM_BINARY_LOADER) {
    const fallback = parameters.loader_fallback;
    if (
      typeof fallback === "object" &&
      fallback !== null &&
      "loader" in fallback &&
      fallback.loader === GHIDRA_COM_LOADER &&
      "reason" in fallback
    ) {
      const reason = GHIDRA_COM_LOADER_REJECTIONS.find(
        (candidate) => candidate === fallback.reason,
      );
      if (reason !== undefined) return ok(binaryFallback(reason));
    }
  }
  return err("The DOS COM analysis profile has no valid loader selection.");
};
