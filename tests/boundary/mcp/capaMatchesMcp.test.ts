import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect } from "vitest";

import { contractNamed } from "../../../src/cli/contractCliDescription.js";
import { CAPA_TOOL_CONTRACTS } from "../../../src/contracts/capa/capaToolContracts.js";
import { capaMatchesSchema } from "../../../src/domain/capa/capaMatches.js";
import { createServer } from "../../../src/server/createServer.js";
import { createTestBinarySession } from "../../fixtures/binarySession.js";
import { parseMcpToolError } from "../../fixtures/mcpToolError.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import {
  CAPA_STUB_SAMPLE,
  capaStubService,
  writeCapaStub,
} from "../../fixtures/capa/capaStub.js";
import { mcpTest, type TestMcp } from "../../support/mcp/mcpFixture.js";

const capaContract = contractNamed(CAPA_TOOL_CONTRACTS, "inspect_capa_matches");
const completeCapaEvidenceSchema = capaContract.outputSchema.safeExtend({
  normalized_result: capaMatchesSchema,
});
const posixTest = mcpTest.skipIf(process.platform === "win32");

const connect = async (mcp: TestMcp, mode: string) => {
  const root = await createTestTempDirectory("rea-capa-mcp-");
  const command = await writeCapaStub(root);
  const sample = join(root, "sample.exe");
  await writeFile(sample, CAPA_STUB_SAMPLE);
  const session = createTestBinarySession(() => {
    throw new Error("capa analysis must not start a deep provider");
  });
  const client = await mcp.connect(
    createServer(
      { kind: "session", session },
      {
        capaMatches: capaStubService(command, {
          ...process.env,
          CAPA_STUB_MODE: mode,
        }),
      },
    ),
  );
  return { client, session, root, sample };
};

posixTest(
  "advertises inspect_capa_matches and returns capabilities as Evidence",
  async ({ mcp }) => {
    const { client, session, sample } = await connect(mcp, "match");
    try {
      const advertised = (await client.listTools()).tools.find(
        (tool) => tool.name === "inspect_capa_matches",
      );
      expect(capaContract.effects.writesFilesystem).toBe(true);
      expect(advertised?.annotations).toMatchObject({ readOnlyHint: false });
      const response = await client.callTool({
        name: "inspect_capa_matches",
        arguments: { path: sample },
      });
      expect(response.isError, JSON.stringify(response.content)).not.toBe(true);
      const evidence = completeCapaEvidenceSchema.parse(
        response.structuredContent,
      );
      expect(evidence.normalized_result.rules[0]).toMatchObject({
        name: "encrypt data using RC4 PRGA",
        attack: [{ id: "T1027" }],
        mbc: [{ id: "C0027.009" }],
      });
      expect(evidence.normalized_result.artifact.path).toBe(sample);
    } finally {
      await session.close();
    }
  },
);

posixTest(
  "reports unloadable caller rules as invalid input on rules_path",
  async ({ mcp }) => {
    const { client, session, root, sample } = await connect(mcp, "rules");
    await mkdir(join(root, "rules"));
    await writeFile(join(root, "rules", "bad.yml"), "rule:\n");
    try {
      const response = await client.callTool({
        name: "inspect_capa_matches",
        arguments: { path: sample, rules_path: join(root, "rules") },
      });
      const { error } = parseMcpToolError(response);
      expect(error.code).toBe("invalid_request");
      expect(error.message).toContain("invalid rule");
    } finally {
      await session.close();
    }
  },
);
