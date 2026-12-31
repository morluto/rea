import { chmod, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { expect, it } from "vitest";

import {
  createProviderEnvironmentMcpHarness,
  nodeExecutableShebang,
} from "../../support/reverseDebuggerMcpTestHelpers.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";

it.skipIf(process.platform === "win32")(
  "inspects a local artifact through radare2 inventory commands over MCP",
  async () => {
    const directory = await createTestTempDirectory("rea-radare2-inspect-");
    const provider = join(directory, "fake-radare2");
    const artifact = join(directory, "fixture.bin");
    const sections = JSON.stringify([
      { name: ".text", size: 4096, vaddr: 0x1000 },
    ]);
    await writeFile(artifact, "fixture");
    await writeFile(
      provider,
      `${nodeExecutableShebang}\nprocess.stdout.write(${JSON.stringify(sections)});\n`,
    );
    await chmod(provider, 0o755);
    const { client } = await createProviderEnvironmentMcpHarness({
      directory,
      clientName: "radare2-inspect",
      serverOptions: { environment: { REA_R2_COMMAND: provider } },
    });

    const response = await client.callTool({
      name: "inspect_with_radare2",
      arguments: { path: artifact, operation: "sections" },
    });
    expect(response.isError).not.toBe(true);
    expect(response.structuredContent).toMatchObject({
      provider: { id: "radare2", name: "Radare2" },
      parameters: { operation: "sections" },
      normalized_result: { stdout: sections },
    });
  },
);
