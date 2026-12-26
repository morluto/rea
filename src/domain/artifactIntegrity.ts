import { z } from "zod";

const sha256 = z.string().regex(/^[a-f0-9]{64}$/u);
const md5 = z.string().regex(/^[a-f0-9]{32}$/u);
const sha1 = z.string().regex(/^[a-f0-9]{40}$/u);
const crc32 = z.string().regex(/^[a-f0-9]{8}$/u);

export const artifactIntegrityClaimSchema = z.discriminatedUnion("algorithm", [
  z.strictObject({ algorithm: z.literal("sha256"), digest: sha256 }),
  z.strictObject({ algorithm: z.literal("md5"), digest: md5 }),
  z.strictObject({ algorithm: z.literal("sha1"), digest: sha1 }),
]);
export type ArtifactIntegrityClaim = z.infer<
  typeof artifactIntegrityClaimSchema
>;

export const artifactSha256PairSchema = z.object({
  declared_sha256: sha256,
  observed_sha256: sha256,
});
export const artifactMd5PairSchema = z.object({
  algorithm: z.literal("md5"),
  declared_md5: md5,
  observed_md5: md5,
});
export const artifactSha1PairSchema = z.object({
  algorithm: z.literal("sha1"),
  declared_sha1: sha1,
  observed_sha1: sha1,
});
export const artifactDfuCrc32PairSchema = z.object({
  algorithm: z.literal("dfu-crc32"),
  declared_crc32: crc32,
  observed_crc32: crc32,
});
export const artifactCrc32PairSchema = z.object({
  algorithm: z.literal("crc32"),
  declared_crc32: crc32,
  observed_crc32: crc32,
});
export const NAMED_DIGEST_ALGORITHMS = [
  "sha-256",
  "sha-256-128",
  "sha-256-120",
  "sha-256-96",
  "sha-256-64",
  "sha-256-32",
  "sha-384",
  "sha-512",
  "sha3-224",
  "sha3-256",
  "sha3-384",
  "sha3-512",
] as const;
export type NamedDigestAlgorithm = (typeof NAMED_DIGEST_ALGORITHMS)[number];
const namedDigest = z.string().regex(/^(?:[a-f0-9]{2})+$/u);
export const artifactNamedDigestPairSchema = z.object({
  algorithm: z.enum(NAMED_DIGEST_ALGORITHMS),
  declared_digest: namedDigest,
  observed_digest: namedDigest,
});
export type ArtifactContainerIntegrityPair =
  | z.infer<typeof artifactDfuCrc32PairSchema>
  | z.infer<typeof artifactCrc32PairSchema>
  | z.infer<typeof artifactNamedDigestPairSchema>;

export const containerIntegrityMatches = (
  pair: ArtifactContainerIntegrityPair,
): boolean =>
  "declared_digest" in pair
    ? pair.declared_digest === pair.observed_digest
    : pair.declared_crc32 === pair.observed_crc32;
export type ArtifactIntegrityPair =
  | z.infer<typeof artifactSha256PairSchema>
  | z.infer<typeof artifactMd5PairSchema>
  | z.infer<typeof artifactSha1PairSchema>
  | ArtifactContainerIntegrityPair;

export const artifactIntegrityPair = (
  claim: ArtifactIntegrityClaim,
  observed: string,
): ArtifactIntegrityPair => {
  switch (claim.algorithm) {
    case "sha256":
      return { declared_sha256: claim.digest, observed_sha256: observed };
    case "md5":
      return {
        algorithm: "md5",
        declared_md5: claim.digest,
        observed_md5: observed,
      };
    case "sha1":
      return {
        algorithm: "sha1",
        declared_sha1: claim.digest,
        observed_sha1: observed,
      };
  }
};

export const artifactIntegrityPairOf = (
  pair: ArtifactIntegrityPair,
): ArtifactIntegrityPair => {
  if ("declared_sha256" in pair)
    return {
      declared_sha256: pair.declared_sha256,
      observed_sha256: pair.observed_sha256,
    };
  if (pair.algorithm === "sha1")
    return {
      algorithm: pair.algorithm,
      declared_sha1: pair.declared_sha1,
      observed_sha1: pair.observed_sha1,
    };
  if ("declared_digest" in pair)
    return {
      algorithm: pair.algorithm,
      declared_digest: pair.declared_digest,
      observed_digest: pair.observed_digest,
    };
  return pair.algorithm === "md5"
    ? {
        algorithm: pair.algorithm,
        declared_md5: pair.declared_md5,
        observed_md5: pair.observed_md5,
      }
    : {
        algorithm: pair.algorithm,
        declared_crc32: pair.declared_crc32,
        observed_crc32: pair.observed_crc32,
      };
};

export const signedAfterPackingExplanationSchema = z.strictObject({
  kind: z.literal("signed-after-packing"),
  platform: z.literal("pe-authenticode"),
  unsigned_sha256: sha256,
  certificate_table_bytes: z
    .number()
    .int()
    .nonnegative()
    .max(Number.MAX_SAFE_INTEGER),
  signer_subjects: z.array(z.string()),
  signer_subjects_complete: z.boolean(),
});
export type SignedAfterPackingExplanation = z.infer<
  typeof signedAfterPackingExplanationSchema
>;

export type ArtifactIntegrityDetails = {
  readonly logicalPath: string;
  readonly unpacked: boolean;
} & (
  | {
      readonly declaredSha256: string | null;
      readonly calculatedSha256: string | null;
      readonly signingExplanation?: SignedAfterPackingExplanation;
    }
  | {
      readonly algorithm: "md5";
      readonly declaredMd5: string;
      readonly calculatedMd5: string | null;
    }
  | {
      readonly algorithm: "sha1";
      readonly declaredSha1: string;
      readonly calculatedSha1: string | null;
    }
  | {
      readonly algorithm: "dfu-crc32" | "crc32";
      readonly declaredCrc32: string;
      readonly calculatedCrc32: string | null;
    }
  | {
      readonly algorithm: NamedDigestAlgorithm;
      readonly declaredDigest: string;
      readonly calculatedDigest: string | null;
    }
);

export const artifactIntegrityDetails = (
  logicalPath: string,
  claim: ArtifactIntegrityClaim | null,
  observed: string | null,
  unpacked: boolean,
  signingExplanation?: SignedAfterPackingExplanation,
): ArtifactIntegrityDetails => {
  const member = { logicalPath, unpacked };
  if (claim?.algorithm === "md5")
    return {
      ...member,
      algorithm: "md5",
      declaredMd5: claim.digest,
      calculatedMd5: observed,
    };
  if (claim?.algorithm === "sha1")
    return {
      ...member,
      algorithm: "sha1",
      declaredSha1: claim.digest,
      calculatedSha1: observed,
    };
  return {
    ...member,
    declaredSha256: claim?.digest ?? null,
    calculatedSha256: observed,
    ...(signingExplanation === undefined ? {} : { signingExplanation }),
  };
};

export const artifactContainerIntegrityDetails = (
  logicalPath: string,
  pair: ArtifactContainerIntegrityPair,
): ArtifactIntegrityDetails => ({
  logicalPath,
  unpacked: false,
  ...("declared_digest" in pair
    ? {
        algorithm: pair.algorithm,
        declaredDigest: pair.declared_digest,
        calculatedDigest: pair.observed_digest,
      }
    : {
        algorithm: pair.algorithm,
        declaredCrc32: pair.declared_crc32,
        calculatedCrc32: pair.observed_crc32,
      }),
});

const projectedDigests = (details: ArtifactIntegrityDetails) => {
  if ("declaredSha256" in details)
    return {
      declared_sha256: details.declaredSha256,
      calculated_sha256: details.calculatedSha256,
      ...(details.signingExplanation === undefined
        ? {}
        : { signing_explanation: details.signingExplanation }),
    };
  if (details.algorithm === "sha1")
    return {
      algorithm: details.algorithm,
      declared_sha1: details.declaredSha1,
      calculated_sha1: details.calculatedSha1,
    };
  if ("declaredDigest" in details)
    return {
      algorithm: details.algorithm,
      declared_digest: details.declaredDigest,
      calculated_digest: details.calculatedDigest,
    };
  return details.algorithm === "md5"
    ? {
        algorithm: details.algorithm,
        declared_md5: details.declaredMd5,
        calculated_md5: details.calculatedMd5,
      }
    : {
        algorithm: details.algorithm,
        declared_crc32: details.declaredCrc32,
        calculated_crc32: details.calculatedCrc32,
      };
};

export const projectArtifactIntegrityDetails = (
  details: ArtifactIntegrityDetails,
) => ({
  logical_path: details.logicalPath,
  ...projectedDigests(details),
  unpacked: details.unpacked,
});
