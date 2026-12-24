import { chmod, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { expect, it } from "vitest";

import {
  createProviderEnvironmentMcpHarness,
  nodeExecutableShebang,
} from "../../support/reverseDebuggerMcpTestHelpers.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";

it.skipIf(process.platform === "win32")(
  "lists signature candidates through rasign2 over MCP",
  async () => {
    const directory = await createTestTempDirectory("rea-rasign2-mcp-");
    const provider = join(directory, "rasign2");
    const artifact = join(directory, "fixture.bin");
    const signatures = JSON.stringify([
      { name: "helper", bytes: "c3", mask: "ff", addr: 0x1000 },
    ]);
    await writeFile(artifact, "fixture");
    await writeFile(
      provider,
      `${nodeExecutableShebang}\nprocess.stdout.write(${JSON.stringify(signatures)});\n`,
    );
    await chmod(provider, 0o755);
    const { client } = await createProviderEnvironmentMcpHarness({
      directory,
      clientName: "rasign2-signatures",
      serverOptions: {
        environment: { REA_R2_COMMAND: join(directory, "radare2") },
      },
    });

    const response = await client.callTool({
      name: "inspect_with_rasign2",
      arguments: { path: artifact, operation: "list_signatures" },
    });
    expect(response.isError).not.toBe(true);
    expect(response.structuredContent).toMatchObject({
      provider: { id: "rasign2", name: "Rasign2" },
      parameters: { operation: "list_signatures" },
      normalized_result: { stdout: signatures },
    });
  },
);
