import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

export const selectedOutputContracts = async (repo) => {
  const helper = join(repo, "scripts/lib/canonical-output-schema.mjs");
  if (existsSync(helper)) {
    const { withCanonicalOutputSchema } = await import(
      pathToFileURL(helper).href
    );
    return { environment: {}, withCanonicalOutputSchema };
  }
  return {
    environment: { REA_MCP_OUTPUT_SCHEMA_PROFILE: "full" },
    withCanonicalOutputSchema: (tool) => {
      assert.ok(tool.outputSchema, `${tool.name} lists no output schema`);
      return tool;
    },
  };
};
