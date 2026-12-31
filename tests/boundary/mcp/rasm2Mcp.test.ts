import { chmod, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { expect, it } from "vitest";

import {
  createProviderEnvironmentMcpHarness,
  nodeExecutableShebang,
} from "../../support/reverseDebuggerMcpTestHelpers.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";

it.skipIf(process.platform === "win32")(
  "disassembles bytes through rasm2 over MCP",
  async () => {
    const directory = await createTestTempDirectory("rea-rasm2-mcp-");
    const provider = join(directory, "rasm2");
    await writeFile(
      provider,
      `${nodeExecutableShebang}\nprocess.stdout.write("pacibsp");\n`,
    );
    await chmod(provider, 0o755);
    const { client } = await createProviderEnvironmentMcpHarness({
      directory,
      clientName: "rasm2-disassemble",
      serverOptions: {
        environment: { REA_R2_COMMAND: join(directory, "radare2") },
      },
    });

    const response = await client.callTool({
      name: "execute_rasm2",
      arguments: {
        operation: "disassemble",
        input: "7f2303d5",
        arch: "arm",
        bits: 64,
      },
    });
    expect(response.isError).not.toBe(true);
    console.log("DEBUG", JSON.stringify(response.structuredContent));
    expect(response.structuredContent).toMatchObject({
      provider: { id: "rasm2", name: "Rasm2" },
      parameters: {
        operation: "disassemble",
        input: "7f2303d5",
        arch: "arm",
        bits: 64,
      },
      normalized_result: { stdout: "pacibsp" },
    });
  },
);
