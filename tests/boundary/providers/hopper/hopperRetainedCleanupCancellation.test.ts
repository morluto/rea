import { createHash } from "node:crypto";
import { writeFile, type FileHandle } from "node:fs/promises";
import { join } from "node:path";
import { setImmediate as nextTurn } from "node:timers/promises";

import { expect, it, vi } from "vitest";

import { parseConfig } from "../../../../src/config/parseConfig.js";
import { createAnalysisProfile } from "../../../../src/domain/analysisProfile.js";
import { AnalysisCancelledError } from "../../../../src/domain/analysisErrorCore.js";
import { projectAnalysisError } from "../../../../src/domain/analysisErrorProjection.js";
import { ok } from "../../../../src/domain/result.js";
import { HopperClient } from "../../../../src/hopper/HopperClient.js";
import { HopperProvider } from "../../../../src/hopper/HopperProvider.js";
import { silentLogger } from "../../../../src/logger.js";
import { createTestTempDirectory } from "../../../fixtures/temporaryDirectory.js";
import { phaseGate } from "../../../support/lifecycleHarness.js";

const state = vi.hoisted(() => ({
  path: "",
  fail: false,
  handles: [] as Array<{ handle: FileHandle; close: () => Promise<void> }>,
}));

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    open: async (...args: Parameters<typeof actual.open>) => {
      const handle = await actual.open(...args);
      if (String(args[0]) !== state.path) return handle;
      const close = handle.close.bind(handle);
      state.handles.push({ handle, close });
      handle.close = async () => {
        if (state.fail)
          throw Object.assign(
            new Error("controlled descriptor close failure"),
            { code: "EIO" },
          );
        await close();
      };
      return handle;
    },
  };
});

const observation = {
  address: "0x1000",
  provider_file_offset: 8,
  provider_source_path: null,
  provider_image_header_hex: null,
};

const clientFor = (path: string, bytes: Buffer) => {
  const config = parseConfig({ HOPPER_LAUNCHER_PATH: process.execPath });
  if (!config.ok) throw config.error;
  const provider = new HopperProvider(config.value, silentLogger, {});
  return provider.createClient(
    {
      path,
      sha256: createHash("sha256").update(bytes).digest("hex"),
      kind: "executable",
      format: "mach-o",
      architecture: "arm64",
      availableArchitectures: ["arm64"],
    },
    createAnalysisProfile(
      { id: "hopper", name: "Hopper", version: "fixture" },
      { macho_container: "thin" },
    ),
  );
};

const sampleBytes = () => {
  const bytes = Buffer.alloc(64);
  bytes.writeUInt32LE(0xfeedfacf, 0);
  bytes.writeUInt32LE(0x0100000c, 4);
  return bytes;
};

const runRetainedCleanupCancellation = async (
  prefix: string,
  primeEncryption: boolean,
) => {
  const bytes = sampleBytes();
  state.path = join(await createTestTempDirectory(prefix), "sample");
  await writeFile(state.path, bytes);
  const client = clientFor(state.path, bytes);
  const call = vi
    .spyOn(HopperClient.prototype, "callTool")
    .mockResolvedValue(ok(observation));
  try {
    if (primeEncryption) {
      const control = await client.execute("address_to_file_offset", {
        address: "0x1000",
      });
      expect(control.ok).toBe(true);
    }
    state.fail = true;
    const failed = await client.execute("address_to_file_offset", {
      address: "0x1000",
    });
    expect(failed.ok).toBe(false);
    if (failed.ok) return;
    expect(projectAnalysisError(failed.error).code).toBe("cleanup_incomplete");
    const owned = state.handles.at(-1);
    if (owned === undefined) throw new Error("missing retained descriptor");
    expect(owned.handle.fd).toBeGreaterThanOrEqual(0);
    state.fail = false;
    const retry = phaseGate<FileHandle>();
    const close = owned.handle.close.bind(owned.handle);
    owned.handle.close = async () => {
      await retry.hold(owned.handle);
      await close();
    };
    const controller = new AbortController();
    const reason = new Error("cancelled during retained cleanup");
    const pending = client.execute(
      "address_to_file_offset",
      { address: "0x1000" },
      { signal: controller.signal },
    );
    try {
      const held = await retry.reached(pending, "retained cleanup retry");
      expect(held).toBe(owned.handle);
      controller.abort(reason);
      const outcome = await Promise.race([
        pending,
        nextTurn("waiting for retained cleanup" as const),
      ]);
      if (typeof outcome === "string") throw new Error(outcome);
      expect(outcome.ok).toBe(false);
      if (outcome.ok) return;
      expect(outcome.error).toBeInstanceOf(AnalysisCancelledError);
      expect(projectAnalysisError(outcome.error).code).toBe("cancelled");
      expect(outcome.error.cause).toBe(reason);
      expect(owned.handle.fd).toBeGreaterThanOrEqual(0);
    } finally {
      retry.release();
    }
    const recovered = await client.execute("address_to_file_offset", {
      address: "0x1000",
    });
    expect(recovered.ok).toBe(true);
    if (!recovered.ok) return;
    expect(recovered.value).toMatchObject({ result: { file_offset: 8 } });
    expect(owned.handle.fd).toBe(-1);
  } finally {
    state.fail = false;
    call.mockRestore();
    await client.close();
  }
};

it("cancels a Hopper source offset read while a retained descriptor closes", () =>
  runRetainedCleanupCancellation("rea-hopper-source-retained-", true));

it("cancels a Hopper operation waiting for its encryption read cleanup", () =>
  runRetainedCleanupCancellation("rea-hopper-encryption-retained-", false));
