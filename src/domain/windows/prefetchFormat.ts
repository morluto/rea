import type { Result } from "../result.js";
import { BinaryReader } from "../binaryContainer.js";
import {
  captureParseFailure,
  malformedInput,
  truncatedInput,
  unsupportedInput,
  type ParseFailureError,
} from "../parseFailure.js";
import { z } from "zod";

const SUPPORTED_VERSIONS = ["17", "23", "26", "30", "31"] as const;
export type PrefetchVersion = (typeof SUPPORTED_VERSIONS)[number];

export type ParsedPrefetchVersion = "17" | "23";

const VERSION_BYTES = 4;
const SIGNATURE_OFFSET = 4;
const SIGNATURE = Buffer.from("SCCA", "ascii");
const FORMAT = "windows-prefetch";
const MAM_MAGIC = Buffer.from("MAM", "ascii");
const MAM_HEADER_BYTES = MAM_MAGIC.length + 1 + 4;

const COMMON_HEADER_BYTES = 84;
const FILE_SIZE_OFFSET = 0x0c;
const EXECUTABLE_NAME_OFFSET = 0x10;
const EXECUTABLE_NAME_BYTES = 60;
const EXECUTABLE_HASH_OFFSET = 0x4c;

const RUN_TIME_OFFSETS: Readonly<Record<ParsedPrefetchVersion, number>> = {
  "17": 0x78,
  "23": 0x80,
};
const RUN_COUNT_OFFSETS: Readonly<Record<ParsedPrefetchVersion, number>> = {
  "17": 0x90,
  "23": 0x98,
};

const RUN_TIME_SLOT_BYTES = 8;

export const PREFETCH_RUN_COUNT_BYTES: Readonly<
  Record<ParsedPrefetchVersion, number>
> = {
  "17": RUN_COUNT_OFFSETS["17"] + 4,
  "23": RUN_COUNT_OFFSETS["23"] + 4,
};
export const PREFETCH_RUN_TIME_BYTES: Readonly<
  Record<ParsedPrefetchVersion, number>
> = {
  "17": RUN_TIME_OFFSETS["17"] + RUN_TIME_SLOT_BYTES,
  "23": RUN_TIME_OFFSETS["23"] + RUN_TIME_SLOT_BYTES,
};

export const PREFETCH_HEADER_READ_BYTES = Math.max(
  ...Object.values(PREFETCH_RUN_COUNT_BYTES),
);

export interface PrefetchMetadata {
  readonly version: ParsedPrefetchVersion;
  readonly fileBytes: number;
  readonly declaredFileBytes: number;
  readonly executableName: string | null;
  readonly executablePathHash: string;
  readonly runCount: number | null;
  readonly runTimeSlots: 1 | null;
  readonly limitations: readonly string[];
}

const readerFor = (bytes: Uint8Array): BinaryReader =>
  new BinaryReader(
    Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength),
    true,
    FORMAT,
  );

const readVersionTag = (reader: BinaryReader): PrefetchVersion | null => {
  if (reader.bytes.length < VERSION_BYTES) return null;
  const tag = String(reader.u32(0));
  return (SUPPORTED_VERSIONS as readonly string[]).includes(tag)
    ? (tag as PrefetchVersion)
    : null;
};

const hasScca = (bytes: Buffer): boolean =>
  bytes
    .subarray(SIGNATURE_OFFSET, SIGNATURE_OFFSET + SIGNATURE.length)
    .equals(SIGNATURE);

const endsInsidePrefetchSignature = (
  bytes: Buffer,
  fileSize: number,
): boolean =>
  bytes.length === fileSize &&
  bytes.length >= SIGNATURE_OFFSET &&
  bytes.length < SIGNATURE_OFFSET + SIGNATURE.length &&
  SIGNATURE.subarray(0, bytes.length - SIGNATURE_OFFSET).equals(
    bytes.subarray(SIGNATURE_OFFSET),
  );

const MAM_VERSION_OFFSET = MAM_MAGIC.length;
const MAM_ALGORITHM_MASK = 0x7f;
const MAM_VERSION = 4;
const MAM_CHECKSUM_FLAG = 0x80;
const MAM_CHECKSUM_BYTES = 4;
const hasMamMagic = (bytes: Uint8Array): boolean =>
  bytes.length >= MAM_MAGIC.length &&
  Buffer.from(bytes.subarray(0, MAM_MAGIC.length)).equals(MAM_MAGIC) &&
  (bytes.length < MAM_VERSION_OFFSET + 1 ||
    ((bytes[MAM_VERSION_OFFSET] ?? 0) & MAM_ALGORITHM_MASK) === MAM_VERSION);

const mamHeaderBytes = (bytes: Uint8Array): number =>
  MAM_HEADER_BYTES +
  (((bytes[MAM_VERSION_OFFSET] ?? 0) & MAM_CHECKSUM_FLAG) === 0
    ? 0
    : MAM_CHECKSUM_BYTES);

export const recognizesPrefetchCapture = (
  prefix: Uint8Array,
  fileSize: number,
): boolean => {
  if (hasMamMagic(prefix)) return true;
  const reader = readerFor(prefix);
  if (readVersionTag(reader) === null) return false;
  const { bytes } = reader;
  return (
    hasScca(bytes) ||
    (bytes.length > SIGNATURE_OFFSET &&
      endsInsidePrefetchSignature(bytes, fileSize))
  );
};

export const prefetchFileBytesSchema = z
  .number()
  .int()
  .min(COMMON_HEADER_BYTES);

const STRICT_UTF16LE = new TextDecoder("utf-16le", {
  fatal: true,
  ignoreBOM: true,
});

const utf16Name = (bytes: Buffer): string | null => {
  let end = 0;
  while (end + 1 < bytes.length && (bytes[end] !== 0 || bytes[end + 1] !== 0))
    end += 2;
  let text: string;
  try {
    text = STRICT_UTF16LE.decode(bytes.subarray(0, end));
  } catch (cause: unknown) {
    if (!(cause instanceof TypeError)) throw cause;
    throw malformedInput(
      FORMAT,
      "The executable name holds ill-formed UTF-16.",
      { cause, field: "executable_name", offset: EXECUTABLE_NAME_OFFSET },
    );
  }
  return text.length === 0 ? null : text;
};

const hexHash = (value: number): string => value.toString(16).padStart(8, "0");

const NOT_DECODED_LIMITATION =
  "This reader reports the executable name, its name hash, the declared file size, the recorded run count and whether a last-run timestamp is present. The timestamp value, the volume list and the read-ahead file list are not decoded; their contents remain unknown.";

export const parsePrefetchHeader = (
  header: Uint8Array,
  fileBytes: number,
): Result<PrefetchMetadata, ParseFailureError> =>
  captureParseFailure(() => decodePrefetchHeader(readerFor(header), fileBytes));

const decodePrefetchHeader = (
  reader: BinaryReader,
  fileBytes: number,
): PrefetchMetadata => {
  const { bytes } = reader;
  if (hasMamMagic(bytes)) {
    const headerBytes = mamHeaderBytes(bytes);
    if (bytes.length < headerBytes)
      throw truncatedInput(
        FORMAT,
        "The file ends inside the MAM container header.",
        {
          field: "mam_header",
          offset: 0,
          extent: {
            availableBytes: bytes.length,
            requiredBytes: headerBytes,
          },
        },
      );
    throw unsupportedInput(
      FORMAT,
      "The file is a MAM-compressed container, and this reader does not decode that container.",
      { undecodedContent: true, field: "mam_header", offset: 0 },
    );
  }
  const version = readVersionTag(reader);
  if (version === null)
    throw malformedInput(FORMAT, "No Prefetch generation.", {
      field: "version",
      offset: 0,
    });
  if (!hasScca(bytes)) {
    if (endsInsidePrefetchSignature(bytes, fileBytes))
      throw truncatedInput(
        FORMAT,
        "The file ends inside the Prefetch signature.",
        {
          field: "signature",
          offset: SIGNATURE_OFFSET,
          extent: {
            availableBytes: bytes.length - SIGNATURE_OFFSET,
            requiredBytes: SIGNATURE.length,
          },
        },
      );
    throw malformedInput(FORMAT, 'The Prefetch signature is not "SCCA".', {
      field: "signature",
      offset: SIGNATURE_OFFSET,
    });
  }
  if (bytes.length < COMMON_HEADER_BYTES)
    throw truncatedInput(FORMAT, "The file ends inside the Prefetch header.", {
      field: "common_header",
      offset: 0,
      extent: {
        availableBytes: bytes.length,
        requiredBytes: COMMON_HEADER_BYTES,
      },
    });
  if (version !== "17" && version !== "23")
    throw unsupportedInput(
      FORMAT,
      `Prefetch v${version} is not one of the header generations this reader parses (17, 23).`,
      { undecodedContent: true, field: "version", offset: 0 },
    );
  const end = bytes.byteLength;
  const limitations: string[] = [];
  const declaredFileBytes = reader.u32(FILE_SIZE_OFFSET);
  const executableName = utf16Name(
    bytes.subarray(
      EXECUTABLE_NAME_OFFSET,
      EXECUTABLE_NAME_OFFSET + EXECUTABLE_NAME_BYTES,
    ),
  );
  if (executableName === null)
    limitations.push(
      "The header records no executable name, so the recorded program is unknown.",
    );
  if (declaredFileBytes !== fileBytes)
    limitations.push(
      `The header declares ${String(declaredFileBytes)} bytes but the file holds ${String(fileBytes)}.`,
    );
  let runCount: number | null = null;
  const runTimeSlots: 1 | null =
    end >= PREFETCH_RUN_TIME_BYTES[version] ? 1 : null;
  if (end < PREFETCH_RUN_COUNT_BYTES[version])
    limitations.push(
      "The file ends before the run count field, so the recorded run total is unknown.",
    );
  else runCount = reader.u32(RUN_COUNT_OFFSETS[version]);
  if (runTimeSlots === null)
    limitations.push(
      "The file ends before the last-run timestamp, so no run time is reported.",
    );
  limitations.push(NOT_DECODED_LIMITATION);
  return {
    version,
    fileBytes,
    declaredFileBytes,
    executableName,
    executablePathHash: hexHash(reader.u32(EXECUTABLE_HASH_OFFSET)),
    runCount,
    runTimeSlots,
    limitations,
  };
};
