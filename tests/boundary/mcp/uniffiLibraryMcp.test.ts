import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect } from "vitest";
import { toolContract } from "../../../src/contracts/toolContracts.js";
import { uniffiLibrarySchema } from "../../../src/domain/native/uniffiLibrary.js";
import { createServer } from "../../../src/server/createServer.js";
import { createTestBinarySession } from "../../fixtures/binarySession.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { engineLibrary } from "../../fixtures/uniffiLibrary.js";
import { mcpTest } from "../../support/mcp/mcpFixture.js";
import { testDeliveryEnvironment } from "../../support/completeEvidenceByDefault.js";

const completeEvidenceSchema = toolContract(
  "inspect_uniffi_library",
).outputSchema.safeExtend({ normalized_result: uniffiLibrarySchema });

mcpTest(
  "advertises inspect_uniffi_library and recovers the interface",
  async ({ mcp }) => {
    const session = createTestBinarySession(() => {
      throw new Error("UniFFI inspection must not start a deep provider");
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
        (tool) => tool.name === "inspect_uniffi_library",
      );
      expect(advertised?.annotations).toMatchObject({
        readOnlyHint: false,
        idempotentHint: true,
      });
      const path = join(
        await createTestTempDirectory("rea-uniffi-mcp-"),
        "engine.dll",
      );
      await writeFile(path, engineLibrary());
      const response = await client.callTool({
        name: "inspect_uniffi_library",
        arguments: { path },
      });
      expect(response.isError, JSON.stringify(response.content)).not.toBe(true);
      const report = completeEvidenceSchema.parse(
        response.structuredContent,
      ).normalized_result;
      expect(report.namespaces).toMatchObject([
        {
          name: "engine",
          contract_version: 26,
          functions: [{ name: "version", checksum: 0x422e }],
          objects: [
            {
              name: "engine",
              constructors: [{ name: "new", checksum: null }],
              methods: [{ name: "search", checksum: 7 }],
              free: true,
            },
          ],
        },
      ]);
    } finally {
      await session.close();
    }
  },
);
