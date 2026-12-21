import { expect, it, vi } from "vitest";

import { VerifierFixture } from "../../../scripts/lib/verifier-fixture.mjs";
import { verifyAndroidBridgeCatalog } from "../../../scripts/verify/android/bridge-catalog.mjs";

const mocks = vi.hoisted(() => ({ createTransport: vi.fn() }));

vi.mock("../../../scripts/lib/owned-mcp-stdio.mjs", () => ({
  createOwnedMcpStdioTransport: mocks.createTransport,
}));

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
    await expect(
      verifyAndroidBridgeCatalog({
        java: "java",
        jar: "fixture.jar",
        bridge: "Bridge.java",
        repository: ".",
      }),
    ).rejects.toBe(failure);
    expect(close).toHaveBeenCalledOnce();
    expect(fixture.released).toBe(true);
  } finally {
    open.mockRestore();
  }
});
