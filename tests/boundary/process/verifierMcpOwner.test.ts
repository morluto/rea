import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client, type Transport } from "@modelcontextprotocol/client";
import { expect, it, vi, type MockInstance } from "vitest";

import { withLargeResultMcp } from "../../../scripts/lib/large-result-mcp.mjs";
import { closedAfterTest } from "../../support/closedAfterTest.js";
import {
  createVerifierMcpOwner,
  VerifierStdioTransport,
  withLoggedVerifierMcpClient,
  withFixtureMcpClient,
} from "../../../scripts/lib/verifier-mcp-owner.mjs";
import {
  VerifierFixture,
  withVerifierFixture,
} from "../../../scripts/lib/verifier-fixture.mjs";
import { verifierFailureReasons } from "../../../scripts/lib/verifier-cleanup.mjs";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { createMcpSchemaValidation } from "../../fixtures/mcpSchemaValidation.js";

const verifierMcpFailure = fileURLToPath(
  new URL("../../fixtures/verifier-mcp-failure.mjs", import.meta.url),
);

it.each(["initialize", "discovery"])(
  "closes the real MCP child when %s fails before ownership transfers",
  async (mode) => {
    const workspace = await createTestTempDirectory("rea-verifier-mcp-owner-");
    const marker = join(workspace, "exit.txt");
    const client = new Client(
      { name: "verifier-owner-test", version: "1" },
      { jsonSchemaValidator: createMcpSchemaValidation() },
    );
    const transport = new VerifierStdioTransport({
      command: process.execPath,
      args: [verifierMcpFailure],
      env: {
        PATH: process.env.PATH ?? "",
        REA_TEST_EXIT_MARKER: marker,
        REA_TEST_FAILURE_MODE: mode,
      },
      stderr: "pipe",
    });
    const owner = closedAfterTest(createVerifierMcpOwner());
    await expect(owner.open(client, transport)).rejects.toThrow(
      `intentional ${mode} failure`,
    );
    expect(await readFile(marker, "utf8")).toBe("exited");
  },
);

const verifierOptions = (workspace: string, mode: string) => ({
  name: "verifier-owner-test",
  env: {
    REA_TEST_EXIT_MARKER: join(workspace, "exit.txt"),
    REA_TEST_FAILURE_MODE: mode,
    REA_TEST_OWNERSHIP_MARKER: join(workspace, "ownership.txt"),
  },
});

it.each(["initialize", "discovery", "large"])(
  "owns the large-result verifier through %s",
  async (mode) => {
    const workspace = await createTestTempDirectory("rea-large-result-owner-");
    const { env } = verifierOptions(workspace, mode);
    const verification = withLargeResultMcp(
      {
        entrypoint: verifierMcpFailure,
        environment: env,
        maxBufferSize: 12 * 1024 * 1024,
      },
      async (client) =>
        (await client.listTools()).tools[0]?.description?.length,
    );
    if (mode === "large") {
      await expect(verification).resolves.toBe(11 * 1024 * 1024);
    } else {
      await expect(verification).rejects.toThrow(`intentional ${mode} failure`);
    }
    expect(await readFile(env.REA_TEST_OWNERSHIP_MARKER, "utf8")).toBe("owned");
    expect(await readFile(env.REA_TEST_EXIT_MARKER, "utf8")).toBe("exited");
  },
);

it.each([
  ["logged", "initialize"],
  ["logged", "discovery"],
  ["fixture", "initialize"],
  ["fixture", "discovery"],
] as const)(
  "owns and closes the %s verifier when %s fails",
  async (kind, mode) => {
    const fixture = await VerifierFixture.open({
      prefix: "rea-verifier-owner-",
      private: false,
    });
    await withVerifierFixture(fixture, async () => {
      const options = verifierOptions(fixture.path, mode);
      const discover = async (client: Client) => {
        await client.listTools();
      };
      const verification =
        kind === "logged"
          ? withLoggedVerifierMcpClient(
              {
                ...options,
                entrypoint: verifierMcpFailure,
                cwd: process.cwd(),
              },
              discover,
            )
          : withFixtureMcpClient(
              {
                ...options,
                fixture,
                command: process.execPath,
                args: [verifierMcpFailure],
              },
              discover,
            );
      await expect(verification).rejects.toThrow(`intentional ${mode} failure`);
      expect(
        await readFile(options.env.REA_TEST_OWNERSHIP_MARKER, "utf8"),
      ).toBe("owned");
      expect(await readFile(options.env.REA_TEST_EXIT_MARKER, "utf8")).toBe(
        "exited",
      );
    });
  },
);

it("keeps the discovery failure and retries only the failed client close", async () => {
  const fixture = await VerifierFixture.open({
    prefix: "rea-verifier-retry-",
    private: false,
  });
  let clientClose: MockInstance<Client["close"]> | undefined;
  let transportClose: MockInstance<Transport["close"]> | undefined;
  await withVerifierFixture(fixture, async () => {
    const options = verifierOptions(fixture.path, "discovery");
    const failure = await withFixtureMcpClient(
      {
        ...options,
        fixture,
        command: process.execPath,
        args: [verifierMcpFailure],
      },
      async (client) => {
        const transport = client.transport;
        if (transport === undefined)
          throw new Error("Expected a connected transport");
        clientClose = vi
          .spyOn(client, "close")
          .mockRejectedValueOnce(new Error("client close failed"));
        transportClose = vi.spyOn(transport, "close");
        await client.listTools();
      },
    ).catch((cause: unknown) => cause);
    expect(verifierFailureReasons(failure)).toEqual([
      "intentional discovery failure",
      "client close failed",
    ]);
    expect(clientClose).toHaveBeenCalledTimes(1);
    expect(transportClose).toHaveBeenCalledTimes(1);
    expect(await readFile(options.env.REA_TEST_EXIT_MARKER, "utf8")).toBe(
      "exited",
    );
  });
  expect(clientClose).toHaveBeenCalledTimes(2);
  expect(transportClose).toHaveBeenCalledTimes(1);
  expect(fixture.released).toBe(true);
});

it("retains an owner after failed cleanup and retries every close", async () => {
  const failure = new Error("discovery failed");
  const cleanupFailure = new Error("client close failed");
  let clientCloses = 0;
  let transportCloses = 0;
  const client = {
    connect: async () => {},
    listTools: async () => {
      throw failure;
    },
    close: async () => {
      if (++clientCloses === 1) throw cleanupFailure;
    },
  } as unknown as Client;
  const transport = {
    close: async () => {
      transportCloses++;
    },
  } as unknown as Transport;
  const owner = createVerifierMcpOwner();
  let thrown: unknown;
  try {
    await owner.open(client, transport);
  } catch (cause) {
    thrown = cause;
  }
  expect(thrown).toBeInstanceOf(AggregateError);
  expect((thrown as AggregateError).cause).toBe(failure);
  expect(transportCloses).toBe(1);
  await owner.close();
  expect(clientCloses).toBe(2);
  expect(transportCloses).toBe(2);
});
