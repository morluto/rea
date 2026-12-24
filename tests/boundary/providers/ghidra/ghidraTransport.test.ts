import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createInterface } from "node:readline";

import { afterEach, describe, expect, it } from "vitest";

import { createTestTempDirectory } from "../../../fixtures/temporaryDirectory.js";
import { awaitAcknowledgement } from "../../../fixtures/lifecycleAcknowledgement.js";
import { spawnOwnedProviderProcess } from "../../../../src/process/ProviderProcess.js";
import {
  createGhidraTestRuntime,
  publishGhidraTestEndpoint,
} from "../../../fixtures/ghidraRuntime.js";
import type { PrivateRuntimeRoot } from "../../../../src/process/PrivateRuntimeRoot.js";

import { observeGhidraEndpoint } from "../../../../src/ghidra/GhidraTransport.js";

const runtimes: PrivateRuntimeRoot[] = [];

afterEach(async () => {
  await Promise.all(runtimes.splice(0).map((runtime) => runtime.close()));
});

describe("Ghidra local transport", () => {
  it("observes Unix readiness without interpreting endpoint content", async () => {
    const root = await createTestTempDirectory("rea-ghidra-transport-");
    const path = join(root, "bridge.sock");

    await expect(
      observeGhidraEndpoint({ transport: "unix-socket", path }),
    ).resolves.toEqual({ ok: true, value: null });
    await writeFile(path, "fixture");
    await expect(
      observeGhidraEndpoint({ transport: "unix-socket", path }),
    ).resolves.toEqual({ ok: true, value: { path } });
  });

  it("accepts only an exact IPv4 loopback endpoint record", async () => {
    const root = await createTestTempDirectory("rea-ghidra-transport-");
    const runtime = await createGhidraTestRuntime(root);
    runtimes.push(runtime);
    const path = await publishGhidraTestEndpoint(
      runtime,
      `${JSON.stringify({ host: "127.0.0.1", port: 49152 })}\n`,
    );

    await expect(
      observeGhidraEndpoint({
        transport: "authenticated-loopback-tcp",
        path,
      }),
    ).resolves.toEqual({
      ok: true,
      value: { host: "127.0.0.1", port: 49152 },
    });
  });

  it.skipIf(process.platform !== "win32")(
    "waits for a complete Windows record while its writer remains open",
    async () => {
      const root = await createTestTempDirectory("rea-ghidra-publication-");
      const runtime = await createGhidraTestRuntime(root);
      runtimes.push(runtime);
      const path = join(runtime.path, "bridge-endpoint.json");
      const endpoint = {
        transport: "authenticated-loopback-tcp" as const,
        path,
      };
      const writer = await spawnOwnedProviderProcess({
        command: process.execPath,
        arguments: [
          "-e",
          [
            "const fs = require('node:fs');",
            "const { createInterface } = require('node:readline');",
            "const file = fs.openSync(process.argv[1], 'wx');",
            "const commands = createInterface({ input: process.stdin });",
            "commands.on('line', line => {",
            "  fs.writeSync(file, Buffer.from(line, 'base64'));",
            "  process.stdout.write('written\\n');",
            "});",
            "commands.on('close', () => fs.closeSync(file));",
            "process.stdout.write('opened\\n');",
          ].join("\n"),
          path,
        ],
        runId: randomUUID(),
        stdin: "pipe",
      });
      let output: ReturnType<typeof createInterface> | undefined;
      try {
        const input = writer.process.stdin;
        if (input == null || writer.process.stdout === null)
          throw new Error("Endpoint writer streams are missing");
        const exited = new Promise<void>((resolve) => {
          writer.process.once("close", () => resolve());
        });
        output = createInterface({ input: writer.process.stdout });
        const lines = output[Symbol.asyncIterator]();
        const acknowledge = async (expected: string) => {
          const reply = lines.next();
          await awaitAcknowledgement(reply, exited, `endpoint ${expected}`);
          expect(await reply).toEqual({ done: false, value: expected });
        };
        const write = async (content: string) => {
          input.write(`${Buffer.from(content).toString("base64")}\n`);
          await acknowledge("written");
        };
        await acknowledge("opened");
        await expect(observeGhidraEndpoint(endpoint)).resolves.toEqual({
          ok: true,
          value: null,
        });
        await write('{"host":"127.0.0.1","port":');
        await expect(observeGhidraEndpoint(endpoint)).resolves.toEqual({
          ok: true,
          value: null,
        });
        await write("49152}");
        await expect(observeGhidraEndpoint(endpoint)).resolves.toEqual({
          ok: true,
          value: null,
        });
        await write("\n");
        await expect(observeGhidraEndpoint(endpoint)).resolves.toEqual({
          ok: true,
          value: { host: "127.0.0.1", port: 49152 },
        });
      } finally {
        writer.process.stdin?.end();
        output?.close();
        expect((await writer.cleanup?.())?.cleaned).toBe(true);
      }
    },
  );

  it.each([
    { host: "0.0.0.0", port: 49152 },
    { host: "127.0.0.1", port: 0 },
    { host: "127.0.0.1", port: 49152, token: "leak" },
  ])(
    "rejects an invalid or expanded TCP endpoint: $host:$port",
    async (value) => {
      const root = await createTestTempDirectory("rea-ghidra-transport-");
      const runtime = await createGhidraTestRuntime(root);
      runtimes.push(runtime);
      const path = await publishGhidraTestEndpoint(
        runtime,
        `${JSON.stringify(value)}\n`,
      );

      await expect(
        observeGhidraEndpoint({
          transport: "authenticated-loopback-tcp",
          path,
        }),
      ).resolves.toMatchObject({
        ok: false,
        error: { kind: "start", message: "Ghidra TCP endpoint is invalid" },
      });
    },
  );

  it("rejects an oversized endpoint before parsing its otherwise valid record", async () => {
    const root = await createTestTempDirectory("rea-ghidra-transport-");
    const runtime = await createGhidraTestRuntime(root);
    runtimes.push(runtime);
    const path = await publishGhidraTestEndpoint(
      runtime,
      `${JSON.stringify({ host: "127.0.0.1", port: 65535 })}  `,
    );

    await expect(
      observeGhidraEndpoint({ transport: "authenticated-loopback-tcp", path }),
    ).resolves.toMatchObject({
      ok: false,
      error: {
        kind: "start",
        message: "Ghidra TCP endpoint is invalid",
        cause: { reason: "limit" },
      },
    });
  });
});
