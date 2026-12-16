import type { CanonicalizeRequestedFormat } from "./canonicalizeArtifact.js";
import {
  unrecognizedArtifactFacts,
  unrecognizedRequestedFacts,
  type CanonicalizeProfile,
  type NormalizedArtifactFacts,
  type NormalizerBudget,
} from "./normalizer.js";
import { jsonStructureNormalizer } from "./normalizers/jsonStructure.js";
import { wasmSectionNormalizer } from "./normalizers/wasmSections.js";

export const DEFAULT_CANONICALIZE_PROFILE: CanonicalizeProfile = {
  normalizers: [wasmSectionNormalizer, jsonStructureNormalizer],
};

export const canonicalizeArtifactFacts = (
  bytes: Buffer,
  requested: CanonicalizeRequestedFormat,
  budget: NormalizerBudget,
  profile: CanonicalizeProfile = DEFAULT_CANONICALIZE_PROFILE,
): NormalizedArtifactFacts => {
  if (requested === "auto") {
    const recognized = profile.normalizers.find((normalizer) =>
      normalizer.recognizes(bytes),
    );
    return recognized === undefined
      ? unrecognizedArtifactFacts()
      : recognized.canonicalize(bytes, budget);
  }
  const selected = profile.normalizers.find(
    (normalizer) => normalizer.format === requested,
  );
  return selected === undefined
    ? unrecognizedRequestedFacts(requested)
    : selected.canonicalize(bytes, budget);
};
