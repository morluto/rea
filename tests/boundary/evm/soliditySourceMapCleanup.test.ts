import type { FileHandle } from "node:fs/promises";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";

import { expect, it, vi } from "vitest";

import { expectCancellationDuringRetry } from "../../fixtures/descriptorCloseFailure.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { phaseGate, type PhaseGate } from "../../support/lifecycleHarness.js";

const cleanupState = vi.hoisted(() => ({
  failFirstClose: false,
  firstHandle: undefined as FileHandle | undefined,
  retryGate: undefined as PhaseGate<FileHandle> | undefined,
}));

vi.mock("node:fs/promises", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...fs,
    open: async (...args: Parameters<typeof fs.open>) => {
      const handle = await fs.open(...args);
      const close = handle.close.bind(handle);
      cleanupState.firstHandle ??= handle;
      handle.close = async () => {
        if (
          cleanupState.failFirstClose &&
          handle === cleanupState.firstHandle
        ) {
          cleanupState.failFirstClose = false;
          throw new Error("injected descriptor close failure");
        }
        if (handle === cleanupState.firstHandle && cleanupState.retryGate)
          await cleanupState.retryGate.hold(handle);
        return close();
      };
      return handle;
    },
  };
});

import { projectAnalysisError } from "../../../src/domain/analysisErrorProjection.js";
import { mapSoliditySourceInputSchema } from "../../../src/domain/evm/soliditySourceMapInspection.js";
import { SoliditySourceMapProvider } from "../../../src/evm/SoliditySourceMapProvider.js";

const openedFirstHandle = (): FileHandle => {
  const handle = cleanupState.firstHandle;
  if (handle === undefined) throw new Error("Missing admitted descriptor");
  return handle;
};

const compilerOutput = JSON.stringify({
  sources: { "A.sol": { id: 0 } },
  contracts: {
    "A.sol": {
      A: {
        evm: {
          deployedBytecode: {
            object: "60006000f3",
            sourceMap: "0:5:0:-:0;",
          },
        },
      },
    },
  },
});

it("honors cancellation while retrying a retained descriptor close", async () => {
  const root = await createTestTempDirectory("rea-solidity-source-map-");
  const path = join(root, "output.json");
  await writeFile(path, compilerOutput);
  const input = mapSoliditySourceInputSchema.parse({
    path,
    source_unit: "A.sol",
    contract: "A",
    code: "deployed",
    pcs: [0],
  });
  const provider = new SoliditySourceMapProvider();
  cleanupState.failFirstClose = true;
  cleanupState.firstHandle = undefined;
  try {
    const first = await provider.inspect(input);
    if (first.ok) throw new Error("Injected close failure was not returned");
    expect(projectAnalysisError(first.error)).toMatchObject({
      code: "cleanup_incomplete",
    });
    expect(first.error.cleanupResources).toEqual([path]);
    const retained = openedFirstHandle();
    if (retained.fd < 0) throw new Error("Expected a retained descriptor");

    const gate = phaseGate<FileHandle>();
    cleanupState.retryGate = gate;
    await expectCancellationDuringRetry(
      gate,
      (signal) => provider.inspect(input, { signal }),
      (held) => {
        expect(held).toBe(retained);
        expect(retained.fd).toBeGreaterThanOrEqual(0);
      },
    );
    cleanupState.retryGate = undefined;

    const recovered = await provider.inspect(input);
    if (!recovered.ok) throw recovered.error;
    expect(retained.fd).toBe(-1);
  } finally {
    cleanupState.failFirstClose = false;
    cleanupState.retryGate = undefined;
    await provider.close();
  }
});
