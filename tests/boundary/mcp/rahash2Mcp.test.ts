import { chmod, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { expect, it } from "vitest";

import {
  createProviderEnvironmentMcpHarness,
  nodeExecutableShebang,
} from "../../support/reverseDebuggerMcpTestHelpers.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";

it.skipIf(process.platform === "win32")(
  "hashes a local file through rahash2 over MCP",
  async () => {
    const directory = await createTestTempDirectory("rea-rahash2-mcp-");
    const provider = join(directory, "rahash2");
    const artifact = join(directory, "fixture.bin");
    const hashes = JSON.stringify([
      {
        name: "sha256",
        hash: "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824",
      },
    ]);
    await writeFile(artifact, "hello");
    await writeFile(
      provider,
      `${nodeExecutableShebang}\nprocess.stdout.write(${JSON.stringify(hashes)});\n`,
    );
    await chmod(provider, 0o755);
    const { client } = await createProviderEnvironmentMcpHarness({
      directory,
      clientName: "rahash2-hash",
      serverOptions: {
        environment: { REA_R2_COMMAND: join(directory, "radare2") },
      },
    });

    const response = await client.callTool({
      name: "execute_rahash2",
      arguments: { path: artifact, operation: "hash" },
    });
    expect(response.isError).not.toBe(true);
    expect(response.structuredContent).toMatchObject({
      provider: { id: "rahash2", name: "Rahash2" },
      parameters: { operation: "hash" },
      normalized_result: { stdout: hashes },
    });
  },
);
