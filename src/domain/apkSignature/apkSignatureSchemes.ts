import { BinaryReader } from "../binaryContainer.js";
import { decodeLimit, type ParseFailureError } from "../parseFailure.js";
import { type Result, err, ok } from "../result.js";

export type ApkSchemeVersion = "v2" | "v3" | "v3.1" | "v3.2";

interface ApkMalformedSigner {
  readonly kind: "malformed-signer";
  readonly detail: string;
}

export type ApkSchemeError = ApkMalformedSigner | ParseFailureError<"limit">;

export interface ApkSignerDigest {
  readonly algorithmId: number;
  readonly digest: Uint8Array;
  readonly uninterpretedBytes: number;
}

export interface ApkSignerAttribute {
  readonly id: number;
  readonly value: Uint8Array;
}

export interface ApkSignerSignature {
  readonly algorithmId: number;
  readonly signature: Uint8Array;
  readonly uninterpretedBytes: number;
}

export interface ApkSigner {
  readonly certificates: readonly Uint8Array[];
  readonly digests: readonly ApkSignerDigest[];
  readonly signatures: readonly ApkSignerSignature[];
  readonly publicKey: Uint8Array;
  readonly uninterpretedSignedDataBytes: number;
  readonly uninterpretedSignerBytes: number;
  readonly minSdk: number | null;
  readonly maxSdk: number | null;
  readonly attributes: readonly ApkSignerAttribute[];
}

export const PROOF_OF_ROTATION_ATTR_ID = 0x3ba06f8c;
export const HYBRID_MIN_SDK_ATTR_ID = 0xbf940529;
export const HYBRID_MAX_SDK_ATTR_ID = 0x9f06b79c;
export const ML_DSA_SIGNATURE_ALGORITHM_ID = 0x0501;

export const APK_SCHEME_MAX_ELEMENTS = 4096;
export const APK_SCHEME_MAX_SIGNERS = 32;
export const APK_SCHEME_MAX_LINEAGE_NODES = 32;
const LINEAGE_VERSION = 1;

export interface ApkSchemeLimits {
  readonly maxElements?: number | undefined;
  readonly maxSigners?: number | undefined;
}

class LeReader {
  offset = 0;
  private readonly reader: BinaryReader;
  constructor(private readonly bytes: Uint8Array) {
    this.reader = BinaryReader.fromView(bytes, true, "apk");
  }
  get remaining(): number {
    return this.bytes.length - this.offset;
  }
  u32(): number | null {
    if (this.remaining < 4) return null;
    const v = this.reader.u32(this.offset);
    this.offset += 4;
    return v;
  }
  lenChunk(): Uint8Array | null {
    const length = this.u32();
    if (length === null || length > this.remaining) return null;
    const start = this.offset;
    this.offset += length;
    return this.bytes.subarray(start, start + length);
  }
}

const malformed = (detail: string): Result<never, ApkMalformedSigner> =>
  err({ kind: "malformed-signer", detail });

const schemeLimit = (
  version: ApkSchemeVersion,
  name: string,
  maximum: number,
): Result<never, ParseFailureError<"limit">> =>
  err(
    decodeLimit(
      "apk-signature-scheme",
      `APK Signature Scheme ${version} holds more ${name} than the ${String(maximum)} limit.`,
      { name, maximum },
    ),
  );

const elements = (
  seq: Uint8Array | null,
  what: string,
  version: ApkSchemeVersion,
  limit = APK_SCHEME_MAX_ELEMENTS,
): Result<Uint8Array[], ApkSchemeError> => {
  if (seq === null) return malformed(`${what} sequence missing or truncated`);
  const reader = new LeReader(seq);
  const out: Uint8Array[] = [];
  while (reader.remaining > 0) {
    const el = reader.lenChunk();
    if (el === null) return malformed(`${what} element truncated`);
    if (out.length >= limit) return schemeLimit(version, what, limit);
    out.push(el);
  }
  return ok(out);
};

const decodeAlgorithmRecords = <T>(
  seq: Uint8Array | null,
  what: string,
  version: ApkSchemeVersion,
  record: (
    algorithmId: number,
    bytes: Uint8Array,
    uninterpretedBytes: number,
  ) => T,
  maxElements = APK_SCHEME_MAX_ELEMENTS,
): Result<T[], ApkSchemeError> => {
  const items = elements(seq, what, version, maxElements);
  if (!items.ok) return items;
  const records: T[] = [];
  for (const item of items.value) {
    const reader = new LeReader(item);
    const algorithmId = reader.u32();
    const bytes = reader.lenChunk();
    if (algorithmId === null || bytes === null)
      return malformed(`${what} entry truncated`);
    records.push(record(algorithmId, bytes, reader.remaining));
  }
  return ok(records);
};

const decodeAttributes = (
  seq: Uint8Array | null,
  version: ApkSchemeVersion,
  maxElements = APK_SCHEME_MAX_ELEMENTS,
): Result<ApkSignerAttribute[], ApkSchemeError> => {
  const items = elements(seq, "attributes", version, maxElements);
  if (!items.ok) return items;
  const attributes: ApkSignerAttribute[] = [];
  for (const item of items.value) {
    const id = new LeReader(item).u32();
    if (id === null) return malformed("attribute id truncated");
    attributes.push({ id, value: item.subarray(4) });
  }
  return ok(attributes);
};

const decodeSignedData = (
  signedData: Uint8Array,
  version: ApkSchemeVersion,
  maxElements = APK_SCHEME_MAX_ELEMENTS,
): Result<
  Omit<ApkSigner, "signatures" | "publicKey" | "uninterpretedSignerBytes">,
  ApkSchemeError
> => {
  const reader = new LeReader(signedData);
  const digests = decodeAlgorithmRecords(
    reader.lenChunk(),
    "digests",
    version,
    (algorithmId, digest, uninterpretedBytes) => ({
      algorithmId,
      digest,
      uninterpretedBytes,
    }),
    maxElements,
  );
  if (!digests.ok) return digests;
  const certificates = elements(
    reader.lenChunk(),
    "certificates",
    version,
    maxElements,
  );
  if (!certificates.ok) return certificates;
  let minSdk: number | null = null;
  let maxSdk: number | null = null;
  if (version !== "v2") {
    minSdk = reader.u32();
    maxSdk = reader.u32();
    if (minSdk === null || maxSdk === null)
      return malformed("min/max SDK truncated");
    if (minSdk > maxSdk)
      return malformed(
        `SDK range starts at ${String(minSdk)}, above its maximum ${String(maxSdk)}`,
      );
  }
  const attributes = decodeAttributes(reader.lenChunk(), version, maxElements);
  if (!attributes.ok) return attributes;
  return ok({
    certificates: certificates.value,
    digests: digests.value,
    minSdk,
    maxSdk,
    attributes: attributes.value,
    uninterpretedSignedDataBytes: reader.remaining,
  });
};

const decodeSigner = (
  chunk: Uint8Array,
  version: ApkSchemeVersion,
  maxElements = APK_SCHEME_MAX_ELEMENTS,
): Result<ApkSigner, ApkSchemeError> => {
  const reader = new LeReader(chunk);
  const signedData = reader.lenChunk();
  if (signedData === null) return malformed("signed data missing or truncated");
  const decoded = decodeSignedData(signedData, version, maxElements);
  if (!decoded.ok) return decoded;
  if (version !== "v2") {
    const min = reader.u32(),
      max = reader.u32();
    if (min === null || max === null)
      return malformed("outer min/max SDK truncated");
    if (min !== decoded.value.minSdk || max !== decoded.value.maxSdk)
      return malformed("outer SDK range disagrees with the signed SDK range");
  }
  const signatures = decodeAlgorithmRecords(
    reader.lenChunk(),
    "signatures",
    version,
    (algorithmId, signature, uninterpretedBytes) => ({
      algorithmId,
      signature,
      uninterpretedBytes,
    }),
    maxElements,
  );
  if (!signatures.ok) return signatures;
  const publicKey = reader.lenChunk();
  if (publicKey === null) return malformed("public key truncated");
  return ok({
    ...decoded.value,
    signatures: signatures.value,
    publicKey,
    uninterpretedSignerBytes: reader.remaining,
  });
};

export interface ApkDecodedScheme {
  readonly signers: readonly ApkSigner[];
  readonly uninterpretedBytes: number;
}

export const decodeSigners = (
  value: Uint8Array,
  version: ApkSchemeVersion,
  limits?: ApkSchemeLimits,
): Result<ApkDecodedScheme, ApkSchemeError> => {
  const maxSigners = limits?.maxSigners ?? APK_SCHEME_MAX_SIGNERS;
  const maxElements = limits?.maxElements ?? APK_SCHEME_MAX_ELEMENTS;
  const reader = new LeReader(value);
  const chunks = elements(reader.lenChunk(), "signers", version, maxSigners);
  if (!chunks.ok) return chunks;
  const signers: ApkSigner[] = [];
  for (const [index, chunk] of chunks.value.entries()) {
    const signer = decodeSigner(chunk, version, maxElements);
    if (!signer.ok)
      return signer.error.kind === "malformed-signer"
        ? malformed(`signer ${String(index)}: ${signer.error.detail}`)
        : signer;
    signers.push(signer.value);
  }
  return ok({ signers, uninterpretedBytes: reader.remaining });
};

export interface ApkLineageNode {
  readonly certificate: Uint8Array;
  readonly flags: number;
}

export const decodeRotationLineage = (
  value: Uint8Array,
  version: Exclude<ApkSchemeVersion, "v2">,
  maxLineageNodes = APK_SCHEME_MAX_LINEAGE_NODES,
): Result<ApkLineageNode[], ApkSchemeError> => {
  const reader = new LeReader(value);
  const lineageVersion = reader.u32();
  if (lineageVersion === null) return malformed("lineage version missing");
  if (lineageVersion !== LINEAGE_VERSION)
    return malformed(`unsupported lineage version ${String(lineageVersion)}`);
  const nodes: ApkLineageNode[] = [];
  while (reader.remaining > 0) {
    const node = reader.lenChunk();
    if (node === null) return malformed("lineage node truncated");
    if (nodes.length >= maxLineageNodes)
      return schemeLimit(version, "lineage-nodes", maxLineageNodes);
    const nodeReader = new LeReader(node);
    const signedData = nodeReader.lenChunk();
    const flags = nodeReader.u32();
    if (signedData === null || flags === null)
      return malformed("lineage node malformed");
    const signedReader = new LeReader(signedData);
    const certificate = signedReader.lenChunk();
    if (certificate === null) return malformed("lineage certificate missing");
    if (signedReader.u32() === null)
      return malformed("lineage signed algorithm missing or truncated");
    if (nodeReader.u32() === null || nodeReader.lenChunk() === null)
      return malformed("lineage algorithm or signature missing or truncated");
    nodes.push({ certificate, flags });
  }
  return ok(nodes);
};

export interface ApkHybridRequirement {
  readonly minSdk: number | null;
  readonly maxSdk: number | null;
  readonly decodeError: string | null;
}

export const decodeHybridRequirement = (
  attributes: readonly ApkSignerAttribute[],
): ApkHybridRequirement | null => {
  const declared = (id: number): ApkSignerAttribute | undefined =>
    attributes.find((attribute) => attribute.id === id);
  const min = declared(HYBRID_MIN_SDK_ATTR_ID);
  const max = declared(HYBRID_MAX_SDK_ATTR_ID);
  if (min === undefined && max === undefined) return null;
  const sdk = (attribute: ApkSignerAttribute | undefined): number | null =>
    attribute === undefined ? null : new LeReader(attribute.value).u32();
  const minSdk = sdk(min);
  const maxSdk = sdk(max);
  const truncated = [
    ...(min !== undefined && minSdk === null ? ["minimum"] : []),
    ...(max !== undefined && maxSdk === null ? ["maximum"] : []),
  ];
  return {
    minSdk,
    maxSdk,
    decodeError:
      truncated.length === 0
        ? null
        : `hybrid ${truncated.join(" and ")} SDK attribute truncated`,
  };
};

export const decodeSourceStampCertificate = (
  value: Uint8Array,
): Result<Uint8Array, ApkMalformedSigner> => {
  const stampData = new LeReader(value).lenChunk();
  if (stampData === null) return malformed("source stamp data truncated");
  const certificate = new LeReader(stampData).lenChunk();
  if (certificate === null || certificate.length === 0)
    return malformed("source stamp certificate missing");
  return ok(certificate);
};

export const contentDigestAlgorithm = (
  algorithmId: number,
): "sha256" | "sha512" | "verity-sha256" | null => {
  switch (algorithmId) {
    case 0x0101:
    case 0x0103:
    case 0x0201: // ECDSA SHA2-256
    case 0x0301: // DSA SHA2-256
      return "sha256";
    case 0x0102:
    case 0x0104:
    case 0x0202: // ECDSA SHA2-512
    case ML_DSA_SIGNATURE_ALGORITHM_ID:
      return "sha512";
    case 0x0421:
    case 0x0423: // ECDSA SHA2-256 over the verity tree
    case 0x0425: // DSA SHA2-256 over the verity tree
      return "verity-sha256";
    default:
      return null;
  }
};
