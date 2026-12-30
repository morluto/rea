import { isAbsolute, relative, sep } from "node:path";
import { z } from "zod";

import { rejectUnpairedSurrogates } from "./stringPatterns.js";

const NUL_PATH_MESSAGE = "Local filesystem paths cannot contain NUL";
const UNPAIRED_SURROGATE_PATH_MESSAGE =
  "Local filesystem paths must contain well-formed Unicode";

export const nulFreeStringSchema = z
  .string()
  .regex(/^[^\x00]*$/u, NUL_PATH_MESSAGE);

export const localPathStringSchema = rejectUnpairedSurrogates(
  nulFreeStringSchema.min(1),
  UNPAIRED_SURROGATE_PATH_MESSAGE,
);

const URL_REFERENCE_SOURCE = "(?:[Ff][Ii][Ll][Ee]:|[A-Za-z][A-Za-z0-9+.-]+://)";

export const URL_REFERENCE_PATTERN = new RegExp(
  `^${URL_REFERENCE_SOURCE}`,
  "u",
);

export const jsonCallerPathSchema = localPathStringSchema
  .regex(/\S/u, "must be a nonblank local path")
  .regex(
    new RegExp(`^(?!${URL_REFERENCE_SOURCE})`, "u"),
    "must be a local path, not a URL",
  );

export const windowsAbsolutePathPattern = /^(?:[A-Za-z]:)?[\x5C\x2F]/u;

const absoluteNulFreePathPattern = new RegExp(
  `${windowsAbsolutePathPattern.source}[^\\x00]*$`,
  "u",
);

export const absoluteLocalPathStringSchema = rejectUnpairedSurrogates(
  z
    .string()
    .superRefine((value, context) => {
      if (value.includes("\0"))
        context.addIssue({
          code: "invalid_format",
          format: "regex",
          message: NUL_PATH_MESSAGE,
          input: value,
          continue: false,
        });
    })
    .min(1)
    .regex(absoluteNulFreePathPattern, {
      message: "must be an absolute local filesystem path",
      abort: true,
    }),
  UNPAIRED_SURROGATE_PATH_MESSAGE,
).superRefine((value, context) => {
  if (!isAbsolute(value))
    context.addIssue({
      code: "invalid_format",
      format: "regex",
      message: "must be an absolute local filesystem path",
      input: value,
    });
});

export const isPathWithinRoot = (root: string, path: string): boolean => {
  const value = relative(root, path);
  return (
    value === "" ||
    (value !== ".." && !value.startsWith(`..${sep}`) && !isAbsolute(value))
  );
};
