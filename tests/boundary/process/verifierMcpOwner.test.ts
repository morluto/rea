import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client, type Transport } from "@modelcontextprotocol/client";
import { expect, it } from "vitest";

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

it("preserves the failed request when fixture cleanup also needs a retry", async () => {
  const fixture = await VerifierFixture.open({
    prefix: "rea-verifier-retry-",
    private: false,
  });
  let attempts = 0;
  const failure = await withVerifierFixture(fixture, () =>
    withFixtureMcpClient(
      {
        ...verifierOptions(fixture.path, "discovery"),
        fixture: {
          closeEarly: (tasks) =>
            fixture.closeEarly([
              ...tasks,
              () => {
                if (++attempts === 1) throw new Error("auxiliary close failed");
              },
            ]),
        },
        command: process.execPath,
        args: [verifierMcpFailure],
      },
      async (client) => {
        await client.listTools();
      },
    ),
  ).catch((cause: unknown) => cause);
  expect(verifierFailureReasons(failure)).toEqual([
    "intentional discovery failure",
    "auxiliary close failed",
  ]);
  expect(attempts).toBe(2);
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
