import { timerDurationMsSchema } from "../analysisResourceLimits.js";
import {
  wasmInterfaceSchema,
  wasmInterfaceByteBudgetSchema,
} from "./wasmInterface.js";
import { z } from "zod";
import { knownCoverageStatusSchema } from "../coverage.js";
import { constants as bufferConstants } from "node:buffer";

import { absoluteLocalPathStringSchema } from "../localPath.js";
import { sha256Hex } from "../../kernel/sha256Hex.js";
export const WASM_TOOLS_VERSION = "1.264.0";
export const WASM_TOOLS_ACCEPTED_RANGE = `>=${WASM_TOOLS_VERSION} <2.0.0`;
export const WASM_TOOLS_RELEASE_LINE = `wasm-tools ${WASM_TOOLS_ACCEPTED_RANGE} (verified with ${WASM_TOOLS_VERSION})`;
export const WASM_TOOLS_SOURCE_COMMIT =
  "9929c14cfcaf56a0024eb43f7e41495bcda14cbc";
export const WASM_TOOLS_SOURCE =
  "https://github.com/bytecodealliance/wasm-tools";
export const WASM_TOOLS_FEATURES = "all,-component-model";
export const WASM_TOOLS_COMMAND_ARGUMENTS = [
  [
    "validate",
    "--features",
    WASM_TOOLS_FEATURES,
    "--color",
    "never",
    "module.wasm",
  ],
  [
    "validate",
    "--features",
    WASM_TOOLS_FEATURES,
    "--validate-custom",
    "--color",
    "never",
    "module.wasm",
  ],
  ["objdump", "--color", "never", "module.wasm"],
  [
    "print",
    "--features",
    WASM_TOOLS_FEATURES,
    "--color",
    "never",
    "module.wasm",
  ],
  [
    "print",
    "--features",
    WASM_TOOLS_FEATURES,
    "--skeleton",
    "--color",
    "never",
    "module.wasm",
  ],
] as const;
const WASM_TOOLS_MINIMUM_MINOR = Number(WASM_TOOLS_VERSION.split(".")[1]);
const wasmToolsReleaseBanner = z
  .string()
  .regex(/^1\.\d+\.\d+$/u)
  .refine(
    (release) => Number(release.split(".")[1]) >= WASM_TOOLS_MINIMUM_MINOR,
    {
      message: `Expected one admitted wasm-tools release (^1.${String(WASM_TOOLS_MINIMUM_MINOR)}.0)`,
    },
  );

const HISTORICAL_WABT_VERSION = "1.0.42";
const HISTORICAL_WABT_SOURCE_COMMIT =
  "ff0ef7e0009402740c805a9744c09b05be063e48";
const HISTORICAL_WABT_MINIMUM_PATCH = Number(
  HISTORICAL_WABT_VERSION.split(".")[2],
);
const historicalWabtReleaseBanner = z
  .string()
  .regex(/^1\.0\.\d+$/u)
  .refine(
    (release) => Number(release.split(".")[2]) >= HISTORICAL_WABT_MINIMUM_PATCH,
    {
      message: `Expected one admitted WABT banner (^1.0.${String(HISTORICAL_WABT_MINIMUM_PATCH)})`,
    },
  );
const HISTORICAL_WABT_TOOLS = [
  "wasm-validate",
  "wasm-objdump",
  "wasm2wat",
] as const;

const digest = z.string().regex(/^[a-f0-9]{64}$/);
const artifact = z.strictObject({
  path: z.string().min(1),
  sha256: digest,
  bytes: z.int().nonnegative(),
});
export const DEFAULT_WASM_COMMAND_TIMEOUT_MS = 30_000;
export const DEFAULT_WASM_ARTIFACT_PATHS = 16;
export const MAX_WASM_ARTIFACT_PATHS = 0xffff_ffff;
export const WASM_RESOURCE_DEFAULTS = {
  inputBytes: 8 * 1024 * 1024,
  toolBytes: 64 * 1024 * 1024,
  outputBytes: 32 * 1024 * 1024,
} as const;
export const WASM_RESOURCE_MAXIMUMS = {
  inputBytes: Math.min(
    bufferConstants.MAX_LENGTH,
    bufferConstants.MAX_STRING_LENGTH,
  ),
  toolBytes: bufferConstants.MAX_LENGTH,
  outputBytes: bufferConstants.MAX_STRING_LENGTH,
} as const;
export interface WasmResourceLimits {
  readonly inputBytes: number;
  readonly toolBytes: number;
  readonly outputBytes: number;
}
const byteBudget = (name: string, defaultValue: number, maximum: number) =>
  z
    .number()
    .int()
    .min(1)
    .max(maximum)
    .exactOptional()
    .describe(
      `${name} in bytes (default ${String(defaultValue)}; maximum ${String(maximum)}, the runtime representation limit). Applies to the next inspection; no restart. Does not raise the other byte budgets, command deadline, client receive budget or available host memory.`,
    );
export const wasmArtifactPathsSchema = (
  pathSchema: z.ZodString = absoluteLocalPathStringSchema,
) => z.array(pathSchema);
export const inspectWasmArtifactInputSchema = z.strictObject({
  path: absoluteLocalPathStringSchema.describe(
    "Absolute selected local WASM artifact path",
  ),
  glue_paths: wasmArtifactPathsSchema().default([]),
  candidate_paths: wasmArtifactPathsSchema().default([]),
  max_artifact_paths: z
    .number()
    .int()
    .min(1)
    .max(MAX_WASM_ARTIFACT_PATHS)
    .exactOptional()
    .describe(
      `Maximum paths in each auxiliary glue/candidate selection (default ${String(DEFAULT_WASM_ARTIFACT_PATHS)}, range 1..${String(MAX_WASM_ARTIFACT_PATHS)}, the runtime Array-length ceiling). Admission occurs before reading files or starting wasm-tools. Applies to the next inspection without restart; byte budgets remain independent.`,
    ),
  max_interface_bytes: wasmInterfaceByteBudgetSchema,
  max_input_bytes: byteBudget(
    "Maximum bytes per selected module, candidate or glue file",
    WASM_RESOURCE_DEFAULTS.inputBytes,
    WASM_RESOURCE_MAXIMUMS.inputBytes,
  ),
  max_tool_bytes: byteBudget(
    "Maximum bytes of the wasm-tools executable",
    WASM_RESOURCE_DEFAULTS.toolBytes,
    WASM_RESOURCE_MAXIMUMS.toolBytes,
  ),
  max_output_bytes: byteBudget(
    "Combined retained stdout/stderr per wasm-tools command",
    WASM_RESOURCE_DEFAULTS.outputBytes,
    WASM_RESOURCE_MAXIMUMS.outputBytes,
  ),
  command_timeout_ms: timerDurationMsSchema
    .exactOptional()
    .describe(
      `Deadline in milliseconds for each wasm-tools version/analysis command (default ${String(DEFAULT_WASM_COMMAND_TIMEOUT_MS)}), not the whole inspection. Allow additional client time for all commands, file checks and cleanup. Does not raise max_input_bytes, max_tool_bytes or max_output_bytes.`,
    ),
});
export const wasmResourceLimits = (
  input: Pick<
    z.output<typeof inspectWasmArtifactInputSchema>,
    "max_input_bytes" | "max_tool_bytes" | "max_output_bytes"
  >,
): WasmResourceLimits => ({
  inputBytes: input.max_input_bytes ?? WASM_RESOURCE_DEFAULTS.inputBytes,
  toolBytes: input.max_tool_bytes ?? WASM_RESOURCE_DEFAULTS.toolBytes,
  outputBytes: input.max_output_bytes ?? WASM_RESOURCE_DEFAULTS.outputBytes,
});
const toolCommand = <Tool extends string>(tool: z.ZodType<Tool>) =>
  z.strictObject({
    tool,
    path: z.string().min(1),
    sha256: digest,
    version_banner: z.string(),
    arguments: z.array(z.string()),
  });
const wasmToolsProfileSchema = z.strictObject({
  source: z.literal(WASM_TOOLS_SOURCE),
  release: wasmToolsReleaseBanner,
  source_commit: z.literal(WASM_TOOLS_SOURCE_COMMIT).nullable(),
  commands: z
    .array(toolCommand(z.literal("wasm-tools")))
    .length(WASM_TOOLS_COMMAND_ARGUMENTS.length),
  timeout_ms: z.int().positive(),
  output_budget_bytes: z.int().positive(),
});
const historicalWabtProfileSchema = z.strictObject({
  source: z.literal("https://github.com/WebAssembly/wabt"),
  release: historicalWabtReleaseBanner,
  source_commit: z.literal(HISTORICAL_WABT_SOURCE_COMMIT).nullable(),
  commands: z
    .array(toolCommand(z.enum(HISTORICAL_WABT_TOOLS)))
    .length(HISTORICAL_WABT_TOOLS.length),
  timeout_ms: z.int().positive(),
  output_budget_bytes: z.int().positive(),
});
export const wasmToolProfileSchema = z.union([
  wasmToolsProfileSchema,
  historicalWabtProfileSchema,
]);
export type WasmToolsProfile = z.infer<typeof wasmToolsProfileSchema>;

const toolProfileIssues = (
  profile: z.infer<typeof wasmToolProfileSchema>,
): { readonly path: (string | number)[]; readonly message: string }[] => {
  const issues: { path: (string | number)[]; message: string }[] = [];
  const historical = profile.source !== WASM_TOOLS_SOURCE;
  const verified = historical ? HISTORICAL_WABT_VERSION : WASM_TOOLS_VERSION;
  if (profile.source_commit !== null && profile.release !== verified)
    issues.push({
      path: ["source_commit"],
      message:
        "The known source revision applies only to its verified release; other releases require an unknown source commit.",
    });
  const first = profile.commands[0];
  const tolerantCustomSections = first?.arguments.includes(
    "--ignore-custom-section-errors",
  );
  for (const [index, command] of profile.commands.entries()) {
    const expected: readonly string[] = historical
      ? command.tool === "wasm-objdump"
        ? ["-h", "-x", "module.wasm"]
        : tolerantCustomSections
          ? ["--enable-all", "--ignore-custom-section-errors", "module.wasm"]
          : ["--enable-all", "module.wasm"]
      : (WASM_TOOLS_COMMAND_ARGUMENTS[index] ?? []);
    const banner = historical
      ? command.version_banner.trim()
      : wasmToolsBannerRelease(command.version_banner);
    const sameExecutable =
      historical ||
      first === undefined ||
      (command.path === first.path &&
        command.sha256 === first.sha256 &&
        command.version_banner === first.version_banner);
    if (
      (historical && command.tool !== HISTORICAL_WABT_TOOLS[index]) ||
      banner !== profile.release ||
      !sameExecutable ||
      JSON.stringify(command.arguments) !== JSON.stringify(expected)
    )
      issues.push({
        path: ["commands", index],
        message: "Unexpected tool command profile.",
      });
  }
  return issues;
};

export const wasmToolsBannerRelease = (banner: string): string | undefined =>
  /^wasm-tools (\S+)(?: \([^\n]*\))?\n?$/u.exec(banner)?.[1];

export const wasmArtifactSchema = z
  .strictObject({
    artifact,
    validation: z.literal("valid"),
    sections: z.array(
      z.strictObject({
        kind: z.string().min(1),
        start: z.int().nonnegative(),
        end: z.int().nonnegative(),
        bytes: z.int().nonnegative(),
        description: z.string(),
      }),
    ),
    interface: wasmInterfaceSchema.exactOptional(),
    imports: z.array(z.string()),
    exports: z.array(z.string()),
    // domain-vocabulary: the state of the WebAssembly name section.
    debug_name_metadata: z
      .enum(["unknown", "not-present", "complete", "uninterpretable"])
      .default("unknown"),
    custom_section_warnings: z
      .array(
        z.strictObject({
          tool: z.enum([...HISTORICAL_WABT_TOOLS, "wasm-tools"]),
          text: z.string().min(1),
        }),
      )
      .nullable()
      .default(null),
    headers: z.string(),
    details: z.string(),
    wat: z.strictObject({
      text: z.string().min(1),
      sha256: digest,
      representation: z.literal("decoded-wat"),
    }),
    tool_profile: wasmToolProfileSchema,
    candidates: z.array(artifact),
    glue: z.array(
      z.strictObject({
        artifact,
        parse_status: z.enum([...knownCoverageStatusSchema.options, "failed"]),
        references: z.array(
          z.strictObject({
            value: z.string(),
            line: z.int().positive(),
            column: z.int().nonnegative(),
            candidate_paths: z.array(z.string()),
            association: z.enum([
              "local-path-candidate",
              "basename-candidates",
              "unresolved",
            ]),
            evidence_kind: z.literal("static-literal"),
          }),
        ),
      }),
    ),
    runtime_execution: z.literal("not-performed"),
    network_fetch: z.literal("not-performed"),
    limitations: z.array(z.string()),
  })
  .superRefine((value, context) => {
    if (sha256Hex(value.wat.text) !== value.wat.sha256)
      context.addIssue({
        code: "custom",
        path: ["wat", "sha256"],
        message: "Decoded WAT digest does not match its UTF-8 text.",
      });
    const selected = value.candidates[0];
    if (
      selected?.path !== value.artifact.path ||
      selected.sha256 !== value.artifact.sha256 ||
      selected.bytes !== value.artifact.bytes
    )
      context.addIssue({
        code: "custom",
        path: ["candidates"],
        message: "Selected candidate does not match artifact identity.",
      });
    for (const issue of toolProfileIssues(value.tool_profile))
      context.addIssue({
        code: "custom",
        path: ["tool_profile", ...issue.path],
        message: issue.message,
      });
    for (const [index, section] of value.sections.entries())
      if (
        section.end > value.artifact.bytes ||
        section.end - section.start !== section.bytes
      )
        context.addIssue({
          code: "custom",
          path: ["sections", index],
          message: "Section range does not match selected artifact bytes.",
        });
  });
export type InspectWasmArtifactInput = z.infer<
  typeof inspectWasmArtifactInputSchema
>;
export type WasmArtifact = z.infer<typeof wasmArtifactSchema>;

export interface WasmArtifactSubject {
  readonly sha256: string;
  readonly format: string;
}
type WasmArtifactFileSubject = WasmArtifactSubject & {
  readonly format: "file";
};

export const wasmArtifactMatchesSubject = (
  artifact: WasmArtifact["artifact"],
  subject: WasmArtifactSubject | null | undefined,
): subject is WasmArtifactFileSubject =>
  subject != null &&
  subject.sha256 === artifact.sha256 &&
  subject.format === "file";
