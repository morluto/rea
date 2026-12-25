import { ADVERTISED_INPUT_SCHEMA_MAX_BYTES } from "./advertisedDialect.js";
import type {
  AdvertisedToolPresentation,
  RecordedOutputAdvertisement,
} from "./advertisedTool.js";
import type { CompactInputSchemaPresentation } from "./compactInputSchema.js";

export const COMPACT_INPUT_SCHEMA_BUDGET_BYTES =
  ADVERTISED_INPUT_SCHEMA_MAX_BYTES;

export const COMPACT_INPUT_SCHEMA_PRESENTATION: CompactInputSchemaPresentation =
  Object.freeze({ budgetBytes: COMPACT_INPUT_SCHEMA_BUDGET_BYTES });

export const COMPACT_OUTPUT_SCHEMA_BUDGET_BYTES = 4 * 1024;

export const MCP_OUTPUT_SCHEMA_PROFILES = ["off", "compact"] as const;

export type McpOutputSchemaProfile =
  (typeof MCP_OUTPUT_SCHEMA_PROFILES)[number];

export const resolveMcpOutputSchemaProfile = (
  profile: McpOutputSchemaProfile | undefined,
): McpOutputSchemaProfile => profile ?? "off";

export const COMPACT_OUTPUT_SCHEMA_PRESENTATION: {
  readonly budgetBytes: number;
} = Object.freeze({ budgetBytes: COMPACT_OUTPUT_SCHEMA_BUDGET_BYTES });

export const advertisedToolPresentation = (
  outputSchemaProfile: McpOutputSchemaProfile | "recorded",
  input: CompactInputSchemaPresentation = COMPACT_INPUT_SCHEMA_PRESENTATION,
  recordedTools?: ReadonlySet<string>,
): AdvertisedToolPresentation => ({
  input: { budgetBytes: input.budgetBytes },
  output: advertisedOutputPresentation(outputSchemaProfile, recordedTools),
});

const advertisedOutputPresentation = (
  outputSchemaProfile: McpOutputSchemaProfile | "recorded",
  recordedTools: ReadonlySet<string> | undefined,
): AdvertisedToolPresentation["output"] => {
  if (outputSchemaProfile === "compact")
    return COMPACT_OUTPUT_SCHEMA_PRESENTATION;
  if (outputSchemaProfile !== "recorded") return undefined;
  const recorded: RecordedOutputAdvertisement = {
    recordedTools: recordedTools ?? new Set<string>(),
    live: COMPACT_OUTPUT_SCHEMA_PRESENTATION,
  };
  return recorded;
};
