import { z } from "zod";
import { declaredByPatterns } from "../schemaConstraints.js";

const serialPattern = /^[^\x00\s"']+(?: +[^\x00\s"']+)*$/u;
export const adbSerialSchema = declaredByPatterns(
  z
    .string()
    .min(1)
    .max(256)
    .describe(
      "Exact ADB device serial; quotes, NUL, and whitespace other than inner spaces are rejected.",
    ),

  serialPattern,
  {
    matches: [/^[^\x00\t\n\r\f\v "']+(?: +[^\x00\t\n\r\f\v "']+)*$/u],
    relation: "wider",
  },
  {
    message:
      "Device serial cannot contain quotes, or whitespace other than inner spaces",
  },
);

export const adbPackageNameSchema = z
  .string()
  .min(1)
  .max(256)
  .regex(
    /^[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z][A-Za-z0-9_]*)*$/u,
    "Package name must be dot-separated Java identifiers",
  );

export const adbClientIdentitySchema = z.strictObject({
  binary_path: z.string().min(1),
  path_source: z.enum(["environment", "path"]),
  version: z.string().min(1).nullable(),
  installed_path: z.string().min(1).nullable(),
});
