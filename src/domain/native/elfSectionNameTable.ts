import { decodeLimit, ParseFailureError } from "../parseFailure.js";
import {
  decodeElfCompressedSection,
  decodeElfCompressedSectionCooperative,
  type ElfCompressedSectionResult,
} from "./elfCompressedSection.js";
import type { ZstandardFramePause } from "../compression/zstandardExactFrame.js";

const SUBJECT = "ELF compressed section-name table";

const SECTION_NAME_BUDGET_LIMIT = "max_file_bytes";

export const elfSectionNameBudgetFailure = (
  required: bigint,
  selected: number,
): ParseFailureError<"limit"> =>
  decodeLimit(
    "elf",
    `ELF source and decoded section names require ${String(required)} bytes, above the selected max_file_bytes (${String(selected)}).`,
    { name: SECTION_NAME_BUDGET_LIMIT, maximum: selected, required },
  );

export const elfSectionNameBudget = (
  cause: unknown,
):
  | {
      readonly selected: number;
      readonly required: bigint;
      readonly detail: string;
    }
  | undefined => {
  if (
    !(cause instanceof ParseFailureError) ||
    cause.failure.kind !== "limit" ||
    cause.failure.format !== "elf" ||
    cause.failure.limit.name !== SECTION_NAME_BUDGET_LIMIT
  )
    return undefined;
  const { maximum, required } = cause.failure.limit;
  return required === undefined
    ? undefined
    : {
        selected: maximum,
        required: BigInt(required),
        detail: cause.failure.detail,
      };
};

export interface ElfSectionNameDecodeRequest {
  readonly fileOffset: number;
  readonly raw: Buffer;
  readonly flags: bigint;
  readonly bits: 32 | 64;
  readonly little: boolean;
  readonly maximumDecodedBytes: number;
}

export type CooperativeElfSectionNameDecoder = (
  request: ElfSectionNameDecodeRequest,
) => Promise<ElfCompressedSectionResult>;

export const decodeElfSectionNameTable = (
  bytes: Buffer,
  flags: bigint,
  bits: 32 | 64,
  little: boolean,
  maximumDecodedBytes: number,
): ElfCompressedSectionResult =>
  decodeElfCompressedSection(
    bytes,
    flags,
    bits,
    little,
    maximumDecodedBytes,
    SUBJECT,
  );

export const decodeElfSectionNameTableCooperative = (
  bytes: Buffer,
  flags: bigint,
  bits: 32 | 64,
  little: boolean,
  maximumDecodedBytes: number,
  pause: ZstandardFramePause,
): Promise<ElfCompressedSectionResult> =>
  decodeElfCompressedSectionCooperative(
    bytes,
    flags,
    bits,
    little,
    maximumDecodedBytes,
    SUBJECT,
    pause,
  );

export const decodeElfSectionNameRequest = (
  request: ElfSectionNameDecodeRequest,
): ElfCompressedSectionResult =>
  decodeElfSectionNameTable(
    request.raw,
    request.flags,
    request.bits,
    request.little,
    request.maximumDecodedBytes,
  );

export const decodeElfSectionNameRequestCooperative = (
  request: ElfSectionNameDecodeRequest,
  pause: ZstandardFramePause,
): Promise<ElfCompressedSectionResult> =>
  decodeElfSectionNameTableCooperative(
    request.raw,
    request.flags,
    request.bits,
    request.little,
    request.maximumDecodedBytes,
    pause,
  );

export const sharedElfSectionNameDecoder = (
  pause: ZstandardFramePause,
): CooperativeElfSectionNameDecoder => {
  let admitted:
    | {
        request: ElfSectionNameDecodeRequest;
        decoded: Extract<
          ElfCompressedSectionResult,
          { state: "available" | "unsupported" }
        >;
      }
    | undefined;
  return async (request) => {
    if (admitted !== undefined) {
      const { request: previous, decoded } = admitted;
      if (
        request.raw.buffer === previous.raw.buffer &&
        request.raw.byteOffset === previous.raw.byteOffset &&
        request.raw.byteLength === previous.raw.byteLength &&
        request.bits === previous.bits &&
        request.little === previous.little &&
        request.flags === previous.flags &&
        (decoded.state === "unsupported" ||
          !decoded.compressed ||
          decoded.bytes.length <= request.maximumDecodedBytes)
      )
        return decoded;
    }
    const decoded = await decodeElfSectionNameRequestCooperative(
      request,
      pause,
    );
    if (decoded.state === "available" || decoded.state === "unsupported")
      admitted = { request, decoded };
    return decoded;
  };
};
