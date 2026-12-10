import { afterEach, describe, expect, it, vi } from "vitest";

import { ArtifactReaderFailure } from "../resources/index.js";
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
