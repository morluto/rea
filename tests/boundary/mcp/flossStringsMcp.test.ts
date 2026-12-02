import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect } from "vitest";

import { contractNamed } from "../../../src/cli/contractCliDescription.js";
import { FLOSS_TOOL_CONTRACTS } from "../../../src/contracts/floss/flossToolContracts.js";
import { flossStringsSchema } from "../../../src/domain/floss/flossStrings.js";
import { createServer } from "../../../src/server/createServer.js";
import { createTestBinarySession } from "../../fixtures/binarySession.js";
import { parseMcpToolError } from "../../fixtures/mcpToolError.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import {
  FLOSS_STUB_SAMPLE,
  flossStubService,
  writeFlossStub,
} from "../../fixtures/floss/flossStub.js";
import { mcpTest, type TestMcp } from "../../support/mcp/mcpFixture.js";

const flossContract = contractNamed(
  FLOSS_TOOL_CONTRACTS,
  "inspect_floss_strings",
);
const completeFlossEvidenceSchema = flossContract.outputSchema.safeExtend({
  normalized_result: flossStringsSchema,
});
const posixTest = mcpTest.skipIf(process.platform === "win32");

const connect = async (mcp: TestMcp, mode: string) => {
  const root = await createTestTempDirectory("rea-floss-mcp-");
  const command = await writeFlossStub(root);
  const sample = join(root, "sample.exe");
  await writeFile(sample, FLOSS_STUB_SAMPLE);
  const session = createTestBinarySession(() => {
    throw new Error("FLOSS analysis must not start a deep provider");
  });
  const client = await mcp.connect(
    createServer(
      { kind: "session", session },
      {
        flossStrings: flossStubService(command, {
          ...process.env,
          FLOSS_STUB_MODE: mode,
        }),
      },
    ),
  );
  return { client, session, sample };
};

posixTest(
  "advertises inspect_floss_strings and returns recovered strings as Evidence",
  async ({ mcp }) => {
    const { client, session, sample } = await connect(mcp, "strings");
    try {
      const advertised = (await client.listTools()).tools.find(
        (tool) => tool.name === "inspect_floss_strings",
      );
      expect(flossContract.effects.writesFilesystem).toBe(true);
      expect(advertised?.annotations).toMatchObject({ readOnlyHint: false });
      const response = await client.callTool({
        name: "inspect_floss_strings",
        arguments: { path: sample },
      });
      expect(response.isError, JSON.stringify(response.content)).not.toBe(true);
      const evidence = completeFlossEvidenceSchema.parse(
        response.structuredContent,
      );
      expect(evidence.normalized_result.strings[2]).toMatchObject({
        type: "decoded",
        string: "http://example.invalid/c2",
        decoding_routine: 0x401400,
      });
      expect(evidence.normalized_result.artifact.path).toBe(sample);
    } finally {
      await session.close();
    }
  },
);

posixTest(
  "reports a file FLOSS refuses as invalid input on path",
  async ({ mcp }) => {
    const { client, session, sample } = await connect(mcp, "unsupported");
    try {
      const response = await client.callTool({
        name: "inspect_floss_strings",
        arguments: { path: sample },
      });
      const { error } = parseMcpToolError(response);
      expect(error.code).toBe("invalid_request");
      expect(error.message).toContain("supports the following formats");
    } finally {
      await session.close();
    }
  },
);
