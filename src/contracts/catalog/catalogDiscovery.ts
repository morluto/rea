import { z } from "zod";
import type { createCatalogIdentity } from "./catalogIdentity.js";
import { sha256Hex } from "../../kernel/sha256Hex.js";

export const HOT_TOOL_NAMES: ReadonlySet<string> = new Set([
  "binary_session",
  "open_binary",
  "close_binary",
  "get_evidence_bundle",
]);

const MAX_DISCOVERY_TOOLS = 20;
const DEFAULT_DISCOVERY_PAGE_SIZE = 3;
const pageSize = z
  .int()
  .min(1)
  .max(MAX_DISCOVERY_TOOLS)
  .default(DEFAULT_DISCOVERY_PAGE_SIZE);
const inputSchema = z
  .strictObject({
    query: z
      .string()
      .trim()
      .optional()
      .describe(
        "Case-insensitive words matched against tool names and descriptions, ranked by matched words (tools matching all words rank first). Omit to browse.",
      ),
    names: z
      .array(z.string().min(1))
      .min(1)
      .max(MAX_DISCOVERY_TOOLS)
      .optional()
      .describe(
        `At most ${MAX_DISCOVERY_TOOLS} exact tool names to load instead of searching.`,
      ),
    load: z.boolean().default(true),
    offset: z.int().min(0).default(0),
    limit: pageSize.describe(
      `Search page size 1..${MAX_DISCOVERY_TOOLS} (default ${DEFAULT_DISCOVERY_PAGE_SIZE}); does not apply to exact names.`,
    ),
  })
  .refine(
    (input) =>
      input.names === undefined ||
      (input.query === undefined && input.offset === 0),
    {
      message: "Use names alone, or query with offset/limit.",
    },
  );
const outputSchema = z.strictObject({
  profile: z.literal("hot-cold"),
  inventory_count: z.int().nonnegative(),
  loaded_count: z.int().nonnegative(),
  total_matches: z.int().nonnegative(),
  next_offset: z.int().nonnegative().nullable(),
  tools: z.array(
    z.strictObject({
      name: z.string(),
      description: z
        .string()
        .describe(
          "Complete advertised tool description for exact-name lookups. Keyword searches return an abbreviated description.",
        ),
      input_schema: z
        .record(z.string(), z.unknown())
        .optional()
        .describe("The advertised input schema when load is true."),
    }),
  ),
  next_step: z.string(),
});

export const DISCOVERY_REFRESH_GUIDANCE =
  "If your client caches the tool list, refresh tools/list after discovery or reconnect with REA_MCP_TOOL_CATALOG_PROFILE=full.";

export const DISCOVER_TOOLS = {
  name: "discover_tools",
  description: `Find and load REA tools on demand. Search by task keywords (for example javascript, sqlite, strings, imports), or supply exact names. Searches load the matching page by default. Set load=false to preview names and descriptions, then load chosen names. Loaded tools remain available for this connection. This only changes catalog visibility; it does not run analysis or grant execution authority. ${DISCOVERY_REFRESH_GUIDANCE}`,
  inputSchema,
  outputSchema,
  annotations: {
    readOnlyHint: true,
    idempotentHint: true,
    openWorldHint: false,
  },
} as const;

export type CatalogIdentity = ReturnType<typeof createCatalogIdentity>;
const digest = (value: unknown): string => sha256Hex(JSON.stringify(value));

export const progressiveCatalogIdentity = (
  base: CatalogIdentity,
): CatalogIdentity => {
  const policy = {
    profile: "hot-cold",
    hot: [...HOT_TOOL_NAMES],
    tool: {
      ...DISCOVER_TOOLS,
      inputSchema: z.toJSONSchema(inputSchema, { io: "input" }),
      outputSchema: z.toJSONSchema(outputSchema),
    },
  };
  const tools_sha256 = digest({ base: base.digests.tools_sha256, policy });
  return {
    counts: { ...base.counts, mcp_tools: base.counts.mcp_tools + 1 },
    digests: {
      tools_sha256,
      prompts_sha256: base.digests.prompts_sha256,
      combined_sha256: digest({
        base: base.digests.combined_sha256,
        tools_sha256,
      }),
    },
  };
};
