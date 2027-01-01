import { z } from "zod";

export const SHA256_PATTERN = /^[a-f0-9]{64}$/u;

export const digestSchema = z.string().regex(SHA256_PATTERN);

export const prefixedDigestSchema = (prefix: string): z.ZodString =>
  z
    .string()
    .regex(
      new RegExp(`^${prefix}_[a-f0-9]{64}$`, "u"),
      `Expected a ${prefix}_ prefixed lowercase sha256 digest`,
    );

export const isDigest = (value: unknown): value is string =>
  typeof value === "string" && SHA256_PATTERN.test(value);
