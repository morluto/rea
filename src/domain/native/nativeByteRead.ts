import { z } from "zod";
import { MINIMUM_RESPONSE_BYTES } from "../../config/mcpResponseBudget.js";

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

/** Provider-owned bytes and exact coverage of one requested memory interval. */
export const nativeByteReadSchema = z
  .object({
    address: z.string(),
    requested_bytes: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
    returned_bytes: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
    bytes_hex: z.string().regex(/^(?:[a-f0-9]{2})*$/u),
    complete: z.boolean(),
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
  });
