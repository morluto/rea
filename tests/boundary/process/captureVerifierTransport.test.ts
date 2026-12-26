import { execFile } from "node:child_process";
import { readdir } from "node:fs/promises";
import { resolve } from "node:path";
import { promisify } from "node:util";
import { Client } from "@modelcontextprotocol/client";
import { expect, it, vi } from "vitest";

import { verifierFailureReasons } from "../../../scripts/lib/verifier-cleanup.mjs";
import { VerifierFixture } from "../../../scripts/lib/verifier-fixture.mjs";
import { connectRecordedCrash } from "../../../scripts/verify/recorded-crash/public.mjs";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";

const mocks = vi.hoisted(() => ({ createTransport: vi.fn() }));

vi.mock("../../../scripts/lib/owned-mcp-stdio.mjs", () => ({
  createOwnedMcpStdioTransport: mocks.createTransport,
}));

const execute = promisify(execFile);

it.each([
  ["pcap", ["scripts/verify-pcap.mjs"]],
  ["Flutter", ["scripts/verify-flutter.mjs", "--apk", "fixture.apk"]],
])(
  "removes the %s verifier root when its MCP transport cannot be created",
  async (_name, verifier) => {
    const parent = await createTestTempDirectory("rea-verifier-transport-");
    await expect(
      execute(
        process.execPath,
        [
          "--import",
          resolve("tests/fixtures/ownedTransportFailurePreload.mjs"),
          ...verifier,
        ],
        {
          env: { ...process.env, TMPDIR: parent, TMP: parent, TEMP: parent },
          timeout: 30_000,
        },
      ),
    ).rejects.toMatchObject({
      stderr: expect.stringContaining("could not create the MCP transport"),
    });
    expect(await readdir(parent)).toEqual([]);
  },
);

it("leaves the qlog report unpublished when its owned MCP transport cannot be created", async () => {
  const root = await createTestTempDirectory("rea-qlog-verifier-");
  const controlPath = resolve(root, "control.qlog");
  const lossPath = resolve(root, "loss.qlog");
  const reportPath = resolve(root, "report.json");
  await expect(
    execute(
      process.execPath,
      [
        "--import",
        resolve("tests/fixtures/ownedTransportFailurePreload.mjs"),
        "scripts/verify-qlog-captures.mjs",
        controlPath,
        lossPath,
        reportPath,
      ],
      { timeout: 30_000 },
    ),
  ).rejects.toMatchObject({
    stderr: expect.stringContaining("could not create the MCP transport"),
  });
  expect(await readdir(root)).toEqual([]);
});

it("retries an unconfirmed recorded-crash transport close before removing its root", async () => {
  const order: string[] = [];
  const fixture = new VerifierFixture({
    path: "recorded-crash-fixture",
    close: async () => {
      order.push("fixture");
    },
  });
  const connect = vi
    .spyOn(Client.prototype, "connect")
    .mockRejectedValueOnce(new Error("could not connect to the MCP server"));
  const closeClient = vi
    .spyOn(Client.prototype, "close")
    .mockImplementation(async () => {
      order.push("client");
    });
  mocks.createTransport.mockResolvedValueOnce({
    close: vi
      .fn(async () => {
        order.push("transport");
      })
      .mockImplementationOnce(async () => {
        order.push("transport");
        throw new Error("could not close the MCP transport");
      }),
  });

  try {
    const failure: unknown = await connectRecordedCrash({
      entrypoint: "rea.mjs",
      environment: {},
      fixture,
    }).catch((cause: unknown) => cause);
    expect(verifierFailureReasons(failure)).toEqual([
      "could not connect to the MCP server",
      "could not close the MCP transport",
    ]);
    await fixture.release();
    expect(order).toEqual(["client", "transport", "transport", "fixture"]);
  } finally {
    connect.mockRestore();
    closeClient.mockRestore();
  }
});
