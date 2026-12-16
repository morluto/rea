import { z } from "zod";
import { hasUnpairedSurrogate } from "../kernel/hasUnpairedSurrogate.js";

import { declaredByPatterns } from "./schemaConstraints.js";

export const IDENTIFIER_PATTERN = /^[A-Za-z][A-Za-z0-9._\x2d]*$/u;

export const NON_BLANK_PATTERN = /\S/u;
export const NON_BLANK_MESSAGE = "must contain a non-whitespace character";

export const STABLE_IDENTIFIER_PATTERN = /^[A-Za-z][A-Za-z0-9._:\x2f\x2d]*$/u;

export const BASE64_QUARTET_LENGTH_PATTERN = /^(?:....)*$/;
export const INVALID_BASE64_CHARACTER_PATTERN = /[^A-Za-z0-9+\x2f=]/;
export const INVALID_BASE64_PADDING_PATTERN = /(?:=[^=]|===)/;
export const INVALID_CANONICAL_BASE64_PAD_BITS_PATTERN =
  /(?:[^AQgw]==$|[BCDFGHJKLNOPRSTVWXZabdefhijlmnpqrtuvxyz1235679+\x2f]=$)/;

/**
 * Reject unpaired UTF-16 surrogates without advertising a pattern.
 *
 * ECMA-262 spells the surrogate block only as `\uD800-\uDFFF`. RE2 has no `\u`
 * escape and Rust's `regex` and `jsonschema` crates refuse non-scalar code
 * points, and a client that cannot compile one advertised pattern refuses the
 * complete tools request rather than the affected call. The issue keeps the
 * `invalid_format` regex shape an advertised `.regex` raises, so input issue
 * projection still reports `message`.
 */
export const rejectUnpairedSurrogates = <Schema extends z.ZodString>(
  schema: Schema,
  message: string,
): Schema =>
  schema.superRefine((value, context) => {
    if (hasUnpairedSurrogate(value))
      context.addIssue({
        code: "invalid_format",
        format: "regex",
        message,
        input: value,
      });
  });

export const isPaddedBase64 = (value: string): boolean =>
  value.length % 4 === 0 &&
  !INVALID_BASE64_CHARACTER_PATTERN.test(value) &&
  !INVALID_BASE64_PADDING_PATTERN.test(value);

export const isCanonicalBase64 = (value: string): boolean =>
  isPaddedBase64(value) &&
  !INVALID_CANONICAL_BASE64_PAD_BITS_PATTERN.test(value);

export const canonicalBase64Schema = declaredByPatterns(
  z.string(),
  isCanonicalBase64,
  {
    matches: [BASE64_QUARTET_LENGTH_PATTERN],
    excludes: [
      INVALID_BASE64_CHARACTER_PATTERN,
      INVALID_BASE64_PADDING_PATTERN,
      INVALID_CANONICAL_BASE64_PAD_BITS_PATTERN,
    ],
    relation: "exact",
  },
  { message: "Expected canonical padded base64", abort: true },
);
