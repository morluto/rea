import { createHash } from "node:crypto";
import type { Client } from "@modelcontextprotocol/client";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it, vi } from "vitest";

import * as json from "../../../src/application/Utf8JsonInput.js";
import * as reader from "../../../src/application/apiContract/ApiContractRead.js";
import * as yaml from "../../../src/application/apiContract/OpenApiYamlDocument.js";
import {
  apiContractSchema,
  type ApiContractArtifact,
} from "../../../src/domain/apiContract/apiContract.js";
import { graphqlContractSchema } from "../../../src/domain/apiContract/graphqlContract.js";
import { parseEvidence } from "../../../src/domain/evidence.js";
import * as utf8 from "../../../src/domain/strictUtf8.js";
import { ToolResultDelivery } from "../../../src/server/ToolResultDelivery.js";
import { createApplicationMcpHarness } from "../../fixtures/applicationMcpHarness.js";
import {
  parseCancelledMcpDelivery,
  retainedEvidenceDetailsSchema,
} from "../../fixtures/mcpToolError.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { phaseArrival, settledCause } from "../../support/lifecycleHarness.js";
import { observeToolCall } from "../../support/mcpToolCallObserver.js";

const snapshotOf = (path: string, text: string): ApiContractArtifact => ({
  path,
  bytes: Buffer.byteLength(text),
  sha256: createHash("sha256").update(text).digest("hex"),
});

const cancelAfterSnapshot = async (
  client: Client,
  request: Parameters<Client["callTool"]>[0],
  artifact: ApiContractArtifact,
) => {
  const controller = new AbortController();
  const reason = new Error("cancel at verified API contract snapshot");
  const observed = observeToolCall(request.name, { kind: "none" });
  const read = reader.readApiContract;
  let completed = 0;
  const snapshot = vi
    .spyOn(reader, "readApiContract")
    .mockImplementation(async (...args) => {
      const loaded = await read(...args);
      if (args[0].path === artifact.path) {
        if (!loaded.ok) throw loaded.error;
        expect(loaded.value.artifact).toEqual(artifact);
        completed++;
        setImmediate(() => controller.abort(reason));
      }
      return loaded;
    });
  const delivery = vi.spyOn(
    ToolResultDelivery.prototype,
    "toPartialErrorToolResult",
  );
  try {
    await expect(
      client.callTool(request, { signal: controller.signal }),
    ).rejects.toMatchObject({
      code: "REQUEST_TIMEOUT",
      message: expect.stringContaining(reason.message),
    });
    const serverSide = new Promise<never>(() => undefined);
    await observed.cancelled(serverSide, "API contract snapshot cancellation");
    await observed.settled(serverSide, "cancelled API contract call");
    expect(completed).toBe(1);
    expect(observed.replies).toEqual([]);
    expect(delivery).toHaveBeenCalledTimes(1);
    const [prepared] = delivery.mock.results;
    if (prepared?.type !== "return")
      throw new Error("Expected cancellation delivery");
    const error = parseCancelledMcpDelivery(await prepared.value);
    await expect(client.ping()).resolves.toEqual({});
    return error;
  } finally {
    controller.abort();
    observed.restore();
    snapshot.mockRestore();
    delivery.mockRestore();
  }
};

it.each([
  [
    "openapi-json",
    JSON.stringify({
      openapi: "3.1.0",
      info: { title: "Items", version: "1" },
      paths: { "/items": { get: { operationId: "listItems" } } },
    }),
  ],
  [
    "openapi-yaml",
    [
      "openapi: 3.1.0",
      "info: { title: Items, version: '1' }",
      "paths: { /items: { get: { operationId: listItems } } }",
    ].join("\n"),
  ],
] as const)(
  "cancels %s after verifying the file and before decoding it",
  async (format, text) => {
    const root = await createTestTempDirectory("rea-api-contract-mcp-");
    const path = join(
      root,
      format === "openapi-json" ? "contract.json" : "contract.yaml",
    );
    await writeFile(path, text);
    const artifact = snapshotOf(path, text);
    const { client } = await createApplicationMcpHarness();
    const request = {
      name: "inspect_api_contract",
      arguments: { path, format, detail: "complete" },
    };
    const decoder =
      format === "openapi-json"
        ? vi.spyOn(json, "parseUtf8Json")
        : vi.spyOn(yaml, "decodeOpenApiYamlSteps");
    try {
      const error = await cancelAfterSnapshot(client, request, artifact);
      expect(error.details?.partial_observation).toEqual({
        kind: "file-snapshot-hash",
        ...artifact,
      });
      expect(decoder).not.toHaveBeenCalled();

      const retried = await client.callTool(request);
      expect(retried.isError).not.toBe(true);
      expect(
        apiContractSchema.parse(
          parseEvidence(retried.structuredContent).normalized_result,
        ),
      ).toMatchObject({
        artifact,
        format,
        operations: [
          { path: "/items", method: "GET", declared_id: "listItems" },
        ],
      });
      expect(decoder).toHaveBeenCalledTimes(1);
      expect(await readFile(path, "utf8")).toBe(text);
    } finally {
      decoder.mockRestore();
    }
  },
);

it("stops validating a large OpenAPI YAML mapping on MCP cancellation", async () => {
  const root = await createTestTempDirectory(
    "rea-api-contract-yaml-cancellation-",
  );
  const path = join(root, "contract.yaml");
  const keyCount = 4096;
  const prefix = "validation-marker-";
  const text = [
    "openapi: 3.1.0",
    "info: { title: Items, version: '1' }",
    "paths: { /items: { get: { operationId: listItems } } }",
    "x-fixture:",
    ...Array.from(
      { length: keyCount },
      (_, index) => `  ${prefix}${index}: ordinary`,
    ),
  ].join("\n");
  await writeFile(path, text);
  const artifact = snapshotOf(path, text);
  const { client, session } = await createApplicationMcpHarness();
  const request = {
    name: "inspect_api_contract",
    arguments: { path, format: "openapi-yaml", detail: "complete" },
  };
  const controller = new AbortController();
  const reason = new Error("cancel during OpenAPI YAML mapping validation");
  const queued = phaseArrival();
  const observed = observeToolCall(request.name, { kind: "none" });
  const delivery = vi.spyOn(
    ToolResultDelivery.prototype,
    "toPartialErrorToolResult",
  );
  const visited = new Set<string>();
  const has = Set.prototype.has;
  const scan = vi.spyOn(Set.prototype, "has").mockImplementation(function (
    this: Set<unknown>,
    value: unknown,
  ) {
    if (typeof value === "string" && value.startsWith(prefix)) {
      if (visited.size === 0) {
        setImmediate(() => controller.abort(reason));
        queued.arrive();
      }
      visited.add(value);
    }
    return has.call(this, value);
  });
  try {
    const pending = settledCause(
      client.callTool(request, { signal: controller.signal }),
    );
    await queued.reached(pending, "OpenAPI YAML mapping validation");
    expect(await pending).toMatchObject({
      code: "REQUEST_TIMEOUT",
      message: expect.stringContaining(reason.message),
    });
    await observed.settled(
      new Promise<never>(() => undefined),
      "cancelled OpenAPI YAML validation",
    );
    scan.mockRestore();
    expect.soft(visited.size).toBeLessThan(keyCount);
    expect(observed.replies).toEqual([]);
    expect(session.immutableEvidenceBundle().records).toEqual([]);
    const [prepared] = delivery.mock.results;
    if (prepared?.type !== "return")
      throw new Error("Expected cancellation delivery");
    const error = parseCancelledMcpDelivery(await prepared.value);
    expect(error.details?.partial_observation).toEqual({
      kind: "file-snapshot-hash",
      ...artifact,
    });
    await expect(client.ping()).resolves.toEqual({});

    const retry = await client.callTool(request);
    expect(retry.isError).not.toBe(true);
    expect(
      apiContractSchema.parse(
        parseEvidence(retry.structuredContent).normalized_result,
      ),
    ).toMatchObject({
      artifact,
      format: "openapi-yaml",
      operations: [{ path: "/items", method: "GET", declared_id: "listItems" }],
    });
    expect(await readFile(path, "utf8")).toBe(text);
  } finally {
    controller.abort();
    scan.mockRestore();
    observed.restore();
    delivery.mockRestore();
  }
});

it.each(["schema", "operations"] as const)(
  "cancels a verified GraphQL %s snapshot before decoding it",
  async (document) => {
    const root = await createTestTempDirectory("rea-graphql-contract-mcp-");
    const path = join(root, "schema.graphql");
    const operations_path = join(root, "operations.graphql");
    const schema = "type Query { item: String }";
    const operations = "query Items { item }";
    await Promise.all([
      writeFile(path, schema),
      writeFile(operations_path, operations),
    ]);
    const artifact = snapshotOf(path, schema);
    const operationsArtifact = snapshotOf(operations_path, operations);
    const selected = document === "schema" ? artifact : operationsArtifact;
    const text = document === "schema" ? schema : operations;
    const { client, session } = await createApplicationMcpHarness();
    const request = {
      name: "inspect_api_contract",
      arguments: {
        path,
        operations_path,
        format: "graphql-sdl",
        detail: "complete",
      },
    };
    const decoder = vi.spyOn(utf8, "decodeStrictUtf8");
    try {
      const error = await cancelAfterSnapshot(client, request, selected);
      expect(decoder).not.toHaveBeenCalledWith(Buffer.from(text), "preserve");
      const { partial_observation } = retainedEvidenceDetailsSchema.parse(
        error.details,
      );
      const partial = parseEvidence(
        session.evidenceById(partial_observation.evidence_id),
      );
      expect(
        graphqlContractSchema.parse(partial.normalized_result),
      ).toMatchObject({
        artifact,
        operations_artifact: document === "schema" ? null : operationsArtifact,
        fields: [],
        references: [],
        source_coverage: {
          status: "partial",
          schema_declarations: "unavailable",
        },
      });

      const retried = await client.callTool(request);
      expect(retried.isError).not.toBe(true);
      expect(
        graphqlContractSchema.parse(
          parseEvidence(retried.structuredContent).normalized_result,
        ),
      ).toMatchObject({
        artifact,
        operations_artifact: operationsArtifact,
        fields: [{ name: "item" }],
        references: [{ response_key: "item" }],
        source_coverage: { status: "complete-within-scope" },
      });
      expect(decoder).toHaveBeenCalledWith(Buffer.from(text), "preserve");
      expect(await readFile(selected.path, "utf8")).toBe(text);
    } finally {
      decoder.mockRestore();
    }
  },
);
