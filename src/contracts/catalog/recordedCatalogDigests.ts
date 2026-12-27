import type { ToolFamilyId } from "../toolFamilyIds.js";
import type { McpOutputSchemaProfile } from "../mcpSchemaPresentation.js";

export type CatalogDigests = {
  readonly tools_sha256: string;
  readonly prompts_sha256: string;
  readonly combined_sha256: string;
};

export type CatalogDigestProfiles = Readonly<
  Record<McpOutputSchemaProfile, CatalogDigests>
>;

export type CatalogCounts = {
  readonly cli_commands: number;
  readonly mcp_tools: number;
  readonly mcp_prompts: number;
};

export type CatalogIdentitySnapshot = {
  readonly counts: CatalogCounts;
  readonly digests: CatalogDigests;
};

export const RECORDED_CATALOG_DIGEST_PROFILES:
  | CatalogDigestProfiles
  | undefined = undefined;

export const RECORDED_TOOL_PACK_DIGESTS:
  | readonly {
      readonly families: readonly ToolFamilyId[];
      readonly profiles: CatalogDigestProfiles;
    }[]
  | undefined = undefined;

export const RECORDED_DEFAULT_CATALOG_IDENTITY:
  | CatalogIdentitySnapshot
  | undefined = undefined;
