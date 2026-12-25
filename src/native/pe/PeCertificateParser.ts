import {
  ArtifactReaderFailure,
  admittedByteSource,
  artifactParseFailure,
  type StableArtifactHandle,
} from "../../resources/index.js";
import type {
  InspectPeCertificatesInput,
  PeCertificates,
} from "../../domain/native/peCertificates.js";
import { peCertificateTypeName } from "../../domain/native/peCertificates.js";
import type { PrefixedByteSource } from "../../domain/byteSource.js";
import { BinaryReader } from "../../domain/binaryContainer.js";
import {
  malformedInput,
  truncatedInput,
  unsupportedInput,
} from "../../domain/parseFailure.js";
import {
  oidName,
  parsePkcs7SignedData,
  PeCertificateAsn1Failure,
  readAsn1,
} from "./PeCertificateAsn1.js";
import {
  peImageRangeReader,
  readPeImage,
  readPeImageFromReader,
  type PeImage,
} from "../../domain/native/peImage.js";
import { peImageBaseHex } from "../../domain/native/peAddressSpace.js";
import {
  admitPeSecurityDirectory,
  PE_SECURITY_DIRECTORY_DEFECTS,
  WIN_CERTIFICATE_ALIGNMENT,
  WIN_CERTIFICATE_HEADER_BYTES,
} from "../../domain/pe/peSecurityDirectory.js";
import { sha256Hex } from "../../kernel/sha256Hex.js";

const FORMAT = "pe-certificate-table";

const fail = (message: string, options?: ErrorOptions): never => {
  throw malformedInput(FORMAT, message, options);
};

const readCertificateImageAt = async (
  source: PrefixedByteSource,
): Promise<PeImage> => {
  try {
    return await readPeImageFromReader(source, "headers");
  } catch (cause) {
    throw artifactParseFailure(cause, undefined);
  }
};

const align8 = (value: number): number =>
  Math.ceil(value / WIN_CERTIFICATE_ALIGNMENT) * WIN_CERTIFICATE_ALIGNMENT;

const issuerSerialKey = (issuer: Buffer, serialHex: string): string =>
  `${serialHex}:${issuer.toString("hex")}`;

export interface WinCertificateEntryRange {
  readonly at: number;
  readonly length: number;
  readonly entryEnd: number;
  readonly next: number;
}

export function* readWinCertificateEntryRanges(
  table: Buffer,
  baseOffset = 0,
): Generator<WinCertificateEntryRange> {
  const reader = new BinaryReader(table, true, FORMAT);
  let at = 0;
  while (at < table.length) {
    if (table.length - at < WIN_CERTIFICATE_HEADER_BYTES)
      throw truncatedInput(FORMAT, "WIN_CERTIFICATE header is truncated.", {
        offset: baseOffset + at,
        field: "WIN_CERTIFICATE header",
        extent: {
          availableBytes: table.length - at,
          requiredBytes: WIN_CERTIFICATE_HEADER_BYTES,
        },
      });
    const length = reader.u32(at);
    if (length < WIN_CERTIFICATE_HEADER_BYTES)
      fail("WIN_CERTIFICATE dwLength is shorter than its header.");
    const entryEnd = at + length;
    if (entryEnd > table.length)
      fail("WIN_CERTIFICATE dwLength exceeds the certificate table.");
    const next = align8(entryEnd);
    if (next > table.length)
      throw truncatedInput(
        FORMAT,
        "WIN_CERTIFICATE alignment padding is truncated.",
        {
          offset: baseOffset + entryEnd,
          field: "WIN_CERTIFICATE alignment padding",
          extent: {
            availableBytes: table.length - entryEnd,
            requiredBytes: next - entryEnd,
          },
        },
      );
    yield { at, length, entryEnd, next };
    at = next;
  }
}

const LIMITATIONS = [
  "This workflow does not verify signatures, certificate chains, timestamps, or Authenticode digest coverage of image bytes.",
  "PKCS#7 fields are decoded structurally; cryptographic validity remains unobserved.",
] as const;

const TELETEX_LIMITATION =
  "TeletexString values use OpenSSL's ISO-8859-1 compatibility mapping; this is not a full T.61 decoder.";

const UNSIGNED_ATTRIBUTES_LIMITATION =
  "Signer unsigned attribute contents are not decoded; nested signatures and timestamp token certificates and times may be omitted.";

const ABSENT_LIMITATIONS = [
  "IMAGE_DIRECTORY_ENTRY_SECURITY is absent. That is not proof the image is unsigned in every catalog or overlay sense.",
  "This workflow does not verify signatures, certificate chains, timestamps, or Authenticode digest coverage of image bytes.",
] as const;

export const certificateTableRange = (
  image: PeImage,
  fileSize: number,
): {
  readonly tableOffset: number;
  readonly tableSize: number;
  readonly directoryAt: number;
} | null => {
  const security = image.pe_data_directories[4];
  const admitted = admitPeSecurityDirectory(
    security,
    image.pe_size_of_headers,
    fileSize,
  );
  if (admitted.status === "absent" || security === undefined) return null;
  if (admitted.status === "malformed" && admitted.defect !== "invalid-size") {
    const message = `${PE_SECURITY_DIRECTORY_DEFECTS[admitted.defect]} Declared range: offset ${String(admitted.offset)}, size ${String(admitted.size)}.`;
    if (admitted.defect === "outside-artifact")
      throw truncatedInput(FORMAT, message, {
        offset: admitted.offset,
        field: "certificate table",
        extent: {
          availableBytes: Math.max(0, fileSize - admitted.offset),
          requiredBytes: admitted.size,
        },
      });
    fail(message);
  }
  return {
    tableOffset: admitted.offset,
    tableSize: admitted.size,
    directoryAt: image.pe_optional_header_file_offset + security.offset,
  };
};

const parsePeCertificateTable = (
  image: PeImage,
  range: ReturnType<typeof certificateTableRange>,
  table: Buffer,
  artifact: PeCertificates["artifact"],
  input: InspectPeCertificatesInput,
  onSignerSubject?: (subject: string | undefined) => void,
): PeCertificates => {
  const format = image.bits === 64 ? "pe32-plus" : "pe32";
  const machine = image.pe_machine;
  const imageBase = peImageBaseHex(image.image_base);
  const headerAnomalies = [...image.pe_header_anomalies];
  if (range === null)
    return {
      artifact,
      format,
      machine,
      image_base: imageBase,
      table: null,
      entries: [],
      coverage: { status: "complete", examined_entries: 0, certificates: 0 },
      header_anomalies: headerAnomalies,
      limitations: [...ABSENT_LIMITATIONS],
    };
  const { tableOffset, tableSize, directoryAt } = range;
  const entries: PeCertificates["entries"] = [];
  const reader = new BinaryReader(table, true, FORMAT);
  let examined = 0;
  let teletexStringCompatibilityUsed = false;
  let unsignedAttributesPresent = false;
  for (const { at, length, entryEnd } of readWinCertificateEntryRanges(
    table,
    tableOffset,
  )) {
    if (examined >= input.max_entries)
      throw new ArtifactReaderFailure(
        "limit",
        `PE certificate table exceeds the ${String(input.max_entries)}-entry budget.`,
        { boundary: "capacity" },
      );
    examined += 1;
    const revision = reader.u16(at + 4);
    const certificateType = reader.u16(at + 6);
    const entryPayload = table.subarray(
      at + WIN_CERTIFICATE_HEADER_BYTES,
      entryEnd,
    );
    let payload = entryPayload;
    let pkcs7: PeCertificates["entries"][number]["pkcs7"] = null;
    if (peCertificateTypeName(certificateType) === "pkcs7") {
      try {
        const root = readAsn1(entryPayload);
        const paddingBytes = entryPayload.length - root.end;
        const alignedLength = align8(WIN_CERTIFICATE_HEADER_BYTES + root.end);
        if (
          paddingBytes !== 0 &&
          (WIN_CERTIFICATE_HEADER_BYTES + entryPayload.length !==
            alignedLength ||
            !entryPayload.subarray(root.end).every((byte) => byte === 0))
        )
          fail("WIN_CERTIFICATE has invalid PKCS#7 alignment padding.");
        payload = entryPayload.subarray(0, root.end);
        const parsed = parsePkcs7SignedData(root);
        if (onSignerSubject !== undefined) {
          const byIssuerSerial = new Map<
            string,
            { readonly subject: string; count: number }
          >();
          for (const certificate of parsed.certificates) {
            if (certificate.serial_hex === null) continue;
            const key = issuerSerialKey(
              payload.subarray(
                certificate.issuer.start,
                certificate.issuer.end,
              ),
              certificate.serial_hex,
            );
            const existing = byIssuerSerial.get(key);
            byIssuerSerial.set(key, {
              subject: certificate.subject.text,
              count: (existing?.count ?? 0) + 1,
            });
          }
          for (const signer of parsed.signers) {
            const issuer = signer.issuer;
            if (issuer === null || signer.serial_hex === null) {
              onSignerSubject(undefined);
              continue;
            }
            const match = byIssuerSerial.get(
              issuerSerialKey(
                payload.subarray(issuer.start, issuer.end),
                signer.serial_hex,
              ),
            );
            onSignerSubject(
              match !== undefined && match.count === 1
                ? match.subject
                : undefined,
            );
          }
        }
        teletexStringCompatibilityUsed ||=
          parsed.teletexStringCompatibilityUsed;
        unsignedAttributesPresent ||= parsed.signers.some(
          (signer) => signer.unsigned_attribute_oids !== null,
        );
        pkcs7 = {
          content_type_oid: parsed.content_type_oid,
          content_type_name: oidName(parsed.content_type_oid),
          digest_algorithm_oids: [...parsed.digest_algorithm_oids],
          certificates: parsed.certificates.map((certificate) => ({
            location: {
              offset:
                tableOffset +
                at +
                WIN_CERTIFICATE_HEADER_BYTES +
                certificate.start,
              bytes: certificate.end - certificate.start,
            },
            der_sha256: sha256Hex(
              payload.subarray(certificate.start, certificate.end),
            ),
            serial_hex: certificate.serial_hex,
            issuer: {
              text: certificate.issuer.text,
              attributes: [...certificate.issuer.attributes],
            },
            subject: {
              text: certificate.subject.text,
              attributes: [...certificate.subject.attributes],
            },
            not_before: certificate.not_before,
            not_after: certificate.not_after,
            signature_algorithm_oid: certificate.signature_algorithm_oid,
            signature_algorithm_name: oidName(
              certificate.signature_algorithm_oid,
            ),
          })),
          signers: parsed.signers.map((signer) => ({
            digest_algorithm_oid: signer.digest_algorithm_oid,
            digest_algorithm_name: oidName(signer.digest_algorithm_oid),
            signature_algorithm_oid: signer.signature_algorithm_oid,
            signature_algorithm_name: oidName(signer.signature_algorithm_oid),
            issuer:
              signer.issuer === null
                ? null
                : {
                    text: signer.issuer.text,
                    attributes: [...signer.issuer.attributes],
                  },
            serial_hex: signer.serial_hex,
            subject_key_identifier_hex: signer.subject_key_identifier_hex,
            authenticated_attributes: signer.authenticated_attributes,
            unsigned_attribute_oids:
              signer.unsigned_attribute_oids === null
                ? null
                : [...signer.unsigned_attribute_oids],
          })),
        };
      } catch (cause) {
        if (
          cause instanceof PeCertificateAsn1Failure &&
          cause.exhausted === null
        ) {
          if (cause.unsupportedForm)
            throw unsupportedInput(
              FORMAT,
              `PKCS#7 signedData uses an unsupported form: ${cause.message}`,
              { cause },
            );
          fail(`PKCS#7 signedData is malformed: ${cause.message}`, { cause });
        }
        throw cause;
      }
    }
    entries.push({
      index: entries.length,
      location: { offset: tableOffset + at, bytes: length },
      length,
      revision,
      certificate_type: certificateType,
      certificate_type_name: peCertificateTypeName(certificateType),
      payload: {
        location: {
          offset: tableOffset + at + WIN_CERTIFICATE_HEADER_BYTES,
          bytes: payload.length,
        },
        bytes: payload.length,
        sha256: sha256Hex(payload),
      },
      pkcs7,
    });
  }
  const certificates = entries.reduce(
    (count, entry) => count + (entry.pkcs7?.certificates.length ?? 0),
    0,
  );
  return {
    artifact,
    format,
    machine,
    image_base: imageBase,
    table: {
      location: { offset: tableOffset, bytes: tableSize },
      data_directory_location: { offset: directoryAt, bytes: 8 },
    },
    entries,
    coverage: {
      status: unsignedAttributesPresent ? "partial" : "complete",
      examined_entries: examined,
      certificates,
    },
    header_anomalies: headerAnomalies,
    limitations: [
      ...LIMITATIONS,
      ...(teletexStringCompatibilityUsed ? [TELETEX_LIMITATION] : []),
      ...(unsignedAttributesPresent ? [UNSIGNED_ATTRIBUTES_LIMITATION] : []),
    ],
  };
};

export const parsePeCertificatesFromHandle = async (
  handle: StableArtifactHandle,
  artifact: PeCertificates["artifact"],
  input: InspectPeCertificatesInput,
  onSignerSubject?: (subject: string | undefined) => void,
): Promise<PeCertificates> => {
  const source = {
    ...admittedByteSource("PE certificate", handle),
    prefix: handle.prefix,
  };
  const image = await readCertificateImageAt(source);
  const range = certificateTableRange(image, source.size);
  const table =
    range === null
      ? Buffer.alloc(0)
      : await peImageRangeReader(source)(range.tableOffset, range.tableSize);
  return parsePeCertificateTable(
    image,
    range,
    table,
    artifact,
    input,
    onSignerSubject,
  );
};

export const parsePeCertificatesFromBytes = (
  bytes: Buffer,
  artifact: PeCertificates["artifact"],
  input: InspectPeCertificatesInput,
  onSignerSubject?: (subject: string | undefined) => void,
): PeCertificates => {
  let image: PeImage;
  try {
    image = readPeImage(bytes, "headers");
  } catch (cause) {
    throw artifactParseFailure(cause, undefined);
  }
  const range = certificateTableRange(image, bytes.length);
  const table =
    range === null
      ? Buffer.alloc(0)
      : bytes.subarray(range.tableOffset, range.tableOffset + range.tableSize);
  return parsePeCertificateTable(
    image,
    range,
    table,
    artifact,
    input,
    onSignerSubject,
  );
};
