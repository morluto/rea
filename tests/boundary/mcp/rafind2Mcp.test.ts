import { chmod, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { expect, it } from "vitest";

import {
  createProviderEnvironmentMcpHarness,
  nodeExecutableShebang,
} from "../../support/reverseDebuggerMcpTestHelpers.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";

const recognizedBanner = "rafind2 6.2.6 +0 abi:174 @ linux-x86_64\n";

const writeExecutable = async (
  directory: string,
  name: string,
  body: string,
): Promise<string> => {
  const path = join(directory, name);
  await writeFile(path, nodeExecutableShebang + "\n" + body + "\n");
  await chmod(path, 0o755);
  return path;
};

const parseProjectedError = (response: {
  readonly content?: readonly {
    readonly type: string;
    readonly text?: string;
  }[];
}): {
  error?: {
    code?: string;
    message?: string;
    remediation?: { action?: string };
    details?: Record<string, unknown>;
  };
} => {
  const text = response.content?.find((item) => item.type === "text")?.text;
  if (text === undefined) return {};
  return JSON.parse(text) as {
    error?: {
      code?: string;
      message?: string;
      remediation?: { action?: string };
      details?: Record<string, unknown>;
    };
  };
};

it.skipIf(process.platform === "win32")(
  "searches a local file through rafind2 over MCP",
  async () => {
    const directory = await createTestTempDirectory("rea-rafind2-mcp-");
    const provider = join(directory, "rafind2");
    const artifact = join(directory, "fixture.bin");
    const hits = JSON.stringify([
      { file: artifact, offset: 0, type: "string", data: "needle" },
    ]);
    await writeFile(artifact, "needle in a haystack");
    await writeFile(
      provider,
      `${nodeExecutableShebang}\nprocess.stdout.write(${JSON.stringify(hits)});\n`,
    );
    await chmod(provider, 0o755);
    const { client } = await createProviderEnvironmentMcpHarness({
      directory,
      clientName: "rafind2-search",
      serverOptions: {
        environment: { REA_R2_COMMAND: join(directory, "radare2") },
      },
    });

    const response = await client.callTool({
      name: "inspect_with_rafind2",
      arguments: { path: artifact, operation: "string", pattern: "needle" },
    });
    expect(response.isError).not.toBe(true);
    expect(response.structuredContent).toMatchObject({
      provider: { id: "rafind2", name: "Rafind2" },
      parameters: {
        operation: "string",
        pattern: "needle",
      },
      normalized_result: {
        stdout: hits,
      },
    });
  },
);

it("rejects a hex keyword rafind2 cannot parse", async () => {
  const directory = await createTestTempDirectory("rea-rafind2-schema-hex-");
  const artifact = join(directory, "fixture.bin");
  await writeFile(artifact, "needle in a haystack");
  const { client } = await createProviderEnvironmentMcpHarness({
    directory,
    clientName: "rafind2-schema-hex",
    serverOptions: {
      environment: { REA_R2_COMMAND: join(directory, "radare2") },
    },
  });

  const response = await client.callTool({
    name: "inspect_with_rafind2",
    arguments: { path: artifact, operation: "hex", pattern: "zz" },
  });
  expect(response.isError).toBe(true);
  const error = parseProjectedError(response);
  const issues = (error.error?.details?.issues ?? []) as {
    message?: string;
  }[];
  expect(
    issues.some((issue) =>
      issue.message?.includes(
        'hex keyword accepts hex digits, "." nibble masks, and space-separated bytes',
      ),
    ),
  ).toBe(true);
});

it("rejects a zero stop address that rafind2 would ignore", async () => {
  const directory = await createTestTempDirectory("rea-rafind2-schema-to-");
  const artifact = join(directory, "fixture.bin");
  await writeFile(artifact, "needle in a haystack");
  const { client } = await createProviderEnvironmentMcpHarness({
    directory,
    clientName: "rafind2-schema-to",
    serverOptions: {
      environment: { REA_R2_COMMAND: join(directory, "radare2") },
    },
  });

  const response = await client.callTool({
    name: "inspect_with_rafind2",
    arguments: { path: artifact, operation: "magic", to: "0x0" },
  });
  expect(response.isError).toBe(true);
  const error = parseProjectedError(response);
  expect(JSON.stringify(error)).toContain(
    "to must name a nonzero stop address",
  );
});

it.skipIf(process.platform === "win32")(
  "runs a magic search without an r2 helper when the banner proves 6.2.6",
  async () => {
    const directory = await createTestTempDirectory("rea-rafind2-magic-");
    const artifact = join(directory, "fixture.bin");
    await writeFile(artifact, "needle in a haystack");
    await writeExecutable(
      directory,
      "rafind2",
      [
        'if (process.argv[2] === "-v") {',
        "  process.stdout.write(" + JSON.stringify(recognizedBanner) + ");",
        "  process.exit(0);",
        "}",
        'process.stdout.write(JSON.stringify([{ file: process.argv.at(-1), offset: 0, type: "magic", data: "x" }]));',
      ].join("\n"),
    );
    const { client } = await createProviderEnvironmentMcpHarness({
      directory,
      clientName: "rafind2-magic-banner",
      serverOptions: {
        environment: {
          REA_R2_COMMAND: join(directory, "radare2"),
          PATH: directory,
        },
      },
    });

    const response = await client.callTool({
      name: "inspect_with_rafind2",
      arguments: { path: artifact, operation: "magic" },
    });
    expect(response.isError).not.toBe(true);
    expect(response.structuredContent).toMatchObject({
      provider: { id: "rafind2", name: "Rafind2" },
      normalized_result: { stdout: expect.stringContaining('"magic"') },
    });
  },
);

it.skipIf(process.platform === "win32")(
  "stops a magic search when its r2 helper dies by signal",
  async () => {
    const directory = await createTestTempDirectory("rea-rafind2-broken-");
    const artifact = join(directory, "fixture.bin");
    await writeFile(artifact, "needle in a haystack");
    await writeExecutable(
      directory,
      "rafind2",
      'process.stdout.write(JSON.stringify([{ file: process.argv.at(-1), offset: 0, type: "magic", data: "x" }]));',
    );
    await writeExecutable(
      directory,
      "r2",
      "process.kill(process.pid, 'SIGTERM');",
    );
    const { client } = await createProviderEnvironmentMcpHarness({
      directory,
      clientName: "rafind2-magic-broken",
      serverOptions: {
        environment: {
          REA_R2_COMMAND: join(directory, "radare2"),
          PATH: directory,
        },
      },
    });

    const response = await client.callTool({
      name: "inspect_with_rafind2",
      arguments: { path: artifact, operation: "magic" },
    });
    expect(response.isError).toBe(true);
    const error = parseProjectedError(response);
    expect(error.error?.code).toBe("capability_unavailable");
    expect(error.error?.details).toMatchObject({
      reason: expect.stringContaining(
        "The r2 helper on the search path started but failed",
      ),
    });
    expect(error.error?.remediation?.action).toContain(
      "Inspect why r2 -v fails",
    );
  },
);

it.skipIf(process.platform === "win32")(
  "spends the request budget on the rafind2 banner probe",
  async () => {
    const directory = await createTestTempDirectory("rea-rafind2-banner-");
    const artifact = join(directory, "fixture.bin");
    await writeFile(artifact, "needle in a haystack");
    await writeExecutable(
      directory,
      "rafind2",
      [
        'if (process.argv[2] === "-v") {',
        "  setTimeout(() => {",
        "    process.stdout.write(" + JSON.stringify(recognizedBanner) + ");",
        "  }, 2600);",
        "} else {",
        '  process.stdout.write(JSON.stringify([{ file: process.argv.at(-1), offset: 0, type: "magic", data: "x" }]));',
        "}",
      ].join("\n"),
    );
    const { client } = await createProviderEnvironmentMcpHarness({
      directory,
      clientName: "rafind2-magic-budget",
      serverOptions: {
        environment: {
          REA_R2_COMMAND: join(directory, "radare2"),
          PATH: directory,
        },
      },
    });

    const startedAt = Date.now();
    const response = await client.callTool({
      name: "inspect_with_rafind2",
      arguments: {
        path: artifact,
        operation: "magic",
        command_timeout_ms: 150,
      },
    });
    const elapsedMs = Date.now() - startedAt;
    expect(response.isError).toBe(true);
    const error = parseProjectedError(response);
    expect(["provider_timeout", "cleanup_incomplete"]).toContain(
      error.error?.code,
    );
    expect(elapsedMs).toBeLessThan(2_500);
  },
);
