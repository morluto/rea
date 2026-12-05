/**
 * Nuitka TOC payload header parser.
 *
 * The release head is two little-endian u64s (`toc_size`, `body_size`);
 * debug builds prefix it with the 8-byte `KAYKAY!\0` marker. The prefix
 * is optional and never required: a head is recognized by structure, not
 * by magic. `toc_size == 0` is not admitted as a Nuitka payload (two u64s
 * alone are not evidence), and `toc_size` above the 256 MiB
 * fixed ceiling is a non-raisable limit, distinct from any caller
 * resource budget.
 */
import { BinaryReader } from "../binaryContainer.js";
import {
  NUITKA_TOC_HEADER_SIZE,
  NUITKA_TOC_MAX_SIZE,
  NUITKA_U64_SIZE,
} from "./NuitkaWireFormat.js";

/** Debug builds prefix the head with this 8-byte marker (incl. NUL). */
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
      /** The declared `toc_size` exactly, even beyond the exact integer
       * range: a limit verdict must never restate a rounded value. */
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
  // The body size is compared against the payload extent, so it has to stay
  // an exact number; past the exact range no real body fits any payload.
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
