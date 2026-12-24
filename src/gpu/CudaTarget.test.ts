import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import {
  cubinFixture,
  cudaFixture,
} from "../../tests/fixtures/gpu/codeObjects.js";
import { createTestTempDirectory } from "../../tests/fixtures/temporaryDirectory.js";
import { GpuCodeObjectsProvider } from "./GpuCodeObjectsProvider.js";

const inspectFile = async (bytes: Buffer) => {
  const path = join(await createTestTempDirectory("rea-cuda-target-"), "input");
  await writeFile(path, bytes);
  const provider = new GpuCodeObjectsProvider();
  onTestFinished(() => provider.close());
  const result = await provider.inspect({ path, analysis: "kernels" });
  if (!result.ok) throw result.error;
  return result.value;
};

it.each([
  [75, "0x06004b04"],
  [80, "0x06005004"],
  [86, "0x06005604"],
  [89, "0x06005904"],
  [90, "0x06005a04"],
  [100, "0x0600640a"],
])(
  "names CUDA OS ABI 0x41 target sm_%d from header flags %s",
  async (architecture, flags) => {
    const cubin = cubinFixture({ osAbi: 0x41, flags: Number(flags) });
    const target = `sm_${architecture}`;
    const expected = {
      target,
      payload_target: target,
      inspection: "complete",
      cuda_target_header: { os_abi: 0x41, flags },
      limitations: [],
    };
    const standalone = await inspectFile(cubin);
    const fatbin = await inspectFile(
      cudaFixture("none", [{ kind: 2, target: architecture, bytes: cubin }]),
    );
    expect(standalone.objects).toMatchObject([
      { ...expected, target_consistency: "single-source" },
    ]);
    expect(fatbin.objects).toMatchObject([
      { ...expected, target_consistency: "base-only" },
    ]);
    for (const { coverage, kernels } of [standalone, fatbin]) {
      expect(coverage).toMatchObject({
        discovery: "complete",
        payloads: "complete",
      });
      expect(kernels).toHaveLength(1);
      expect(kernels[0]!.limitations.join(" ")).not.toContain(
        "target encoding is unknown",
      );
    }
  },
);

it.each([
  ["a nonzero byte above the architecture", "0x06015a04"],
  ["an architecture number below sm_10", "0x06000904"],
])("keeps the target unknown for %s", async (_name, flags) => {
  const { objects, kernels } = await inspectFile(
    cubinFixture({ osAbi: 0x41, flags: Number(flags) }),
  );
  expect(objects).toMatchObject([
    {
      target: null,
      payload_target: null,
      target_consistency: "unknown",
      inspection: "partial",
      cuda_target_header: { os_abi: 0x41, flags },
    },
  ]);
  expect(kernels[0]!.limitations.join(" ")).toContain(
    "target encoding is unknown",
  );
});
