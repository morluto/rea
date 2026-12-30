import { expect, it } from "vitest";

import { toolContract } from "./toolContracts.js";
import { advertisedInputJsonSchema } from "./toolSchemaMetadata.js";

it("tells MCP callers how to pass a guidance search next_cursor back as cursor", () => {
  const contract = toolContract("search_guidance");
  expect(contract.description).toContain(
    "Pass next_cursor as cursor with the same query to continue; stop when it is absent.",
  );
  const schema = advertisedInputJsonSchema(contract) as {
    readonly properties?: {
      readonly cursor?: { readonly description?: string };
    };
  };
  expect(schema.properties?.cursor?.description).toContain(
    "next_cursor from an earlier matches page for the same query",
  );
});
