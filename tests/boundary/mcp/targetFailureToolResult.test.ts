import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect } from "vitest";

import { closedAfterTest } from "../../support/closedAfterTest.js";

import { machoImage } from "../../../src/artifacts/apple/MachoImage.fixture.js";
import { AnalysisTargetFailureError } from "../../../src/domain/analysisErrorCore.js";
import { createServer } from "../../../src/server/createServer.js";
import { createTestBinarySession } from "../../fixtures/binarySession.js";
import { parseMcpToolError } from "../../fixtures/mcpToolError.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { mcpTest } from "../../support/mcp/mcpFixture.js";

mcpTest(
  "returns a thrown target failure as a tool result, not a JSON-RPC error",
  async ({ mcp }) => {
    const root = await createTestTempDirectory("rea-target-failure-mcp-");
    const path = join(root, "target.bin");
    await writeFile(
      path,
      machoImage({ cpu: { type: 0x0100000c, subtype: 0 }, wide: true }),
    );
    const session = closedAfterTest(
      createTestBinarySession(() => {
        throw new AnalysisTargetFailureError("open_binary", path, {
          kind: "malformed",
          format: "macho",
          detail: "load command runs past the image",
          offset: 32,
        });
      }),
    );
    const client = await mcp.connect(
      createServer({ kind: "session", session }),
    );
    const response = await client.callTool({
      name: "open_binary",
      arguments: { path },
    });
    expect(parseMcpToolError(response).error).toMatchObject({
      code: "unsupported_target",
      retry_class: "never",
      details: {
        path,
        failure_kind: "malformed",
        format: "macho",
        offset: 32,
      },
    });
    await expect(client.ping()).resolves.toBeDefined();
  },
);
