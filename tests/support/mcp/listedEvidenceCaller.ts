import type { Client } from "@modelcontextprotocol/client";
import { receivedEvidence } from "../../fixtures/mcpClientProjection.js";
import { expect } from "vitest";
import { parseEvidence } from "../../../src/domain/evidence.js";
import { withCanonicalOutputSchema } from "../../fixtures/canonicalOutputSchema.js";

/** Use the advertised schema for raw replies and successful Evidence. */
export const listedEvidenceCaller = async (client: Client) => {
  const definitions = (await client.listTools()).tools;
  const reply = async (name: string, args: Record<string, unknown>) => {
    const definition = definitions.find((tool) => tool.name === name);
    if (definition === undefined) throw new Error(`Missing tool ${name}`);
    return client.callTool(
      { name, arguments: args },
      { toolDefinition: withCanonicalOutputSchema(definition) },
    );
  };
  const call = async (name: string, args: Record<string, unknown>) => {
    const result = await reply(name, args);
    expect(result.isError, JSON.stringify(result.content)).not.toBe(true);
    return parseEvidence(receivedEvidence(result));
  };
  return { call, reply };
};
