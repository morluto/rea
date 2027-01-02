import { nodeSha2Hash } from "../kernel/nodeSha2Hash.js";
import { apkSignatureAdmission } from "./ApkSignatureAdmission.js";

import { createAnalysisExecution } from "../ports/AnalysisProvider.js";
import type { ExecutionOptions } from "../ports/AnalysisProvider.js";
import type {
  ApkSignatureExecution,
  ApkSignatureInspectInput,
  ApkSignaturePort,
} from "../ports/apkSignature/ApkSignaturePort.js";
import {
  resolveApkSignatureBudgets,
  type ApkSignatureBudgetValues,
} from "../domain/apkSignature/apkSignatureQuery.js";
import {
  closeArtifactScope,
  withStableArtifactHandle,
  assertArtifactReadActive,
  ArtifactResourceScope,
  type StableArtifactHandle,
} from "../resources/index.js";
import type { AnalysisError } from "../domain/analysisErrorBase.js";
import {
  APK_BLOCK_ID,
  locateApkSigningBlockFromReader,
  parseZipTailFromReader,
  type ApkSigningBlock,
  type ZipTail,
} from "../domain/apkSignature/apkSigningBlock.js";
import {
  contentDigestAlgorithm,
  decodeRotationLineage,
  decodeSigners,
  decodeSourceStampCertificate,
  declaredV32Requirement,
  PROOF_OF_ROTATION_ATTR_ID,
  type ApkLineageNode,
  type ApkSchemeError,
  type ApkSchemeVersion,
  type ApkSigner,
  type ApkV32Requirement,
} from "../domain/apkSignature/apkSignatureSchemes.js";
import {
  APK_SIGNATURE_LIMITATIONS,
  deriveApkPosture,
  apkSignatureUninterpretedBytes,
  type ApkPostureSigner,
  type ApkSignatureResult,
} from "../domain/apkSignature/apkSignatureReport.js";
import {
  computeApkContentDigestStreaming,
  type ContentDigestAlgorithm,
} from "../domain/apkSignature/apkContentDigest.js";
import {
  centralDirectoryV1SignatureEntries,
  detectV1Signature,
  type ApkDuplicateName,
  type ApkDuplicateNameSample,
  type ApkDuplicateNames,
  type ApkV1Signature,
} from "../domain/apkSignature/apkV1Signature.js";
import { err, ok, type Result } from "../domain/result.js";
import { zipPackageFormatForPath } from "../domain/zipPackageFormat.js";
import {
  apkOutputBudgetError,
  apkSignatureFailure,
  mapApkBlockError,
  mapApkSchemeError,
  mapCentralDirectoryError,
  v1SignerCapacityError,
} from "./apkSignatureFailures.js";
import { APK_SIGNATURE_PROVIDER_IDENTITY } from "./ApkSignatureRelease.js";
import { certificateFacts } from "../domain/x509Certificate.js";
import { certificateBytes, jsonStringBytes } from "./apkCertificateFacts.js";
import {
  decodeV1SignerFromReader,
  projectedV1SignerBytes,
  v1PostureFingerprint,
  v1SignerFacts,
  v1SignerNotes,
  type DecodedV1Signer,
} from "./apkV1Signers.js";

const OPERATION = "inspect_apk_signature";

type Signer = ApkSignatureResult["schemes"]["v2"]["signers"][number];
type SignerV3 = ApkSignatureResult["schemes"]["v3"]["signers"][number];

interface DigestMatcher {
  readonly match: (algorithmId: number, signed: Uint8Array) => boolean | null;
  readonly layoutPreventedRecompute: () => boolean;
}

const buildDigestMatcher = async (
  handle: StableArtifactHandle,
  tail: ZipTail,
  blockStart: number | null,
  centralDirectory: Uint8Array,
  eocdBytes: Uint8Array,
  schemes: readonly DecodedScheme[],
): Promise<DigestMatcher> => {
  const cache = new Map<ContentDigestAlgorithm, Uint8Array | null>();
  if (blockStart !== null) {
    const needed = new Set<ContentDigestAlgorithm>();
    for (const scheme of schemes)
      for (const { signer } of scheme.signers)
        for (const digest of signer.digests) {
          const algorithm = contentDigestAlgorithm(digest.algorithmId);
          if (algorithm === "sha256" || algorithm === "sha512")
            needed.add(algorithm);
        }
    for (const algorithm of needed)
      cache.set(
        algorithm,
        await computeApkContentDigestStreaming(
          {
            size: handle.size,
            readRange: handle.readRange,
            centralDirectory,
            eocd: eocdBytes,
          },
          { tail, blockStart, algorithm },
          nodeSha2Hash,
        ),
      );
  }
  return {
    match: (algorithmId, signed) => {
      const algorithm = contentDigestAlgorithm(algorithmId);
      if (
        blockStart === null ||
        (algorithm !== "sha256" && algorithm !== "sha512")
      )
        return null;
      const computed = cache.get(algorithm) ?? null;
      return computed === null ? null : Buffer.from(computed).equals(signed);
    },
    layoutPreventedRecompute: () =>
      [...cache.values()].some((value) => value === null),
  };
};

const capabilities = (
  flags: number,
): SignerV3["rotation"]["lineage"][number]["capabilities"] => ({
  installed_data: (flags & 0x1) !== 0,
  shared_uid: (flags & 0x2) !== 0,
  permission: (flags & 0x4) !== 0,
  rollback: (flags & 0x8) !== 0,
  auth: (flags & 0x10) !== 0,
});

interface DecodedSigner {
  readonly signer: ApkSigner;
  readonly v32Requirement?: ApkV32Requirement | null;
  readonly rotation:
    | { readonly present: false }
    | { readonly present: true; readonly nodes: readonly ApkLineageNode[] }
    | { readonly present: true; readonly decodeError: string };
}

interface DecodedScheme {
  readonly uninterpretedBytes: number;
  readonly present: boolean;
  readonly signers: readonly DecodedSigner[];
}

const lineageOf = (
  signer: ApkSigner,
  version: Exclude<ApkSchemeVersion, "v2">,
  maxLineageNodes: number,
): Result<DecodedSigner["rotation"], ApkSchemeError> => {
  const attribute = signer.attributes.find(
    (a) => a.id === PROOF_OF_ROTATION_ATTR_ID,
  );
  if (attribute === undefined) return ok({ present: false });
  const nodes = decodeRotationLineage(
    attribute.value,
    version,
    maxLineageNodes,
  );
  if (nodes.ok) return ok({ present: true, nodes: nodes.value });
  return nodes.error.kind === "malformed-signer"
    ? ok({ present: true, decodeError: nodes.error.detail })
    : nodes;
};

const projectedOutputBytes = (
  schemes: readonly DecodedScheme[],
  v1: ApkV1Signature,
  v1Decoded: readonly DecodedV1Signer[],
  stamp: Uint8Array | undefined,
): number => {
  let total = 4096 + certificateBytes(stamp);
  for (const name of [...v1.signatureFiles, ...v1.blockFiles])
    total += 1 + jsonStringBytes(name);
  for (const signer of v1Decoded) total += projectedV1SignerBytes(signer);
  for (const scheme of schemes)
    for (const { signer, rotation } of scheme.signers) {
      total += 512 + certificateBytes(signer.certificates[0]);
      for (const digest of signer.digests)
        total += 160 + 2 * digest.digest.length;
      total += 160 * signer.signatures.length;
      if (rotation.present && "nodes" in rotation)
        for (const node of rotation.nodes)
          total += 192 + certificateBytes(node.certificate);
    }
  return total;
};

const digestsOf = (
  signer: ApkSigner,
  matcher: DigestMatcher,
): Signer["digests"] =>
  signer.digests.map((d) => ({
    signature_algorithm_id: d.algorithmId,
    uninterpreted_bytes: d.uninterpretedBytes,
    algorithm: contentDigestAlgorithm(d.algorithmId) ?? "unknown",
    declared_digest_hex: Buffer.from(
      d.digest.buffer,
      d.digest.byteOffset,
      d.digest.byteLength,
    ).toString("hex"),
    matches_apk: matcher.match(d.algorithmId, d.digest),
  }));

const baseSigner = (signer: ApkSigner, matcher: DigestMatcher): Signer => ({
  certificate: signer.certificates[0]
    ? certificateFacts(signer.certificates[0])
    : null,
  digests: digestsOf(signer, matcher),
  uninterpreted_signed_data_bytes: signer.uninterpretedSignedDataBytes,
  uninterpreted_signer_bytes: signer.uninterpretedSignerBytes,
  signatures: signer.signatures.map(
    ({ algorithmId, signature, uninterpretedBytes }) => ({
      signature_algorithm_id: algorithmId,
      algorithm: contentDigestAlgorithm(algorithmId) ?? "unknown",
      signature_bytes: signature.length,
      uninterpreted_bytes: uninterpretedBytes,
    }),
  ),
  public_key_bytes: signer.publicKey.length,
  min_sdk: signer.minSdk,
  max_sdk: signer.maxSdk,
});

const rotationFacts = (
  rotation: DecodedSigner["rotation"],
): SignerV3["rotation"] => {
  if (!rotation.present)
    return { present: false, lineage: [], decode_error: null };
  if ("decodeError" in rotation)
    return { present: true, lineage: [], decode_error: rotation.decodeError };
  return {
    present: true,
    lineage: rotation.nodes.map((node) => ({
      certificate: certificateFacts(node.certificate),
      flags: node.flags,
      capabilities: capabilities(node.flags),
    })),
    decode_error: null,
  };
};

const v3Signer = (
  decoded: DecodedSigner,
  matcher: DigestMatcher,
): SignerV3 => ({
  ...baseSigner(decoded.signer, matcher),
  rotation: rotationFacts(decoded.rotation),
  ...(decoded.v32Requirement === undefined
    ? {}
    : {
        v32_requirement:
          decoded.v32Requirement === null
            ? null
            : {
                min_sdk: decoded.v32Requirement.minSdk,
                max_sdk: decoded.v32Requirement.maxSdk,
              },
      }),
});

const selfConsistency = (
  signers: readonly { readonly digests: Signer["digests"] }[],
): boolean | null => {
  const results = signers
    .flatMap((s) => s.digests.map((d) => d.matches_apk))
    .filter((m): m is boolean => m !== null);
  if (results.length === 0) return null;
  return results.every(Boolean);
};

const postureSigner = (signer: Signer | SignerV3): ApkPostureSigner => {
  const fingerprint = signer.certificate?.sha256_fingerprint ?? null;
  if (!("rotation" in signer) || !signer.rotation.present)
    return { fingerprint, lineage: { kind: "absent" } };
  if (signer.rotation.decode_error !== null)
    return { fingerprint, lineage: { kind: "undecoded" } };
  return {
    fingerprint,
    lineage: {
      kind: "decoded",
      fingerprints: signer.rotation.lineage.map(
        (node) => node.certificate?.sha256_fingerprint ?? null,
      ),
    },
  };
};

const NAME_DISPLAY_BYTES = 256;

const displayName = ({ name, storedBytes }: ApkDuplicateName): string => {
  const encoded = Buffer.from(name, "utf8");
  if (encoded.length <= NAME_DISPLAY_BYTES) return JSON.stringify(name);
  let cut = NAME_DISPLAY_BYTES;
  while (cut > 0 && ((encoded[cut] ?? 0) & 0xc0) === 0x80) cut -= 1;
  const prefix = encoded.subarray(0, cut).toString("utf8");
  return `${JSON.stringify(prefix)}… (${String(storedBytes)}-byte name)`;
};

const listed = ({ count, sample }: ApkDuplicateNameSample): string => {
  const more = count - sample.length;
  return `${sample.map(displayName).join(", ")}${more > 0 ? ` and ${String(more)} more` : ""}`;
};

const plural = (count: number): string =>
  `${String(count)} ${count === 1 ? "name" : "names"}`;

const v1DirectoryLimitation = (
  duplicates: ApkDuplicateNames,
): string | null => {
  const { count, records, apksigRecords, unread } = duplicates;
  const partial = apksigRecords < records;
  if (!partial && count === 0 && unread.count === 0) return null;
  const scope = partial
    ? `apksig reads only the first ${String(apksigRecords)} of the ${String(records)} central-directory records (it takes the count from the classic end-of-central-directory record's 16-bit field and ignores the Zip64 count).`
    : "";
  const within =
    count > 0
      ? `${partial ? "Among those, the" : "The"} central directory holds ${plural(count)} more than once (${listed(duplicates)}); apksig rejects the v1 signature of an archive with any duplicate entry ("Duplicate entry"). A v1 signer whose signature block, .SF or META-INF/MANIFEST.MF name is duplicated carries decode_error; other v1 signers are reported as declared.`
      : "";
  const beyond =
    unread.count > 0
      ? `${plural(unread.count)} (${listed(unread)}) ${unread.count === 1 ? "is" : "are"} duplicated only by records past those, which apksig does not read.`
      : "";
  return [scope, within, beyond].filter(Boolean).join(" ");
};

const LAYOUT_LIMITATION =
  "The content digest was not recomputed because the central directory is not immediately followed by the end-of-central-directory record (declared size mismatch or an intervening Zip64 record); matches_apk is null for those digests.";

export class ApkSignatureProvider implements ApkSignaturePort {
  readonly #resources = new ArtifactResourceScope();

  close(): Promise<void> {
    return closeArtifactScope(
      this.#resources,
      APK_SIGNATURE_PROVIDER_IDENTITY,
      OPERATION,
    );
  }

  async inspect(
    input: ApkSignatureInspectInput,
    options?: ExecutionOptions,
  ): Promise<Result<ApkSignatureExecution, AnalysisError>> {
    const budgets = resolveApkSignatureBudgets(input);
    let identity:
      | { readonly sha256: string; readonly bytes: number }
      | undefined;
    try {
      return await this.#resources.run(async () => {
        const release = await apkSignatureAdmission.acquire(options?.signal);
        try {
          return await withStableArtifactHandle(
            input.path,
            budgets.max_file_bytes,
            {
              retainBytes: (size) => Math.min(size, 4),
              signal: options?.signal,
              resourceScope: this.#resources,
              onIdentity: (observed) => {
                identity = observed;
              },
            },
            async (handle) => {
              assertArtifactReadActive(options?.signal);
              const analyzed = await this.#analyze(
                handle,
                {
                  path: input.path,
                  sha256: handle.sha256,
                  bytes: handle.size,
                },
                budgets,
              );
              assertArtifactReadActive(options?.signal);
              return analyzed;
            },
          );
        } finally {
          release();
        }
      }, options?.signal);
    } catch (cause: unknown) {
      return err(
        apkSignatureFailure(
          cause,
          input.path,
          identity,
          budgets.max_file_bytes,
        ),
      );
    }
  }

  async #analyze(
    handle: StableArtifactHandle,
    artifact: { path: string; sha256: string; bytes: number },
    budgets: ApkSignatureBudgetValues,
  ): Promise<Result<ApkSignatureExecution, AnalysisError>> {
    const tailRead = await parseZipTailFromReader(handle);
    if (!tailRead.ok)
      return err(mapApkBlockError(tailRead.error, artifact.path));
    const { tail, eocdBytes } = tailRead.value;
    const block = await locateApkSigningBlockFromReader(
      handle,
      tail,
      budgets.max_signing_block_pairs,
    );
    if (!block.ok) return err(mapApkBlockError(block.error, artifact.path));

    const centralDirectory =
      tail.centralDirectorySize === 0
        ? new Uint8Array(0)
        : await handle.readRange(
            tail.centralDirectoryOffset,
            tail.centralDirectorySize,
          );
    const v1Read = await readV1(
      handle,
      centralDirectory,
      tail,
      block.value,
      artifact.path,
      budgets,
    );
    if (!v1Read.ok) return v1Read;
    const { v1, decoded: v1Decoded, duplicates } = v1Read.value;

    const v2 = decodeScheme(
      block.value,
      APK_BLOCK_ID.signatureV2,
      "v2",
      artifact.path,
      budgets,
    );
    if (!v2.ok) return v2;
    const v3 = decodeScheme(
      block.value,
      APK_BLOCK_ID.signatureV3,
      "v3",
      artifact.path,
      budgets,
    );
    if (!v3.ok) return v3;
    const v31 = decodeScheme(
      block.value,
      APK_BLOCK_ID.signatureV31,
      "v3.1",
      artifact.path,
      budgets,
    );
    if (!v31.ok) return v31;
    const v32 = decodeScheme(
      block.value,
      APK_BLOCK_ID.signatureV32,
      "v3.2",
      artifact.path,
      budgets,
    );
    if (!v32.ok) return v32;

    const projected = projectedOutputBytes(
      [v2.value, v3.value, v31.value, v32.value],
      v1,
      v1Decoded,
      sourceStampPair(block.value)?.value,
    );
    if (projected > budgets.max_output_bytes)
      return err(
        apkOutputBudgetError(projected, budgets.max_output_bytes, false),
      );

    const matcher = await buildDigestMatcher(
      handle,
      tail,
      block.value?.blockStart ?? null,
      centralDirectory,
      eocdBytes,
      [v2.value, v3.value, v31.value, v32.value],
    );
    const v1signers = v1Decoded.map(v1SignerFacts);
    const v2signers = v2.value.signers.map((s) =>
      baseSigner(s.signer, matcher),
    );
    const v3signers = v3.value.signers.map((s) => v3Signer(s, matcher));
    const v31signers = v31.value.signers.map((s) => v3Signer(s, matcher));
    const v32signers = v32.value.signers.map((s) => v3Signer(s, matcher));

    const sourceStamp = sourceStampFacts(block.value);
    const derived = deriveApkPosture({
      v1Present: v1.present,
      v2Present: v2.value.present,
      v3Present: v3.value.present,
      v31Present: v31.value.present,
      v32Present: v32.value.present,
      sourceStampPresent: sourceStamp.present,
      blockSchemes: [
        { scheme: "v2", signers: v2signers.map(postureSigner) },
        { scheme: "v3", signers: v3signers.map(postureSigner) },
        { scheme: "v3.1", signers: v31signers.map(postureSigner) },
        { scheme: "v3.2", signers: v32signers.map(postureSigner) },
      ],
      v1SignerFingerprints: v1signers.map(v1PostureFingerprint),
      selfConsistent: selfConsistency([
        ...v2signers,
        ...v3signers,
        ...v31signers,
        ...v32signers,
      ]),
    });

    const result: ApkSignatureResult = {
      artifact,
      schemes: {
        v1: {
          present: v1.present,
          has_manifest: v1.hasManifest,
          signature_files: [...v1.signatureFiles],
          block_files: [...v1.blockFiles],
          signers: v1signers,
        },
        v2: {
          present: v2.value.present,
          signers: v2signers,
          uninterpreted_bytes: v2.value.uninterpretedBytes,
        },
        v3: {
          present: v3.value.present,
          signers: v3signers,
          uninterpreted_bytes: v3.value.uninterpretedBytes,
        },
        "v3.1": {
          present: v31.value.present,
          signers: v31signers,
          uninterpreted_bytes: v31.value.uninterpretedBytes,
        },
        "v3.2": {
          present: v32.value.present,
          signers: v32signers,
          uninterpreted_bytes: v32.value.uninterpretedBytes,
        },
      },
      source_stamp: sourceStamp,
      posture: derived.posture,
      runtime_execution: "not-performed",
    };

    const uninterpreted = apkSignatureUninterpretedBytes(result);
    const limitations = [
      ...(uninterpreted === 0
        ? []
        : [
            `${String(uninterpreted)} bytes outside known signing fields were not interpreted; suffixes do not by themselves establish malformed signing.`,
          ]),
      ...APK_SIGNATURE_LIMITATIONS,
      ...(matcher.layoutPreventedRecompute() ? [LAYOUT_LIMITATION] : []),
      ...[v1DirectoryLimitation(duplicates)].filter(
        (note): note is string => note !== null,
      ),
      ...v1SignerNotes(v1Decoded),
      ...derived.notes,
      ...v32Notes(v32.value, [...v3signers, ...v31signers]),
    ];
    const serialized = Buffer.byteLength(
      JSON.stringify({ result, limitations }),
    );
    if (serialized > budgets.max_output_bytes)
      return err(
        apkOutputBudgetError(serialized, budgets.max_output_bytes, true),
      );

    const format =
      (zipPackageFormatForPath(artifact.path) ?? "zip") === "apk"
        ? "apk"
        : "zip";
    return ok(
      createAnalysisExecution(result, APK_SIGNATURE_PROVIDER_IDENTITY, {
        subject: { path: artifact.path, format, sha256: artifact.sha256 },
        locations: [{ kind: "artifact-path", path: artifact.path }],
        limitations,
      }) as ApkSignatureExecution,
    );
  }
}

const v32Notes = (
  v32: DecodedScheme,
  olderSigners: readonly SignerV3[],
): string[] => {
  if (v32.present)
    return v32.signers.length === 2
      ? []
      : [
          `The v3.2 block holds ${String(v32.signers.length)} signer(s); a hybrid signature has exactly two.`,
        ];
  return olderSigners.some((s) => s.v32_requirement)
    ? [
        "A v3/v3.1 signer declares that a v3.2 block is required, but the APK holds none.",
      ]
    : [];
};

const readV1 = async (
  handle: StableArtifactHandle,
  centralDirectory: Uint8Array,
  tail: ZipTail,
  block: ApkSigningBlock | null,
  path: string,
  budgets: ApkSignatureBudgetValues,
): Promise<
  Result<
    {
      readonly v1: ApkV1Signature;
      readonly decoded: DecodedV1Signer[];
      readonly duplicates: ApkDuplicateNames;
    },
    AnalysisError
  >
> => {
  const entries = centralDirectoryV1SignatureEntries(
    centralDirectory,
    0,
    tail.centralDirectorySize,
    tail.totalEntries,
    tail.classicEntryCount,
    tail.centralDirectoryOffset,
    budgets.max_v1_signature_entries,
  );
  if (!entries.ok) return err(mapCentralDirectoryError(entries.error, path));
  const v1 = detectV1Signature(entries.value.entries);
  if (v1.signers.length > budgets.max_v1_signers)
    return err(
      v1SignerCapacityError(budgets.max_v1_signers, v1.signers.length),
    );
  const entriesEnd = block?.blockStart ?? tail.centralDirectoryOffset;
  const decoded: DecodedV1Signer[] = [];
  for (const signer of v1.signers)
    decoded.push(await decodeV1SignerFromReader(handle, signer, entriesEnd));
  return ok({
    v1,
    duplicates: entries.value.duplicates,
    decoded,
  });
};

const sourceStampPair = (block: ApkSigningBlock | null) =>
  block?.pairs.find((p) => p.id === APK_BLOCK_ID.sourceStampV2) ??
  block?.pairs.find((p) => p.id === APK_BLOCK_ID.sourceStampV1);

const sourceStampFacts = (
  block: ApkSigningBlock | null,
): ApkSignatureResult["source_stamp"] => {
  const pair = sourceStampPair(block);
  if (pair === undefined)
    return { present: false, certificate: null, decode_error: null };
  const certificate = decodeSourceStampCertificate(pair.value);
  return certificate.ok
    ? {
        present: true,
        certificate: certificateFacts(certificate.value),
        decode_error: null,
      }
    : {
        present: true,
        certificate: null,
        decode_error: certificate.error.detail,
      };
};

const decodeScheme = (
  block: ApkSigningBlock | null,
  id: number,
  version: ApkSchemeVersion,
  path: string,
  budgets: ApkSignatureBudgetValues,
): Result<DecodedScheme, AnalysisError> => {
  const pair = block?.pairs.find((p) => p.id === id);
  if (pair === undefined)
    return ok({ present: false, signers: [], uninterpretedBytes: 0 });
  const signers = decodeSigners(pair.value, version, {
    maxSigners: budgets.max_signers,
    maxElements: budgets.max_scheme_elements,
  });
  if (!signers.ok) return err(mapApkSchemeError(signers.error, version, path));
  const decoded: DecodedSigner[] = [];
  for (const signer of signers.value.signers) {
    const rotation =
      version === "v2"
        ? ok({ present: false } as const)
        : lineageOf(signer, version, budgets.max_lineage_nodes);
    if (!rotation.ok)
      return err(mapApkSchemeError(rotation.error, version, path));
    if (version !== "v3" && version !== "v3.1") {
      decoded.push({ signer, rotation: rotation.value });
      continue;
    }
    const required = declaredV32Requirement(signer.attributes);
    if (!required.ok)
      return err(mapApkSchemeError(required.error, version, path));
    decoded.push({
      signer,
      rotation: rotation.value,
      v32Requirement: required.value,
    });
  }
  return ok({
    present: true,
    signers: decoded,
    uninterpretedBytes: signers.value.uninterpretedBytes,
  });
};
