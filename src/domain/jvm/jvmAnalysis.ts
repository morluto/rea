import { z } from "zod";
import { localPathStringSchema } from "../localPath.js";
import { rejectUnpairedSurrogates } from "../stringPatterns.js";
import { digestSchema } from "../digests.js";

export const VINEFLOWER_DIAGNOSTIC_BYTES = 4 * 1024 * 1024;
export const VINEFLOWER_MAX_DIAGNOSTIC_BYTES = 64 * 1024 * 1024;

const vineflowerProducerLimitsSchema = z
  .strictObject({
    diagnostic_bytes: z
      .int()
      .positive()
      .max(VINEFLOWER_MAX_DIAGNOSTIC_BYTES)
      .optional(),
  })
  .optional()
  .describe(
    "Per-call decompilation budget. diagnostic_bytes bounds the stdout and stderr retained from the Vineflower decompilation command (default 4 MiB, maximum 64 MiB); generated sources are published separately and are not charged. The version probe keeps its own allowance.",
  );

export const jvmInputSchemas = {
  inspect_jvm_decompiler: z.strictObject({}),
  decompile_jvm_artifact: z.strictObject({
    path: localPathStringSchema.describe(
      "Absolute path to a regular .class, .jar, or .zip file; never executed",
    ),
    output_directory: localPathStringSchema.describe(
      "Absolute, absent destination with an existing parent; never overwritten",
    ),
    classpath: z
      .array(localPathStringSchema)
      .default([])
      .describe(
        "Explicit regular JAR or class files used only to resolve dependencies",
      ),
    class_prefix: rejectUnpairedSurrogates(
      z
        .string()
        .min(1)
        .regex(
          /^[^.\x00\x2f\\\s][^.\x00\\\s]*$/u,
          "Use a JVM slash-name prefix, for example org/example/Widget",
        ),
      "JVM class prefixes must be well-formed Unicode.",
    )
      .describe(
        "JVM slash-name prefix such as org/example/Widget. Omit the leading slash. Dots, backslashes, NUL and whitespace are invalid.",
      )
      .optional(),
    producer_limits: vineflowerProducerLimitsSchema,
  }),
} as const;

export type JvmOperation = keyof typeof jvmInputSchemas;
export type JvmRequest = {
  [Name in JvmOperation]: {
    operation: Name;
    input: z.infer<(typeof jvmInputSchemas)[Name]>;
  };
}[JvmOperation];
export const jvmRequestSchema = z.discriminatedUnion("operation", [
  z.strictObject({
    operation: z.literal("inspect_jvm_decompiler"),
    input: jvmInputSchemas.inspect_jvm_decompiler,
  }),
  z.strictObject({
    operation: z.literal("decompile_jvm_artifact"),
    input: jvmInputSchemas.decompile_jvm_artifact,
  }),
]);
const client = z.strictObject({
  command: z.string().min(1),
  command_source: z.enum(["environment", "path"]),
  version: z.string().min(1),
});
const file = z.strictObject({
  path: localPathStringSchema,
  sha256: digestSchema,
  bytes: z.number().int().nonnegative(),
});

export const jvmResultSchemas = {
  inspect_jvm_decompiler: z.strictObject({ client }),
  decompile_jvm_artifact: z.strictObject({
    client,
    target: file,
    dependencies: z.array(file),
    class_prefix: z.string().nullable(),
    sources: z.array(file.extend({ relative_path: z.string().min(1) })),
    manifest: file,
    diagnostics: z.strictObject({
      stdout: z.string(),
      stderr: z.string(),
      exit_code: z.number().int(),
      truncated: z.boolean(),
    }),
    source_inventory_complete: z
      .boolean()
      .describe(
        "All emitted Java source files were inventoried; not a claim that all input classes or methods were decompiled",
      ),
    source_confidence: z.literal("inferred"),
    compilation_status: z.literal("not_attempted"),
    runtime_equivalence: z.literal("unknown"),
    limitations: z.array(z.string()),
  }),
} as const;
export type JvmDecompilationInput = z.infer<
  typeof jvmInputSchemas.decompile_jvm_artifact
>;
export type JvmDecompilationResult = z.infer<
  typeof jvmResultSchemas.decompile_jvm_artifact
>;
