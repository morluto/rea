import { z } from "zod";

import { DISCOVER_TOOLS } from "../../src/contracts/catalog/catalogDiscovery.js";
import { TOOL_CONTRACTS } from "../../src/contracts/toolContracts.js";
import {
  advertisedInputJsonSchema,
  advertisedOutputJsonSchema,
} from "../../src/contracts/toolSchemaMetadata.js";

const contractNamed = (name: string) => {
  const contract = TOOL_CONTRACTS.find((candidate) => candidate.name === name);
  if (contract === undefined) throw new Error(`No tool contract named ${name}`);
  return contract;
};

export const canonicalOutputSchema = (name: string): Record<string, unknown> =>
  name === DISCOVER_TOOLS.name
    ? z.toJSONSchema(DISCOVER_TOOLS.outputSchema, { io: "output" })
    : advertisedOutputJsonSchema(contractNamed(name));

export const canonicalInputSchema = (name: string): Record<string, unknown> =>
  advertisedInputJsonSchema(contractNamed(name));

export const withCanonicalOutputSchema = <
  Tool extends { readonly name: string },
>(
  tool: Tool,
): Tool & { outputSchema: Record<string, unknown> } => ({
  ...tool,
  outputSchema: canonicalOutputSchema(tool.name),
});
