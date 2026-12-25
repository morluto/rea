import type { SignedAfterPackingExplanation } from "../../domain/artifactIntegrity.js";
import { BinaryFormatFailure } from "../../domain/binaryContainer.js";
import { ParseFailureError } from "../../domain/parseFailure.js";
import { readPeImage } from "../../domain/native/peImage.js";
import { sha256Hex } from "../../kernel/sha256Hex.js";
import { ArtifactReaderFailure } from "../../resources/index.js";
import { PeCertificateAsn1Failure } from "./PeCertificateAsn1.js";
import {
  certificateTableRange,
  parsePeCertificatesFromBytes,
  readWinCertificateEntryRanges,
} from "./PeCertificateParser.js";

export const MAX_SIGNED_AFTER_PACKING_PE_BYTES = 67_108_864;

const CHECKSUM_OPTIONAL_HEADER_OFFSET = 64;

const certificateTableIsWellFormed = (table: Buffer): boolean => {
  try {
    for (const _entry of readWinCertificateEntryRanges(table)) {
    }
    return true;
  } catch (cause) {
    if (cause instanceof ParseFailureError) return false;
    throw cause;
  }
};

export const rebuildPeBytesWithoutCertificateTable = (
  bytes: Buffer,
): {
  readonly bytes: Buffer;
  readonly certificateTableBytes: number;
} | null => {
  let image: ReturnType<typeof readPeImage>;
  try {
    image = readPeImage(bytes, "headers");
  } catch (cause) {
    if (cause instanceof BinaryFormatFailure) return null;
    throw cause;
  }
  let range: ReturnType<typeof certificateTableRange>;
  try {
    range = certificateTableRange(image, bytes.length);
  } catch (cause) {
    if (cause instanceof ParseFailureError) return null;
    throw cause;
  }
  if (range === null) return null;
  const { tableOffset, tableSize, directoryAt } = range;
  if (directoryAt + 8 > tableOffset) return null;
  if (
    !certificateTableIsWellFormed(
      bytes.subarray(tableOffset, tableOffset + tableSize),
    )
  )
    return null;
  const rebuilt = Buffer.allocUnsafe(bytes.length - tableSize);
  bytes.copy(rebuilt, 0, 0, tableOffset);
  bytes.copy(rebuilt, tableOffset, tableOffset + tableSize);
  rebuilt.writeUInt32LE(
    0,
    image.pe_optional_header_file_offset + CHECKSUM_OPTIONAL_HEADER_OFFSET,
  );
  rebuilt.writeUInt32LE(0, directoryAt);
  rebuilt.writeUInt32LE(0, directoryAt + 4);
  return { bytes: rebuilt, certificateTableBytes: tableSize };
};

const signerSubjectsFromCertificateTable = (
  bytes: Buffer,
): {
  readonly subjects: string[];
  readonly complete: boolean;
} => {
  const subjects: string[] = [];
  const seen = new Set<string>();
  let complete = true;
  try {
    const report = parsePeCertificatesFromBytes(
      bytes,
      {
        path: "<asar-unpacked-pe>",
        sha256: sha256Hex(bytes),
        bytes: bytes.length,
      },
      {
        path: "/asar-unpacked-pe",
        max_file_bytes: bytes.length,
        max_entries: 64,
      },
      (subject) => {
        if (subject === undefined) {
          complete = false;
          return;
        }
        if (!seen.has(subject)) {
          seen.add(subject);
          subjects.push(subject);
        }
      },
    );
    if (
      report.coverage.status !== "complete" ||
      report.entries.some(({ pkcs7 }) => pkcs7 === null)
    )
      complete = false;
    return { subjects, complete };
  } catch (cause) {
    if (
      cause instanceof ArtifactReaderFailure ||
      cause instanceof PeCertificateAsn1Failure ||
      cause instanceof BinaryFormatFailure ||
      cause instanceof ParseFailureError
    )
      return { subjects, complete: false };
    throw cause;
  }
};

export const explainPeSignedAfterPacking = (
  bytes: Buffer,
  declaredSha256: string,
): SignedAfterPackingExplanation | null => {
  if (bytes.length > MAX_SIGNED_AFTER_PACKING_PE_BYTES) return null;
  const rebuilt = rebuildPeBytesWithoutCertificateTable(bytes);
  if (rebuilt === null) return null;
  const unsignedSha256 = sha256Hex(rebuilt.bytes);
  if (unsignedSha256 !== declaredSha256) return null;
  const signers = signerSubjectsFromCertificateTable(bytes);
  return {
    kind: "signed-after-packing",
    platform: "pe-authenticode",
    unsigned_sha256: unsignedSha256,
    certificate_table_bytes: rebuilt.certificateTableBytes,
    signer_subjects: signers.subjects,
    signer_subjects_complete: signers.complete,
  };
};

export const signedAfterPackingBudgetLimitation = (
  observedBytes: number,
  maximumBytes: number,
): string =>
  `Signing explanation skipped: PE companion of ${String(observedBytes)} bytes exceeds the ${String(maximumBytes)}-byte signed-after-packing reconstruction allowance.`;
