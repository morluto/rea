import { evidenceFileTarget, type Evidence } from "../evidence.js";
import type { FunctionDossier } from "../native/functionDossier.js";
import { digestCanonicalValue } from "../canonicalDigest.js";
import { normalizeCfg } from "../functionComparisonNormalization.js";
import { hasStableNativeSymbol } from "./nativeSymbol.js";
import { assessFunctionCallCoverage } from "../functionCallCoverage.js";
import { compareUnicodeCodePoints } from "../unicodeCodePointOrder.js";

/** An observed structural signature proposes candidates; it never proves identity. */
export const functionStructuralCandidate = (
  evidence: Evidence,
  dossier: FunctionDossier,
): string | null => {
  const architecture = evidenceFileTarget(evidence)?.architecture;
  if (
    architecture == null ||
    dossier.scoped_coverage?.cfg !== undefined ||
    dossier.facet_availability?.cfg?.available !== true ||
    dossier.facet_availability?.callees?.available !== true ||
    dossier.facet_availability?.strings_names?.available !== true ||
    dossier.unresolved_calls === undefined ||
    assessFunctionCallCoverage(evidence.relationship_coverage, dossier).blockers
      .length > 0 ||
    (dossier.swift_string_literal_omissions?.length ?? 0) > 0 ||
    evidence.analysis_profile === null
  )
    return null;
  const cfg = normalizeCfg(dossier.basic_blocks, dossier.procedure.address);
  if (
    cfg === null ||
    dossier.callees.some(
      (callee) => !hasStableNativeSymbol(callee.name, callee.symbol),
    )
  )
    return null;
  const calls = dossier.callees
    .map((callee) => callee.name)
    .sort(compareUnicodeCodePoints);
  const strings = [
    ...dossier.referenced_strings.map((value) => value.value),
    ...(dossier.swift_string_literals ?? []).map((value) => value.value),
  ].sort(compareUnicodeCodePoints);
  // Empty leaf functions otherwise produce huge uninformative CFG-only buckets.
  if (calls.length === 0 && strings.length === 0) return null;
  return digestCanonicalValue({
    algorithm: "observed-cfg-calls-strings-v2",
    profile: evidence.analysis_profile.digest,
    architecture,
    cfg,
    calls,
    strings,
  });
};
