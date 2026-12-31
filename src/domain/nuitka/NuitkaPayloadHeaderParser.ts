import { BinaryReader } from "../binaryContainer.js";
import {
  NUITKA_TOC_HEADER_SIZE,
  NUITKA_TOC_MAX_SIZE,
  NUITKA_U64_SIZE,
} from "./NuitkaWireFormat.js";

const NUITKA_TOC_DEBUG_PREFIX = Buffer.from("KAYKAY!\0", "latin1");

export interface NuitkaPayloadHeaderFacts {
  readonly tocSize: number;
  readonly bodySize: number;
  readonly debugPrefix: boolean;
  readonly headerByteLength: number;
}

export type NuitkaPayloadHeaderParseResult =
  | ({ readonly status: "parsed" } & NuitkaPayloadHeaderFacts)
  | { readonly status: "format"; readonly reason: string }
  | {
      readonly status: "limit";
      readonly tocSize: bigint;
      readonly canIncrease: false;
    };

export const parseNuitkaPayloadHeader = (
  payload: Buffer,
): NuitkaPayloadHeaderParseResult => {
  const debugPrefix =
    payload.length >= NUITKA_TOC_DEBUG_PREFIX.length &&
    payload
      .subarray(0, NUITKA_TOC_DEBUG_PREFIX.length)
      .equals(NUITKA_TOC_DEBUG_PREFIX);
  const headOffset = debugPrefix ? NUITKA_TOC_DEBUG_PREFIX.length : 0;
  const headerByteLength = headOffset + NUITKA_TOC_HEADER_SIZE;
  if (payload.length < headerByteLength)
    return {
      status: "format",
      reason: `payload head is truncated (${payload.length} bytes, need ${headerByteLength})`,
    };
  const reader = new BinaryReader(payload, true, "nuitka TOC payload header");
  const tocSize = reader.word(headOffset, 64);
  const bodySize = reader.word(headOffset + NUITKA_U64_SIZE, 64);
  if (tocSize === 0n)
    return {
      status: "format",
      reason: "declared toc_size is 0: an empty TOC is not a Nuitka payload",
    };
  if (tocSize > BigInt(NUITKA_TOC_MAX_SIZE))
    return {
      status: "limit",
      tocSize,
      canIncrease: false,
    };
  if (bodySize > BigInt(Number.MAX_SAFE_INTEGER))
    return {
      status: "format",
      reason: `declared body_size ${bodySize.toString()} exceeds the exact integer range`,
    };
  return {
    status: "parsed",
    tocSize: Number(tocSize),
    bodySize: Number(bodySize),
    debugPrefix,
    headerByteLength,
  };
};
