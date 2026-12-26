import { schemaSubschemas } from "../contracts/jsonSchemaKeywords.js";
import { isRecord } from "../kernel/isRecord.js";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { Ajv2020 } from "ajv/dist/2020.js";
import type { AnySchema } from "ajv";
import { createRequire } from "node:module";
import { expect, it } from "vitest";

import { toolContract } from "../contracts/toolContracts.js";
import { projectPortablePattern } from "../contracts/portablePattern.js";
import { toolOutputSchemaWithMetadata } from "../contracts/toolSchemaMetadata.js";
import { javaScriptRouteCandidateSchema } from "../domain/javascript/javascriptRouteFacts.js";
import { javaScriptInventoryRouteSchema } from "../domain/javascript/javascriptRouteInventory.js";
import { RequestTrackingMcpServer } from "./RequestTrackingMcpServer.js";

it("advertises JavaScript route outputs with standard JSON Schema path constraints", async () => {
  const server = new RequestTrackingMcpServer({
    name: "route-schema",
    version: "1",
  });
  const contract = toolContract("analyze_javascript_application");
  server.registerTool(
    contract.name,
    {
      outputSchema: toolOutputSchemaWithMetadata(contract),
    },
    () => ({ content: [] }),
  );
  const client = new Client({ name: "route-schema-client", version: "1" });
  const [clientTransport, serverTransport] =
    InMemoryTransport.createLinkedPair();
  try {
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    const advertised = (await client.listTools()).tools.find(
      (tool) => tool.name === contract.name,
    )?.outputSchema;
    expect(advertised).toBeDefined();
    if (advertised === undefined)
      throw new Error("Missing advertised route schema");
    const ajv = new Ajv2020({
      strictSchema: true,
      strictTypes: false,
      code: { optimize: false },
    });
    const require = createRequire(import.meta.url);
    const addFormats: unknown = require("ajv-formats");
    if (typeof addFormats !== "function")
      throw new Error("Pinned AJV formats plugin is unavailable");
    addFormats(ajv);
    ajv.compile(advertised as AnySchema);
    expect(projectPortablePattern("^\\/").kind).toBe("exact");
    const paths: Record<string, unknown>[] = [];
    const visit = (schema: unknown): void => {
      if (!isRecord(schema)) return;
      const properties = schema["properties"];
      if (isRecord(properties) && "primary_occurrence_id" in properties) {
        const path = properties["path"];
        if (!isRecord(path)) throw new Error("Missing route path schema");
        paths.push(path);
      }
      schemaSubschemas(schema, { includeDefinitions: true }).forEach(visit);
    };
    visit(advertised);
    expect(paths.length).toBeGreaterThan(0);
    const validators = paths.map((path) =>
      ajv.compile({ $defs: advertised["$defs"], ...path }),
    );
    for (const [valid, samples] of [
      [true, ["/", "/users", "/users\nsettings", "/\r\n"]],
      [false, ["", "users", "\n/users", "https://example.test/"]],
    ] as const) {
      for (const path of samples) {
        for (const validate of validators)
          expect(validate(path), path).toBe(valid);
        for (const schema of [
          javaScriptRouteCandidateSchema,
          javaScriptInventoryRouteSchema,
        ])
          expect(schema.shape.path.safeParse(path).success, path).toBe(valid);
      }
    }
  } finally {
    await client.close();
    await server.close();
  }
});
