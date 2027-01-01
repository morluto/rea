import { setImmediate as nextTurn } from "node:timers/promises";
import { afterEach, describe, expect, it, vi } from "vitest";

import { phaseGate } from "../../tests/support/lifecycleHarness.js";
import {
  ArtifactReaderFailure,
  ArtifactResourceScope,
} from "../resources/index.js";
import * as privateRuntime from "../windows/WindowsPrivateRuntime.js";
import {
  defaultGhidraTransport,
  observeGhidraEndpoint,
} from "./GhidraTransport.js";

afterEach(() => vi.restoreAllMocks());

describe("defaultGhidraTransport", () => {
  it("selects authenticated loopback TCP on Windows", () => {
    expect(defaultGhidraTransport("win32")).toBe("authenticated-loopback-tcp");
  });

  it("selects a Unix socket on Linux and macOS", () => {
    expect(defaultGhidraTransport("linux")).toBe("unix-socket");
    expect(defaultGhidraTransport("darwin")).toBe("unix-socket");
  });
});

describe("Windows endpoint publication", () => {
  const endpoint = {
    transport: "authenticated-loopback-tcp" as const,
    path: "C:\\fixture\\bridge-endpoint.json",
  };
  const options = { platform: "win32" as const };

  it("waits for the final newline before accepting a visible record", async () => {
    const read = vi.spyOn(privateRuntime, "readWindowsPrivateRuntimeFile");
    const record = JSON.stringify({ host: "127.0.0.1", port: 49152 });
    for (const prefix of ["", '{"host":', record]) {
      read.mockReturnValue(prefix);
      await expect(observeGhidraEndpoint(endpoint, options)).resolves.toEqual({
        ok: true,
        value: null,
      });
    }
    read.mockReturnValue(`${record}\n`);
    await expect(observeGhidraEndpoint(endpoint, options)).resolves.toEqual({
      ok: true,
      value: { host: "127.0.0.1", port: 49152 },
    });
  });

  it.each(["{invalid}\n", '{"host":"0.0.0.0","port":49152}\n'])(
    "rejects a committed malformed record: %s",
    async (record) => {
      vi.spyOn(privateRuntime, "readWindowsPrivateRuntimeFile").mockReturnValue(
        record,
      );
      await expect(
        observeGhidraEndpoint(endpoint, options),
      ).resolves.toMatchObject({
        ok: false,
        error: { kind: "start", message: "Ghidra TCP endpoint is invalid" },
      });
    },
  );

  it("retains the endpoint size admission failure", async () => {
    vi.spyOn(
      privateRuntime,
      "readWindowsPrivateRuntimeFile",
    ).mockImplementation(() => {
      throw new ArtifactReaderFailure("limit", "Endpoint exceeds its bound");
    });
    await expect(
      observeGhidraEndpoint(endpoint, options),
    ).resolves.toMatchObject({
      ok: false,
      error: { kind: "start", message: "Ghidra TCP endpoint is invalid" },
    });
  });
});

describe("retained endpoint cleanup", () => {
  it("cancels endpoint observation while retained cleanup waits", async () => {
    const scope = new ArtifactResourceScope();
    const cleanup = phaseGate();
    let attempts = 0;
    scope.retain({
      kind: "private-runtime-root",
      resource: "retained endpoint fixture",
      root: {
        path: "retained endpoint fixture",
        close: async () => {
          attempts++;
          await cleanup.hold();
        },
      },
    });
    const controller = new AbortController();
    const reason = new Error("Endpoint observation cancelled during cleanup");
    const endpoint = { transport: "unix-socket" as const, path: "unused" };
    const observing = observeGhidraEndpoint(endpoint, {
      signal: controller.signal,
      resourceScope: scope,
      platform: "linux",
    });
    try {
      await cleanup.reached(observing, "retained endpoint cleanup");
      controller.abort(reason);
      const outcome = await Promise.race([
        observing,
        nextTurn("waiting for retained endpoint cleanup" as const),
      ]);
      if (typeof outcome === "string") throw new Error(outcome);
      if (outcome.ok)
        throw new Error("Endpoint observation completed after cancellation");
      expect(outcome.error.kind).toBe("cancelled");
      expect(outcome.error.message).toBe(
        "Ghidra endpoint observation was cancelled",
      );
      expect(outcome.error.cancellation?.reason).toBe(reason);
      expect(scope.hasPending).toBe(true);
      expect(attempts).toBe(1);
    } finally {
      controller.abort();
      cleanup.release();
      await observing;
      await scope.close();
    }
    expect(scope.hasPending).toBe(false);
    expect(attempts).toBe(1);
  });
});
