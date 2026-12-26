import { type Result, err, ok } from "./result.js";
import { keyedBy, uniqueKeyed } from "./keyedCollection.js";
import { bufferView } from "./binaryContainer.js";
import { decodeAsn1Oid } from "./asn1Oid.js";
import { Asn1BerFailure, Asn1BerReader, type Asn1BerNode } from "./asn1Ber.js";

export type CmsSignedDataError =
  | { readonly kind: "malformed"; readonly detail: string }
  | {
      readonly kind: "budget-exceeded";
      readonly resource:
        | "certificates"
        | "signer-infos"
        | "asn1-elements"
        | "asn1-depth"
        | "oid-bytes"
        | "oid-arc-bytes";
      readonly limit: number;
    };

const MAX_CERTIFICATES = 32;
const MAX_SIGNER_INFOS = 32;
const MAX_ASN1_DEPTH = 32;
const MAX_ASN1_ELEMENTS = 65_536;

export interface CmsSignerInfo {
  readonly identifiedBy: "issuer-and-serial" | "subject-key-identifier";
  readonly certificateIndex: number | null;
  readonly certificateIssue?: "ambiguous-identifier";
  readonly digestAlgorithmOid: string;
  readonly signatureAlgorithmOid: string;
}

export type CmsEncapsulatedContent =
  | { readonly status: "attached"; readonly bytes: Uint8Array }
  | { readonly status: "detached" }
  | { readonly status: "malformed"; readonly detail: string };

export interface CmsSignedData {
  readonly content: CmsEncapsulatedContent;
  readonly certificates: readonly Uint8Array[];
  readonly signerInfos: readonly CmsSignerInfo[];
  readonly trailingBytes: number;
}

const OID_SIGNED_DATA = "1.2.840.113549.1.7.2";
const OID_SUBJECT_KEY_IDENTIFIER = "2.5.29.14";

const TAG = {
  integer: 0x02,
  octetString: 0x04,
  oid: 0x06,
  sequence: 0x30,
  set: 0x31,
  context0: 0xa0,
  context1: 0xa1,
  context3: 0xa3,
  context0Primitive: 0x80,
} as const;

class SignedDataFailure {
  constructor(readonly error: CmsSignedDataError) {}
}
const malformed = (detail: string): SignedDataFailure =>
  new SignedDataFailure({ kind: "malformed", detail });

class CmsBerReader {
  readonly #reader: Asn1BerReader;

  constructor(bytes: Uint8Array) {
    const buffer = bufferView(bytes);
    this.#reader = new Asn1BerReader(buffer, MAX_ASN1_ELEMENTS, MAX_ASN1_DEPTH);
  }

  read(at: number, limit: number, depth: number): Asn1BerNode {
    try {
      return this.#reader.read(at, limit, depth);
    } catch (cause: unknown) {
      if (!(cause instanceof Asn1BerFailure)) throw cause;
      if (cause.constraint !== null)
        throw new SignedDataFailure({
          kind: "budget-exceeded",
          resource:
            cause.constraint.resource === "nodes"
              ? "asn1-elements"
              : "asn1-depth",
          limit: cause.constraint.limit,
        });
      throw malformed(cause.message);
    }
  }

  rawEncodedSpan(tlv: Asn1BerNode): Uint8Array {
    return this.#reader.bytes.subarray(tlv.start, tlv.end);
  }
}

const expectTag = (
  tlv: Asn1BerNode | undefined,
  tag: number,
  what: string,
): Asn1BerNode => {
  if (tlv === undefined) throw malformed(`${what} is missing`);
  if (tlv.tag !== tag)
    throw malformed(
      `${what} has tag 0x${tlv.tag.toString(16)}, expected 0x${tag.toString(16)}`,
    );
  return tlv;
};

const octetStringFragments = (tlv: Asn1BerNode, what: string): Uint8Array => {
  const pieces: Uint8Array[] = [];
  for (const child of tlv.children) {
    if (child.tag === TAG.octetString) pieces.push(child.content);
    else if (child.tag === 0x24) pieces.push(octetStringFragments(child, what));
    else
      throw malformed(
        `${what} has non-OCTET STRING fragment tag 0x${child.tag.toString(16)}`,
      );
  }
  return Buffer.concat(pieces);
};

const expectOctetString = (
  tlv: Asn1BerNode | undefined,
  what: string,
): Asn1BerNode => {
  if (tlv === undefined) throw malformed(`${what} is missing`);
  if (tlv.tag === TAG.octetString) return tlv;
  if (tlv.tag !== 0x24)
    throw malformed(
      `${what} has tag 0x${tlv.tag.toString(16)}, expected 0x4 or 0x24`,
    );
  octetStringFragments(tlv, what);
  return tlv;
};

const oidText = (content: Uint8Array, what = "object identifier"): string => {
  const decoded = decodeAsn1Oid(content, { bytes: 64, arcBytes: 64 });
  if (decoded.ok) return decoded.value;
  if (decoded.error.kind === "byte-limit" || decoded.error.kind === "arc-limit")
    throw new SignedDataFailure({
      kind: "budget-exceeded",
      resource:
        decoded.error.kind === "byte-limit" ? "oid-bytes" : "oid-arc-bytes",
      limit: decoded.error.limit,
    });
  throw malformed(`${what} is ${decoded.error.kind}`);
};

const requiredOid = (tlv: Asn1BerNode | undefined, what: string) =>
  oidText(expectTag(tlv, TAG.oid, what).content, what);

const algorithmOid = (tlv: Asn1BerNode | undefined, what: string) =>
  requiredOid(
    expectTag(tlv, TAG.sequence, what).children[0],
    `${what} algorithm`,
  );

const equalBytes = (a: Uint8Array, b: Uint8Array): boolean =>
  a.length === b.length && Buffer.compare(a, b) === 0;

const versionNumber = (tlv: Asn1BerNode | undefined, what: string): number => {
  const { content } = expectTag(tlv, TAG.integer, what);
  const value = content[0];
  if (content.length !== 1 || value === undefined || value > 0x7f)
    throw malformed(`${what} is not a nonnegative single-octet integer`);
  return value;
};

const integerIdentityContents = (bytes: Uint8Array): Uint8Array => {
  let start = 0;
  while (start < bytes.length - 1) {
    const first = bytes[start];
    const nextHigh = ((bytes[start + 1] ?? 0) & 0x80) !== 0;
    if (!((first === 0x00 && !nextHigh) || (first === 0xff && nextHigh))) break;
    start += 1;
  }
  return start === 0 ? bytes : bytes.subarray(start);
};

const unavailableIdentityInterpretation = (cause: unknown): boolean =>
  cause instanceof SignedDataFailure &&
  (cause.error.kind === "malformed" ||
    cause.error.resource === "oid-bytes" ||
    cause.error.resource === "oid-arc-bytes");

const directoryNameKey = (name: Asn1BerNode): string | null => {
  try {
    const attributes = new Set([
      "2.5.4.3",
      "2.5.4.6",
      "2.5.4.7",
      "2.5.4.8",
      "2.5.4.10",
      "2.5.4.11",
    ]);
    const rdns: string[][] = [];
    for (const rdn of name.children) {
      if (rdn.tag !== TAG.set || rdn.children.length === 0) return null;
      const values: string[] = [];
      for (const attribute of rdn.children) {
        if (attribute.tag !== TAG.sequence || attribute.children.length !== 2)
          return null;
        const [id, value] = attribute.children;
        if (
          id?.tag !== TAG.oid ||
          value === undefined ||
          ![0x0c, 0x13].includes(value.tag)
        )
          return null;
        const oid = oidText(id.content);
        if (
          !attributes.has(oid) ||
          value.content.some((byte) => byte < 0x20 || byte > 0x7e)
        )
          return null;
        const text = Buffer.from(value.content)
          .toString("ascii")
          .trim()
          .replace(/ +/gu, " ")
          .toLowerCase();
        if (value.tag === 0x13 && !/^[a-z0-9 '()+,./:=?-]*$/iu.test(text))
          return null;
        values.push(JSON.stringify([oid, text]));
      }
      rdns.push(values.sort());
    }
    return JSON.stringify(rdns);
  } catch (cause) {
    if (unavailableIdentityInterpretation(cause)) return null;
    throw cause;
  }
};

interface CertificateIdentity {
  readonly encoded: Uint8Array;
  readonly issuer: Uint8Array;
  readonly issuerKey: string | null;
  readonly serialIdentity: Uint8Array;
  readonly subjectKeyIdentifier: Uint8Array | null;
}

const certificateIdentity = (
  reader: CmsBerReader,
  certificate: Asn1BerNode,
): CertificateIdentity | null => {
  try {
    const tbs = expectTag(
      certificate.children[0],
      TAG.sequence,
      "tbsCertificate",
    );
    const fields = tbs.children;
    const offset = fields[0]?.tag === TAG.context0 ? 1 : 0;
    const serial = expectTag(fields[offset], TAG.integer, "serialNumber");
    const issuer = expectTag(fields[offset + 2], TAG.sequence, "issuer");
    let subjectKeyIdentifier: Uint8Array | null = null;
    const extensionFields = uniqueKeyed(
      keyedBy(fields, (field) => String(field.tag)),
      String(TAG.context3),
    );
    if (!extensionFields.ok)
      throw malformed("tbsCertificate declares extensions more than once");
    const extensions = extensionFields.value;
    if (extensions !== undefined) {
      const list = expectTag(
        extensions.children[0],
        TAG.sequence,
        "extensions",
      );
      for (const extension of list.children) {
        const parts = extension.children;
        const id = expectTag(parts[0], TAG.oid, "extension id");
        if (oidText(id.content) !== OID_SUBJECT_KEY_IDENTIFIER) continue;
        if (subjectKeyIdentifier !== null)
          throw malformed(
            "tbsCertificate declares subjectKeyIdentifier more than once",
          );
        const value = expectTag(parts.at(-1), TAG.octetString, "extnValue");
        const inner = reader.read(value.contentStart, value.contentEnd, 0);
        subjectKeyIdentifier = expectTag(
          inner,
          TAG.octetString,
          "keyIdentifier",
        ).content;
      }
    }
    return {
      encoded: reader.rawEncodedSpan(certificate),
      issuer: reader.rawEncodedSpan(issuer),
      issuerKey: directoryNameKey(issuer),
      serialIdentity: integerIdentityContents(serial.content),
      subjectKeyIdentifier,
    };
  } catch (cause: unknown) {
    if (unavailableIdentityInterpretation(cause)) return null;
    throw cause;
  }
};

const matchingCertificate = (
  identities: readonly (CertificateIdentity | null)[],
  matches: (identity: CertificateIdentity) => boolean,
): Pick<CmsSignerInfo, "certificateIndex" | "certificateIssue"> => {
  let selected: CertificateIdentity | undefined;
  let certificateIndex: number | null = null;
  for (const [index, identity] of identities.entries()) {
    if (identity === null || !matches(identity)) continue;
    if (
      selected !== undefined &&
      !equalBytes(selected.encoded, identity.encoded)
    )
      return {
        certificateIndex: null,
        certificateIssue: "ambiguous-identifier",
      };
    if (selected === undefined) {
      selected = identity;
      certificateIndex = index;
    }
  }
  return { certificateIndex };
};

const signerInfo = (
  reader: CmsBerReader,
  tlv: Asn1BerNode,
  identities: readonly (CertificateIdentity | null)[],
  index: number,
): CmsSignerInfo => {
  const what = `signerInfo ${String(index)}`;
  const fields = expectTag(tlv, TAG.sequence, what).children;
  const version = versionNumber(fields[0], `${what} version`);
  const sid = fields[1];
  let identifiedBy: CmsSignerInfo["identifiedBy"];
  let certificate: Pick<CmsSignerInfo, "certificateIndex" | "certificateIssue">;
  if (sid?.tag === TAG.sequence) {
    if (version !== 1)
      throw malformed(
        `${what} version ${String(version)} does not match its issuer-and-serial identifier`,
      );
    const parts = sid.children;
    const issuerNode = expectTag(parts[0], TAG.sequence, `${what} issuer`);
    const issuer = reader.rawEncodedSpan(issuerNode);
    const issuerKey = directoryNameKey(issuerNode);
    const serialIdentity = integerIdentityContents(
      expectTag(parts[1], TAG.integer, `${what} serialNumber`).content,
    );
    identifiedBy = "issuer-and-serial";
    certificate = matchingCertificate(
      identities,
      (identity) =>
        (equalBytes(identity.issuer, issuer) ||
          (issuerKey !== null && identity.issuerKey === issuerKey)) &&
        equalBytes(identity.serialIdentity, serialIdentity),
    );
  } else if (sid?.tag === TAG.context0Primitive || sid?.tag === TAG.context0) {
    if (version !== 3)
      throw malformed(
        `${what} version ${String(version)} does not match its subject-key identifier`,
      );
    const keyId =
      sid.tag === TAG.context0Primitive
        ? sid.content
        : octetStringFragments(sid, `${what} subjectKeyIdentifier`);
    identifiedBy = "subject-key-identifier";
    certificate = matchingCertificate(
      identities,
      (identity) =>
        identity.subjectKeyIdentifier !== null &&
        equalBytes(identity.subjectKeyIdentifier, keyId),
    );
  } else throw malformed(`${what} has no supported signer identifier`);
  const digestAlgorithmOid = algorithmOid(fields[2], `${what} digestAlgorithm`);
  const next = fields[3]?.tag === TAG.context0 ? 4 : 3;
  const signatureAlgorithmOid = algorithmOid(
    fields[next],
    `${what} signatureAlgorithm`,
  );
  expectOctetString(fields[next + 1], `${what} signature`);
  return {
    identifiedBy,
    ...certificate,
    digestAlgorithmOid,
    signatureAlgorithmOid,
  };
};

const encapsulatedContent = (
  info: Asn1BerNode | undefined,
): CmsEncapsulatedContent => {
  const [type, explicit] = expectTag(
    info,
    TAG.sequence,
    "encapContentInfo",
  ).children;
  requiredOid(type, "eContentType");
  if (explicit === undefined) return { status: "detached" };
  const what = "eContent";
  try {
    const octets = expectOctetString(
      expectTag(explicit, TAG.context0, what).children[0],
      what,
    );
    return {
      status: "attached",
      bytes: octets.constructed
        ? octetStringFragments(octets, what)
        : octets.content,
    };
  } catch (cause: unknown) {
    if (cause instanceof SignedDataFailure && cause.error.kind === "malformed")
      return { status: "malformed", detail: cause.error.detail };
    throw cause;
  }
};

const decode = (bytes: Uint8Array): CmsSignedData => {
  const reader = new CmsBerReader(bytes);
  const contentInfo = expectTag(
    reader.read(0, bytes.length, 0),
    TAG.sequence,
    "ContentInfo",
  );
  const [contentType, explicit] = contentInfo.children;
  const type = requiredOid(contentType, "contentType");
  if (type !== OID_SIGNED_DATA)
    throw malformed(`contentType ${type} is not SignedData`);
  const signedData = expectTag(
    expectTag(explicit, TAG.context0, "content").children[0],
    TAG.sequence,
    "SignedData",
  );
  const fields = signedData.children;
  const version = versionNumber(fields[0], "SignedData version");
  if (version !== 1 && version !== 3 && version !== 4 && version !== 5)
    throw malformed(
      `SignedData version ${String(version)} is outside the supported set`,
    );
  const digestAlgorithms = expectTag(fields[1], TAG.set, "digestAlgorithms");
  for (const [index, digestAlgorithm] of digestAlgorithms.children.entries())
    algorithmOid(digestAlgorithm, `digestAlgorithm ${String(index)}`);
  const content = encapsulatedContent(fields[2]);
  let at = 3;
  const certificates: Asn1BerNode[] = [];
  if (fields[at]?.tag === TAG.context0) {
    for (const choice of fields[at]!.children) {
      if (choice.tag !== TAG.sequence)
        throw malformed(
          `certificate choice with tag 0x${choice.tag.toString(16)} is not an X.509 certificate`,
        );
      if (certificates.length >= MAX_CERTIFICATES)
        throw new SignedDataFailure({
          kind: "budget-exceeded",
          resource: "certificates",
          limit: MAX_CERTIFICATES,
        });
      certificates.push(choice);
    }
    at += 1;
  }
  if (fields[at]?.tag === TAG.context1) at += 1;
  const infos = expectTag(fields[at], TAG.set, "signerInfos").children;
  if (infos.length > MAX_SIGNER_INFOS)
    throw new SignedDataFailure({
      kind: "budget-exceeded",
      resource: "signer-infos",
      limit: MAX_SIGNER_INFOS,
    });
  const identities = certificates.map((certificate) =>
    certificateIdentity(reader, certificate),
  );
  return {
    content,
    certificates: certificates.map((certificate) =>
      reader.rawEncodedSpan(certificate),
    ),
    signerInfos: infos.map((info, index) =>
      signerInfo(reader, info, identities, index),
    ),
    trailingBytes: bytes.length - contentInfo.end,
  };
};

export const decodeCmsSignedData = (
  bytes: Uint8Array,
): Result<CmsSignedData, CmsSignedDataError> => {
  try {
    return ok(decode(bytes));
  } catch (cause: unknown) {
    if (cause instanceof SignedDataFailure) return err(cause.error);
    throw cause;
  }
};
