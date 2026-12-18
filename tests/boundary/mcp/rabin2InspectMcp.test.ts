import { chmod, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { expect, it } from "vitest";

import {
  createProviderEnvironmentMcpHarness,
  nodeExecutableShebang,
} from "../../support/reverseDebuggerMcpTestHelpers.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { parseMcpToolError } from "../../fixtures/mcpToolError.js";

it.skipIf(process.platform === "win32")(
  "inspects a local artifact through rabin2 metadata extraction",
  async () => {
    const directory = await createTestTempDirectory("rea-rabin2-inspect-");
    const provider = join(directory, "rabin2");
    const artifact = join(directory, "fixture.bin");
    const sections = JSON.stringify({
      sections: [{ name: "__TEXT", size: 4096 }],
    });
    await writeFile(artifact, "fixture");
    await writeFile(
      provider,
      `${nodeExecutableShebang}\nprocess.stdout.write(${JSON.stringify(sections)});\n`,
    );
    await chmod(provider, 0o755);
    const { client } = await createProviderEnvironmentMcpHarness({
      directory,
      clientName: "rabin2-inspect",
      serverOptions: {
        environment: { REA_R2_COMMAND: join(directory, "radare2") },
      },
    });

    const response = await client.callTool({
      name: "inspect_with_rabin2",
      arguments: { path: artifact, operation: "sections" },
    });
    expect(response.isError).not.toBe(true);
    expect(response.structuredContent).toMatchObject({
      provider: { id: "rabin2", name: "Rabin2" },
      parameters: { operation: "sections" },
      normalized_result: {
        stdout: sections,
      },
    });
  },
);

it.skipIf(process.platform === "win32")(
  "lists resources with the flag the selected rabin2's release takes",
  async () => {
    for (const [banner, flag] of [
      ["rabin2 6.1.0 0 @ linux-arm-64", "-Uj"],
      ["rabin2 6.2.6 +0 abi:174 @ darwin-arm_64", "-uj"],
    ] as const) {
      const directory = await createTestTempDirectory("rea-rabin2-resources-");
      const provider = join(directory, "rabin2");
      const artifact = join(directory, "fixture.bin");
      await writeFile(artifact, "fixture");
      await writeFile(
        provider,
        `${nodeExecutableShebang}\nconst args = process.argv.slice(2);\nprocess.stdout.write(args[0] === "-v" ? ${JSON.stringify(`${banner}\n`)} : JSON.stringify({ args }));\n`,
      );
      await chmod(provider, 0o755);
      const { client } = await createProviderEnvironmentMcpHarness({
        directory,
        clientName: `rabin2-resources-${flag}`,
        serverOptions: {
          environment: { REA_R2_COMMAND: join(directory, "radare2") },
        },
      });

      const response = await client.callTool({
        name: "inspect_with_rabin2",
        arguments: { path: artifact, operation: "resources" },
      });
      expect(response.isError).not.toBe(true);
      const [, version] = banner.split(" ");
      expect(response.structuredContent).toMatchObject({
        provider: { id: "rabin2", version },
        parameters: { operation: "resources", provider_identity: "banner" },
        normalized_result: {
          stdout: JSON.stringify({ args: [flag, artifact] }),
        },
      });
    }
  },
);

it.skipIf(process.platform === "win32")(
  "keeps the version probe capture independent of max_output_bytes",
  async () => {
    const directory = await createTestTempDirectory("rea-rabin2-budget-");
    const provider = join(directory, "rabin2");
    const artifact = join(directory, "fixture.bin");
    await writeFile(artifact, "fixture");
    await writeFile(
      provider,
      `${nodeExecutableShebang}\nconst args = process.argv.slice(2);\nprocess.stdout.write(args[0] === "-v" ? "rabin2 6.2.6 +0 abi:174 @ darwin-arm_64\\n" : JSON.stringify({ args }));\n`,
    );
    await chmod(provider, 0o755);
    const { client } = await createProviderEnvironmentMcpHarness({
      directory,
      clientName: "rabin2-budget",
      serverOptions: {
        environment: { REA_R2_COMMAND: join(directory, "radare2") },
      },
    });

    const response = await client.callTool({
      name: "inspect_with_rabin2",
      arguments: {
        path: artifact,
        operation: "resources",
        max_output_bytes: 1,
      },
    });
    expect(response.isError).not.toBe(true);
    expect(response.structuredContent).toMatchObject({
      provider: { id: "rabin2", version: "6.2.6" },
      parameters: { operation: "resources", max_output_bytes: 1 },
    });
  },
);

it.skipIf(process.platform === "win32")(
  "refuses a resources request from a rabin2 whose banner names no release",
  async () => {
    const directory = await createTestTempDirectory("rea-rabin2-unidentified-");
    const provider = join(directory, "rabin2");
    const artifact = join(directory, "fixture.bin");
    await writeFile(artifact, "fixture");
    await writeFile(
      provider,
      `${nodeExecutableShebang}\nconst args = process.argv.slice(2);\nprocess.stdout.write(args[0] === "-v" ? "wrapper: ok\\nrabin2 custom-build +0 abi:174 @ darwin-arm_64\\n" : JSON.stringify({ args }));\n`,
    );
    await chmod(provider, 0o755);
    const { client } = await createProviderEnvironmentMcpHarness({
      directory,
      clientName: "rabin2-unidentified",
      serverOptions: {
        environment: { REA_R2_COMMAND: join(directory, "radare2") },
      },
    });

    const refused = await client.callTool({
      name: "inspect_with_rabin2",
      arguments: { path: artifact, operation: "resources" },
    });
    expect(refused.isError).toBe(true);
    expect(parseMcpToolError(refused).error).toMatchObject({
      code: "capability_unavailable",
      message: expect.stringContaining("resources"),
      remediation: {
        action: expect.stringContaining("REA_R2_COMMAND"),
      },
    });

    const sections = await client.callTool({
      name: "inspect_with_rabin2",
      arguments: { path: artifact, operation: "sections" },
    });
    expect(sections.isError).not.toBe(true);
    expect(sections.structuredContent).toMatchObject({
      provider: { id: "rabin2", version: null },
      normalized_result: {
        stdout: JSON.stringify({ args: ["-Sj", artifact] }),
      },
    });
  },
);
