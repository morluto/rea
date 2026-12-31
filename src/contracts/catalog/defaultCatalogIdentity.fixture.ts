import type { CatalogIdentitySnapshot } from "./recordedCatalogDigests.js";

export const loadDefaultCatalogIdentity =
  async (): Promise<CatalogIdentitySnapshot> => ({
    counts: { cli_commands: 1, mcp_tools: 2, mcp_prompts: 3 },
    digests: {
      tools_sha256: "a".repeat(64),
      prompts_sha256: "b".repeat(64),
      combined_sha256: "c".repeat(64),
    },
  });
