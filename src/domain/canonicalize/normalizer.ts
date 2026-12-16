import { sha256Hex } from "../../kernel/sha256Hex.js";

import type {
  CanonicalizeArtifact,
  CanonicalizeDetectedFormat,
  CanonicalizeRequestedFormat,
} from "./canonicalizeArtifact.js";

export type NormalizedArtifactFacts = Pick<
  CanonicalizeArtifact,
  | "detected_format"
  | "normalizer"
  | "core"
  | "collapsed"
  | "reductions"
  | "coverage"
  | "limitations"
>;

export interface NormalizerBudget {
  readonly maxFacts: number;
  readonly maxDepth: number;
  readonly sampleUnits: number;
}

export interface ArtifactNormalizer {
  readonly id: string;
  readonly format: Exclude<CanonicalizeDetectedFormat, "unknown">;
  recognizes(bytes: Buffer): boolean;
  canonicalize(
    bytes: Buffer,
    budget: NormalizerBudget,
  ): NormalizedArtifactFacts;
}

export interface CanonicalizeProfile {
  readonly normalizers: readonly ArtifactNormalizer[];
}

export const canonicalizeDigest = (bytes: Buffer): string => sha256Hex(bytes);

export const canonicalizeSample = (
  bytes: Buffer,
  sampleUnits: number,
): string => {
  const limit = Math.max(0, Math.min(sampleUnits, bytes.length));
  let out = "";
  for (let index = 0; index < limit; index += 1) {
    const byte = bytes[index]!;
    out += byte >= 0x20 && byte <= 0x7e ? String.fromCharCode(byte) : ".";
  }
  return out;
};

export const unrecognizedArtifactFacts = (): NormalizedArtifactFacts => ({
  detected_format: "unknown",
  normalizer: "none",
  core: [],
  collapsed: [],
  reductions: [],
  coverage: { status: "partial", examined: 0, total: null, truncated: false },
  limitations: [
    "No canonicalizer recognized this artifact; byte identity is retained and its structure is unverified.",
  ],
});

export const unrecognizedRequestedFacts = (
  requested: CanonicalizeRequestedFormat,
): NormalizedArtifactFacts => ({
  ...unrecognizedArtifactFacts(),
  limitations: [
    `The selected artifact was not recognized as ${requested}; byte identity is retained and its structure is unverified.`,
  ],
});
