import type { ApkSignatureResult } from "./apkSignatureReport.js";
import { ML_DSA_SIGNATURE_ALGORITHM_ID } from "./apkSignatureSchemes.js";

type Schemes = ApkSignatureResult["schemes"];
type HybridScheme = NonNullable<Schemes["v3.2"]>;

export interface ApkHybridSigning {
  readonly requirementMet: boolean | null;
  readonly notes: readonly string[];
}

const sdkRange = (min: number | null, max: number | null): string =>
  [
    ...(min === null ? [] : [`from SDK ${String(min)}`]),
    ...(max === null ? [] : [`up to SDK ${String(max)}`]),
  ].join(" ");

const layoutNotes = ({ present, signers }: HybridScheme): string[] => {
  if (!present) return [];
  const [first, second] = signers;
  if (first === undefined || second === undefined || signers.length !== 2)
    return [
      `The v3.2 block declares ${String(signers.length)} signers; Android requires exactly two, one classical and one ML-DSA.`,
    ];
  const notes: string[] = [];
  if (first.min_sdk !== second.min_sdk || first.max_sdk !== second.max_sdk)
    notes.push(
      "The two v3.2 signers declare different SDK ranges; Android requires the same range for both.",
    );
  const postQuantum = signers.filter(({ signatures }) =>
    signatures.some(
      ({ signature_algorithm_id: id }) => id === ML_DSA_SIGNATURE_ALGORITHM_ID,
    ),
  ).length;
  if (postQuantum !== 1)
    notes.push(
      `${String(postQuantum)} of the two v3.2 signers declare an ML-DSA signature; Android requires one classical signer and one ML-DSA signer.`,
    );
  for (const [index, { signatures }] of signers.entries())
    if (signatures.every(({ algorithm }) => algorithm === "unknown"))
      notes.push(
        `v3.2 signer ${String(index)} declares no signature with a known algorithm, so it cannot be identified as the classical or the ML-DSA signer.`,
      );
  return notes;
};

export const deriveApkHybridSigning = (
  v3Schemes: Pick<Schemes, "v3" | "v3.1">,
  hybrid: HybridScheme,
): ApkHybridSigning => {
  const notes = layoutNotes(hybrid);
  const outcomes: (boolean | null)[] = [];
  for (const scheme of ["v3", "v3.1"] as const)
    for (const [index, signer] of v3Schemes[scheme].signers.entries()) {
      const requirement = signer.hybrid_requirement;
      if (requirement === null || requirement === undefined) continue;
      const source = `${scheme} signer ${String(index)}`;
      const { min_sdk: min, max_sdk: max, decode_error: error } = requirement;
      if (!hybrid.present) {
        outcomes.push(false);
        const range = sdkRange(min, max);
        notes.push(
          `${source} declares that a v3.2 hybrid block must be present${range === "" ? "" : ` ${range}`}, but the APK has none. The block may have been removed after signing; Android versions that support v3.2 refuse to install this APK within that SDK range.`,
        );
        continue;
      }
      const matches =
        hybrid.signers.length > 0 &&
        hybrid.signers.every(
          (candidate) =>
            (min === null || candidate.min_sdk === min) &&
            (max === null || candidate.max_sdk === max),
        );
      if (!matches) {
        outcomes.push(false);
        notes.push(
          `${source} declares a v3.2 hybrid block ${sdkRange(min, max)}, but the v3.2 signers do not declare that SDK range.`,
        );
      } else if (error !== null) {
        outcomes.push(null);
        notes.push(
          `hybrid_requirement_met is unknown for ${source}: ${error}.`,
        );
      } else outcomes.push(true);
    }
  return {
    requirementMet: outcomes.includes(false)
      ? false
      : outcomes.length === 0 || outcomes.includes(null)
        ? null
        : true,
    notes,
  };
};
