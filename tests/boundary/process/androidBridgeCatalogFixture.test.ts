import { Client } from "@modelcontextprotocol/client";
import { getDefaultEnvironment } from "@modelcontextprotocol/client/stdio";
import { expect, it, vi } from "vitest";

import { verifierFailureReasons } from "../../../scripts/lib/verifier-cleanup.mjs";
import { VerifierFixture } from "../../../scripts/lib/verifier-fixture.mjs";
import { verifyAndroidBridgeCatalog } from "../../../scripts/verify/android/bridge-catalog.mjs";

const mocks = vi.hoisted(() => ({ createTransport: vi.fn() }));

vi.mock("../../../scripts/lib/owned-mcp-stdio.mjs", () => ({
  createOwnedMcpStdioTransport: mocks.createTransport,
}));

const bridgeOptions = {
  java: "java",
  jar: "fixture.jar",
  bridge: "Bridge.java",
  repository: ".",
};

it("releases the bridge catalog fixture when transport creation fails", async () => {
  const close = vi.fn(async () => undefined);
  const fixture = new VerifierFixture({
    path: "bridge-catalog-fixture",
    close,
  });
  const open = vi.spyOn(VerifierFixture, "open").mockResolvedValueOnce(fixture);
  const failure = new Error("could not create the MCP transport");
  mocks.createTransport.mockRejectedValueOnce(failure);

  try {
    await expect(verifyAndroidBridgeCatalog(bridgeOptions)).rejects.toBe(
      failure,
    );
    expect(mocks.createTransport).toHaveBeenLastCalledWith(
      expect.objectContaining({ hostEnvironment: getDefaultEnvironment() }),
    );
    expect(close).toHaveBeenCalledOnce();
    expect(fixture.released).toBe(true);
  } finally {
    open.mockRestore();
  }
});

it("retries only the bridge cleanup that failed before releasing the fixture", async () => {
  const order: string[] = [];
  const fixture = new VerifierFixture({
    path: "bridge-catalog-fixture",
    close: async () => {
      order.push("fixture");
    },
  });
  const open = vi.spyOn(VerifierFixture, "open").mockResolvedValueOnce(fixture);
  const connect = vi
    .spyOn(Client.prototype, "connect")
    .mockRejectedValueOnce(new Error("could not connect to the MCP bridge"));
  const closeClient = vi
    .spyOn(Client.prototype, "close")
    .mockImplementation(async () => {
      order.push("client");
    });
  const closeTransport = vi
    .fn(async () => {
      order.push("transport");
    })
    .mockImplementationOnce(async () => {
      order.push("transport");
      throw new Error("could not close the MCP transport");
    });
  mocks.createTransport.mockResolvedValueOnce({
    close: closeTransport,
    diagnostics: () => undefined,
  });

  try {
    const failure: unknown = await verifyAndroidBridgeCatalog(
      bridgeOptions,
    ).catch((cause: unknown) => cause);
    expect(verifierFailureReasons(failure)).toEqual([
      "could not connect to the MCP bridge",
      "could not close the MCP transport",
    ]);
    expect(order).toEqual(["client", "transport", "transport", "fixture"]);
    expect(fixture.released).toBe(true);
  } finally {
    open.mockRestore();
    connect.mockRestore();
    closeClient.mockRestore();
  }
});
