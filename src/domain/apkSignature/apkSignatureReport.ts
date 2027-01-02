import { z } from "zod";

import type { EvidenceSubjectTarget } from "../evidence.js";
import { digestSchema as digest } from "../digests.js";
import { x509CertificateFactsSchema } from "../x509Certificate.js";

const certificate = x509CertificateFactsSchema.nullable();

const digestEntry = z.strictObject({
  uninterpreted_bytes: z.int().nonnegative(),
  signature_algorithm_id: z.int().min(0).max(0xffffffff),
  algorithm: z.enum(["sha256", "sha512", "verity-sha256", "unknown"]),
  declared_digest_hex: z.string().regex(/^(?:[a-f0-9]{2})*$/),
  matches_apk: z.boolean().nullable(),
});

export const apkSignerSchema = z.strictObject({
  uninterpreted_signed_data_bytes: z.int().nonnegative(),
  uninterpreted_signer_bytes: z.int().nonnegative(),
  certificate,
  digests: z.array(digestEntry),
  signatures: z.array(
    z.strictObject({
      signature_algorithm_id: z.int().min(0).max(0xffffffff),
      algorithm: digestEntry.shape.algorithm,
      signature_bytes: z.int().nonnegative(),
      uninterpreted_bytes: z.int().nonnegative(),
    }),
  ),
  public_key_bytes: z.int().nonnegative(),
  min_sdk: z.number().int().nullable(),
  max_sdk: z.number().int().nullable(),
});

const lineageNode = z.strictObject({
  certificate,
  flags: z.number().int().nonnegative(),
  capabilities: z.strictObject({
    installed_data: z.boolean(),
    shared_uid: z.boolean(),
    permission: z.boolean(),
    rollback: z.boolean(),
    auth: z.boolean(),
  }),
});

export const apkSignerV32Schema = apkSignerSchema.extend({
  rotation: z.strictObject({
    present: z.boolean(),
    lineage: z.array(lineageNode),
    decode_error: z.string().nullable(),
  }),
});

export const apkSignerV3Schema = apkSignerV32Schema.extend({
  hybrid_requirement: z
    .strictObject({
      min_sdk: z.int().nonnegative().nullable(),
      max_sdk: z.int().nonnegative().nullable(),
      decode_error: z.string().nullable(),
    })
    .nullable()
    .exactOptional(),
});

const v1Signer = z.strictObject({
  signature_file: z.string(),
  block_file: z.string(),
  certificate,
  certificates: z.array(
    z.strictObject({
      sha256_fingerprint: digest,
      subject: z.string().nullable(),
    }),
  ),
  signer_infos: z.array(
    z.strictObject({
      identified_by: z.enum(["issuer-and-serial", "subject-key-identifier"]),
      certificate_sha256: digest.nullable(),
      digest_algorithm_oid: z.string(),
      signature_algorithm_oid: z.string(),
    }),
  ),
  decode_error: z.string().nullable(),
});

const signingBlockScheme = <Signer extends z.ZodType>(signer: Signer) =>
  z.strictObject({
    present: z.boolean(),
    signers: z.array(signer),
    uninterpreted_bytes: z.int().nonnegative(),
  });

const SCHEME = z.enum(["none", "v1", "v2", "v3", "v3.1", "v3.2"]);

export const apkSignatureResultSchema = z.strictObject({
  artifact: z.strictObject({
    path: z.string().min(1),
    sha256: digest,
    bytes: z.number().int().nonnegative(),
  }),
  schemes: z.strictObject({
    v1: z.strictObject({
      present: z.boolean(),
      has_manifest: z.boolean(),
      signature_files: z.array(z.string()),
      block_files: z.array(z.string()),
      signers: z.array(v1Signer),
    }),
    v2: signingBlockScheme(apkSignerSchema),
    v3: signingBlockScheme(apkSignerV3Schema),
    "v3.1": signingBlockScheme(apkSignerV3Schema),
    "v3.2": signingBlockScheme(apkSignerV32Schema).exactOptional(),
  }),
  source_stamp: z.strictObject({
    present: z.boolean(),
    certificate,
    decode_error: z.string().nullable(),
  }),
  posture: z.strictObject({
    v1_only: z.boolean(),
    schemes_agree_on_signer: z.boolean().nullable(),
    signer_change_declared_by_rotation: z.boolean().nullable(),
    v1_signers_match_block_signers: z.boolean().nullable(),
    rotation_present: z.boolean(),
    source_stamp_present: z.boolean(),
    strongest_scheme: SCHEME,
    hybrid_requirement_met: z.boolean().nullable().exactOptional(),
    self_consistent: z.boolean().nullable(),
  }),
  runtime_execution: z.literal("not-performed"),
});
export type ApkSignatureResult = z.infer<typeof apkSignatureResultSchema>;

export const apkSignatureUninterpretedBytes = (
  report: ApkSignatureResult,
): number => {
  let total = 0;
  for (const scheme of [
    report.schemes.v2,
    report.schemes.v3,
    report.schemes["v3.1"],
    report.schemes["v3.2"],
  ]) {
    if (scheme === undefined) continue;
    total += scheme.uninterpreted_bytes;
    for (const signer of scheme.signers)
      total +=
        signer.uninterpreted_signed_data_bytes +
        signer.uninterpreted_signer_bytes +
        signer.digests.reduce(
          (n, record) => n + record.uninterpreted_bytes,
          0,
        ) +
        signer.signatures.reduce(
          (n, record) => n + record.uninterpreted_bytes,
          0,
        );
  }
  return total;
};

export const APK_SIGNATURE_LIMITATIONS: readonly string[] = [
  "Static structural inspection only. No Android code executes, no device or adb is involved, and odex/vdex/oat/cdex are not read.",
  "No signature is verified: signer, rotation-lineage and source-stamp signatures are NOT cryptographically checked, and certificate chains, revocation and authenticity are NOT evaluated. Certificates and lineages are what the APK declares.",
  "matches_apk and self_consistent only show that the declared content digest equals the digest of the current bytes. This is not a signature verification: anyone who changes the bytes can recompute the digest and write it into the signed data. SHA-256 identifies the exact bytes, not the producer.",
  "v1 signers are what each signature block's outer PKCS#7 SignedData declares. Signer unsigned attributes, including nested signatures and timestamps, are not decoded; signatures, the .SF and MANIFEST.MF digests and entry coverage are NOT verified.",
  "Not read: v4 .apk.idsig, verity digests (matches_apk null), and the v1 X-Android-APK-Signed marker, so v1_only cannot distinguish a v1-only APK from one whose v2/v3 block was removed.",
];

export type ApkPostureLineage =
  | { readonly kind: "absent" }
  | {
      readonly kind: "decoded";
      readonly fingerprints: readonly (string | null)[];
    }
  | { readonly kind: "undecoded" };

export interface ApkPostureSigner {
  readonly fingerprint: string | null;
  readonly lineage: ApkPostureLineage;
}

export type ApkBlockScheme = "v2" | "v3" | "v3.1" | "v3.2";

export interface ApkPostureInput {
  readonly v1Present: boolean;
  readonly v2Present: boolean;
  readonly v3Present: boolean;
  readonly v31Present: boolean;
  readonly v32Present: boolean;
  readonly sourceStampPresent: boolean;
  readonly blockSchemes: readonly {
    readonly scheme: ApkBlockScheme;
    readonly signers: readonly ApkPostureSigner[];
  }[];
  readonly v1SignerFingerprints: readonly (string | null)[];
  readonly selfConsistent: boolean | null;
  readonly hybridRequirementMet: boolean | null;
}

export interface ApkPostureDerivation {
  readonly posture: ApkSignatureResult["posture"];
  readonly notes: readonly string[];
}

const setKey = (fingerprints: readonly string[]): string =>
  [...new Set(fingerprints)].sort().join(",");

const signerChangeDeclared = (
  signerSetsDiffer: boolean | null,
  signers: ReadonlySet<string>,
  lineage: ReadonlySet<string>,
  lineageUnknown: boolean,
): boolean | null => {
  if (signerSetsDiffer === null) return null;
  if (!signerSetsDiffer || signers.size <= 1) return false;
  if ([...signers].every((fp) => lineage.has(fp))) return true;
  return lineageUnknown ? null : false;
};

type Expected =
  | { readonly ok: true; readonly fingerprint: string | null }
  | { readonly ok: false; readonly reason: string };

const expectedV1Certificate = (
  scheme: ApkBlockScheme,
  signer: ApkPostureSigner,
): Expected => {
  if (
    signer.fingerprint === null ||
    scheme === "v2" ||
    signer.lineage.kind === "absent"
  )
    return { ok: true, fingerprint: signer.fingerprint };
  if (signer.lineage.kind === "undecoded")
    return {
      ok: false,
      reason: `the ${scheme} signer's declared rotation lineage could not be decoded`,
    };
  const origin = signer.lineage.fingerprints[0];
  return origin === undefined || origin === null
    ? {
        ok: false,
        reason: `the ${scheme} signer's declared rotation lineage names no readable original certificate`,
      }
    : { ok: true, fingerprint: origin };
};

const v1MatchesBlockSigners = (
  v1: readonly (string | null)[],
  lowest: ApkPostureInput["blockSchemes"][number] | undefined,
): { readonly match: boolean | null; readonly notes: readonly string[] } => {
  if (v1.length === 0 || lowest === undefined || lowest.signers.length === 0)
    return { match: null, notes: [] };
  const notes = new Set<string>();
  if (v1.includes(null))
    notes.add(
      "v1_signers_match_block_signers is null: one or more v1 signer identities are unknown; inspect the v1 signer records for details.",
    );
  const expected: (string | null)[] = [];
  for (const signer of lowest.signers) {
    const one = expectedV1Certificate(lowest.scheme, signer);
    if (!one.ok) {
      notes.add(
        `v1_signers_match_block_signers is null: ${one.reason}, so the original certificate v1 is expected to carry is unknown.`,
      );
      continue;
    }
    if (one.fingerprint === null)
      notes.add(
        `v1_signers_match_block_signers is null: one or more ${lowest.scheme} signer identities are unknown; inspect the block signer records for details.`,
      );
    expected.push(one.fingerprint);
  }
  if (notes.size > 0) return { match: null, notes: [...notes] };
  return {
    match:
      setKey(v1 as readonly string[]) === setKey(expected as readonly string[]),
    notes: [],
  };
};

export const deriveApkPosture = (
  input: ApkPostureInput,
): ApkPostureDerivation => {
  const blockPresence: Readonly<Record<ApkBlockScheme, boolean>> = {
    v2: input.v2Present,
    v3: input.v3Present,
    "v3.1": input.v31Present,
    "v3.2": input.v32Present,
  };
  const strongestBlock = (["v3.2", "v3.1", "v3", "v2"] as const).find(
    (scheme) => blockPresence[scheme],
  );
  const present = input.blockSchemes.filter(
    ({ scheme }) => blockPresence[scheme],
  );
  const sets = present.map(({ signers }) =>
    signers.map(({ fingerprint }) => fingerprint),
  );
  const identityUnknown = sets.some((fps) => fps.includes(null));
  const known = sets.map((fps) =>
    fps.filter((fp): fp is string => fp !== null),
  );
  const union = new Set(known.flat());
  const signerSetsDiffer = identityUnknown
    ? null
    : new Set(known.map(setKey)).size > 1;
  const lineages = present.flatMap(({ signers }) =>
    signers.map(({ lineage }) => lineage),
  );
  const lineage = new Set(
    lineages.flatMap((l) =>
      l.kind === "decoded"
        ? l.fingerprints.filter((fp): fp is string => fp !== null)
        : [],
    ),
  );
  const v1Match = input.v1Present
    ? v1MatchesBlockSigners(
        input.v1SignerFingerprints,
        present.find(({ signers }) => signers.length > 0),
      )
    : { match: null, notes: [] };
  return {
    posture: {
      v1_only: input.v1Present && strongestBlock === undefined,
      schemes_agree_on_signer:
        union.size === 0 || signerSetsDiffer === null
          ? null
          : !signerSetsDiffer,
      signer_change_declared_by_rotation: signerChangeDeclared(
        signerSetsDiffer,
        union,
        lineage,
        lineages.some((l) => l.kind === "undecoded"),
      ),
      v1_signers_match_block_signers: v1Match.match,
      rotation_present: lineages.some((l) => l.kind !== "absent"),
      source_stamp_present: input.sourceStampPresent,
      strongest_scheme: strongestBlock ?? (input.v1Present ? "v1" : "none"),
      hybrid_requirement_met: input.hybridRequirementMet,
      self_consistent: input.selfConsistent,
    },
    notes: v1Match.notes,
  };
};

export const apkSignatureMatchesSubject = (
  artifact: ApkSignatureResult["artifact"],
  subject: Pick<EvidenceSubjectTarget, "sha256" | "format">,
): boolean =>
  artifact.sha256 === subject.sha256 &&
  (subject.format === "file" ||
    subject.format === "apk" ||
    subject.format === "zip");
