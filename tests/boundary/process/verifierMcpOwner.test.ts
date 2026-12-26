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
} from "../../../scripts/lib/verifier-mcp-owner.mjs";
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

it.each(["initialize", "discovery"])(
  "owns and closes the logged verifier when %s fails",
  async (mode) => {
    const workspace = await createTestTempDirectory("rea-logged-mcp-owner-");
    const exitMarker = join(workspace, "exit.txt");
    const ownershipMarker = join(workspace, "ownership.txt");
    await expect(
      withLoggedVerifierMcpClient(
        {
          entrypoint: verifierMcpFailure,
          cwd: process.cwd(),
          env: {
            REA_TEST_EXIT_MARKER: exitMarker,
            REA_TEST_FAILURE_MODE: mode,
            REA_TEST_OWNERSHIP_MARKER: ownershipMarker,
          },
          name: "logged-verifier-owner-test",
        },
        async (client: Client) => {
          await client.listTools();
        },
      ),
    ).rejects.toThrow(`intentional ${mode} failure`);
    expect(await readFile(ownershipMarker, "utf8")).toBe("owned");
    expect(await readFile(exitMarker, "utf8")).toBe("exited");
  },
);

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
