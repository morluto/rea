import { open, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { mapSoliditySourceInputSchema } from "../../../src/domain/evm/soliditySourceMapInspection.js";
import { SoliditySourceMapProvider } from "../../../src/evm/SoliditySourceMapProvider.js";
import { expectDescriptorRetryCancellation } from "../../fixtures/descriptorCloseFailure.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";

vi.mock(import("node:fs/promises"), { spy: true });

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

it("cancels a source map request during cleanup and maps the next request", async () => {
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

  const recovered = await expectDescriptorRetryCancellation({
    openFile: vi.mocked(open),
    provider: new SoliditySourceMapProvider(),
    input,
    operation: "map_solidity_source",
  });
  expect(recovered.mappings).toMatchObject([
    { pc: 0, instruction: { start_pc: 0, opcode: "0x60" } },
  ]);
});
