import { z } from "zod";
import { MINIMUM_RESPONSE_BYTES } from "../analysisResourceLimits.js";
import { addressCoordinate } from "./addressCoordinate.js";

/**
 * Room for a read_bytes result's Evidence envelope (identity, provenance,
 * profile and limitations) beside its bytes; a full read at the ceiling is
 * delivered within MINIMUM_RESPONSE_BYTES in the MCP boundary tests.
 */
const READ_BYTES_ENVELOPE_RESERVE_BYTES = 64 * 1024;

/**
 * The most bytes one read_bytes call returns. MCP sends each byte as two hex
 * characters in both structuredContent and the text block, and every REA
 * server delivers at least MINIMUM_RESPONSE_BYTES, so a full read fits any
 * server's response. A longer range is read as consecutive calls.
 */
export const MAX_READ_BYTES_LENGTH = Math.floor(
  (MINIMUM_RESPONSE_BYTES - READ_BYTES_ENVELOPE_RESERVE_BYTES) / 4,
);

/** How an agent reads a range longer than MAX_READ_BYTES_LENGTH. */
export const READ_BYTES_CONTINUATION = `length is at most ${String(MAX_READ_BYTES_LENGTH)} bytes; read a longer range as consecutive calls, each starting at the previous address plus its returned_bytes.`;

/**
 * Largest single `read_bytes` page. Hex expands each byte to two characters,
 * so an 8,192-byte page is 16,384 hex characters and leaves room for the
 * Evidence envelope inside the default 32,768-byte agent result budget.
 */
export const MAX_READ_BYTES_PER_PAGE = 8192;

/** Cap one provider read at the page size; the caller pages for the rest. */
export const readBytesPageLength = (length: number): number =>
  Math.min(length, MAX_READ_BYTES_PER_PAGE);

/** Provider-owned bytes and exact coverage of one requested memory interval. */
export const nativeByteReadSchema = z
  .object({
    address: z.string(),
    requested_bytes: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
    returned_bytes: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
    bytes_hex: z.string().regex(/^(?:[a-f0-9]{2})*$/u),
    complete: z.boolean(),
    next_cursor: z.string().nullable().optional(),
  })
  .superRefine((value, context) => {
    if (
      value.returned_bytes * 2 !== value.bytes_hex.length ||
      value.returned_bytes > value.requested_bytes ||
      value.complete !== (value.returned_bytes === value.requested_bytes)
    )
      context.addIssue({
        code: "custom",
        message: "Read-byte length and completeness disagree",
      });
    if (value.next_cursor !== undefined && value.next_cursor !== null) {
      const start = addressCoordinate(value.address);
      const continuation = addressCoordinate(value.next_cursor);
      if (
        value.returned_bytes >= value.requested_bytes ||
        (start !== null &&
          continuation !== null &&
          (start.space !== continuation.space ||
            continuation.offset !==
              start.offset + BigInt(value.returned_bytes)))
      )
        context.addIssue({
          code: "custom",
          message: "Read-byte continuation disagrees with the returned range",
        });
    }
  });

/** One caller read, before the provider page size is applied. */
export interface NativeByteReadRequest {
  readonly address: string;
  readonly length: number;
}

/**
 * Rewrite one provider page as the caller's page of a longer read. The
 * provider only ever sees a page-sized request, so its page is complete from
 * its view; the caller still owes the remaining bytes. `next_cursor` is set
 * only when a full page was returned and more was requested, and always
 * points at the first unread byte in the same address space. A short page
 * ends paging: the provider stopped at the containing segment's end.
 */
export const pageNativeByteRead = (
  request: NativeByteReadRequest,
  page: z.output<typeof nativeByteReadSchema>,
): z.output<typeof nativeByteReadSchema> => {
  const complete = page.returned_bytes === request.length;
  const next_cursor =
    !complete && page.returned_bytes === MAX_READ_BYTES_PER_PAGE
      ? nextByteReadCursor(request.address, page.returned_bytes)
      : null;
  return {
    ...page,
    requested_bytes: request.length,
    complete,
    next_cursor,
  };
};

/** Address of the first unread byte, or null when it cannot be computed. */
const nextByteReadCursor = (
  address: string,
  returnedBytes: number,
): string | null => {
  const coordinate = addressCoordinate(address);
  if (coordinate === null) return null;
  const next = coordinate.offset + BigInt(returnedBytes);
  return `${coordinate.space === null ? "" : `${coordinate.space}:`}0x${next.toString(16)}`;
};
