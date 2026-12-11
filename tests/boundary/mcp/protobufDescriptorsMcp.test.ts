import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect } from "vitest";
import { toolContract } from "../../../src/contracts/toolContracts.js";
import { protobufDescriptorsSchema } from "../../../src/domain/managed/protobufDescriptors.js";
import { createServer } from "../../../src/server/createServer.js";
import { createTestBinarySession } from "../../fixtures/binarySession.js";
import {
  assembly,
  descriptor,
  splitBase64,
} from "../../fixtures/protobufAssembly.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { mcpTest } from "../../support/mcp/mcpFixture.js";
import { testDeliveryEnvironment } from "../../support/completeEvidenceByDefault.js";

const completeEvidenceSchema = toolContract(
  "recover_protobuf_descriptors",
).outputSchema.safeExtend({ normalized_result: protobufDescriptorsSchema });

mcpTest(
  "advertises recover_protobuf_descriptors and recovers the descriptor",
  async ({ mcp }) => {
    const session = createTestBinarySession(() => {
      throw new Error("Descriptor recovery must not start a deep provider");
    });
    const client = await mcp.connect(
      createServer(
        { kind: "session", session },
        {
          environment: testDeliveryEnvironment(
            process.env,
            "completeEvidenceByDefault",
          ),
        },
      ),
    );
    try {
      const advertised = (await client.listTools()).tools.find(
        (tool) => tool.name === "recover_protobuf_descriptors",
      );
      expect(advertised?.annotations).toMatchObject({
        readOnlyHint: false,
        idempotentHint: true,
      });
      const path = join(
        await createTestTempDirectory("rea-protobuf-mcp-"),
        "Demo.dll",
      );
      await writeFile(path, assembly(splitBase64(descriptor())));
      const response = await client.callTool({
        name: "recover_protobuf_descriptors",
        arguments: { path },
      });
      expect(response.isError, JSON.stringify(response.content)).not.toBe(true);
      const report = completeEvidenceSchema.parse(
        response.structuredContent,
      ).normalized_result;
      expect(report.descriptors).toMatchObject([
        {
          file: "greeter.proto",
          package: "demo",
          services: [{ name: "Greeter", methods: [{ name: "SayHello" }] }],
        },
      ]);
      expect(report.descriptor_set).not.toBeNull();
    } finally {
      await session.close();
    }
  },
);
