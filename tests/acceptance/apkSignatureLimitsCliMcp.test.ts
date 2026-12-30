import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect } from "vitest";

import { parseMcpToolError } from "../fixtures/mcpToolError.js";
import { createTestTempDirectory } from "../fixtures/temporaryDirectory.js";
import { cliTest } from "../support/cli/cliFixture.js";

cliTest(
  "reports the exact extent of a cut APK signing block footer through CLI and MCP",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-apk-short-footer-");
    const path = join(root, "archive.apk");
    const bytes = Buffer.alloc(42);
    bytes.write("APK Sig Block 42", 4, "latin1");
    bytes.writeUInt32LE(0x06054b50, 20);
    bytes.writeUInt32LE(20, 36);
    await writeFile(path, bytes);
    const expected = {
      code: "unsupported_target",
      details: {
        path,
        operation: "inspect_apk_signature",
        failure_kind: "truncated",
        format: "zip",
        offset: 0,
        field: "signing block footer",
        available_bytes: 20,
        required_bytes: 24,
      },
    };
    const cliReply = await cli.run({
      arguments: ["inspect-apk-signature", path, "--json"],
    });
    expect(cliReply.exitCode, cliReply.stderr).toBe(1);
    expect(cliReply.json).toMatchObject(expected);
    const call = await cli.sharedMcpCall!();
    const mcpReply = await call("inspect_apk_signature", { path });
    expect(mcpReply.isError).toBe(true);
    expect(parseMcpToolError(mcpReply).error).toMatchObject(expected);
  },
);
