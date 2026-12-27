import assert from "node:assert/strict";
import { z } from "zod";
import { DISCOVER_TOOLS } from "../../dist/contracts/catalog/catalogDiscovery.js";
import { TOOL_CONTRACTS } from "../../dist/contracts/toolContracts.js";
import { advertisedOutputJsonSchema } from "../../dist/contracts/toolSchemaMetadata.js";

export const canonicalOutputSchema = (name) => {
  if (name === DISCOVER_TOOLS.name)
    return z.toJSONSchema(DISCOVER_TOOLS.outputSchema, { io: "output" });
  const contract = TOOL_CONTRACTS.find((candidate) => candidate.name === name);
  if (contract === undefined) throw new Error(`No tool contract named ${name}`);
  return advertisedOutputJsonSchema(contract);
};

export const assertCanonicalOutput = (ajv, tool, response) => {
  assert.ok(
    ajv.validate(canonicalOutputSchema(tool.name), response.structuredContent),
    JSON.stringify(ajv.errors),
  );
};

export const withCanonicalOutputSchema = (tool) => ({
  ...tool,
  outputSchema: canonicalOutputSchema(tool.name),
});
