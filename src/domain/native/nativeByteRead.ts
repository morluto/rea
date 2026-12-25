import { z } from "zod";
import { MINIMUM_RESPONSE_BYTES } from "../analysisResourceLimits.js";

const READ_BYTES_ENVELOPE_RESERVE_BYTES = 64 * 1024;

export const MAX_READ_BYTES_LENGTH = Math.floor(
  (MINIMUM_RESPONSE_BYTES - READ_BYTES_ENVELOPE_RESERVE_BYTES) / 4,
);

export const READ_BYTES_CONTINUATION = `length is at most ${String(MAX_READ_BYTES_LENGTH)} bytes; read a longer range as consecutive calls, each starting at the previous address plus its returned_bytes.`;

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
