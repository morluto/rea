import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { elfFixture } from "../../tests/fixtures/gpu/codeObjects.js";
import { createTestTempDirectory } from "../../tests/fixtures/temporaryDirectory.js";
import { GpuCodeObjectsProvider } from "./GpuCodeObjectsProvider.js";

it("names gfx1260 from the ELF processor flags of a code object without notes", async () => {
  const root = await createTestTempDirectory("rea-amdgpu-processor-");
  const path = join(root, "code-object.elf");
  const bytes = elfFixture(224, []);
  bytes.writeUInt32LE(0x60, 48);
  await writeFile(path, bytes);
  const provider = new GpuCodeObjectsProvider();
  onTestFinished(() => provider.close());

  const result = await provider.inspect({ path, analysis: "kernels" });

  if (!result.ok) throw result.error;
  expect(result.value.objects).toHaveLength(1);
  expect(result.value.objects[0]).toMatchObject({
    target: "gfx1260",
    amd_target_metadata: { processor: "gfx1260" },
  });
});

it.each([
  ["gfx940", 0x40],
  ["gfx941", 0x4b],
] as const)(
  "names %s from the ELF processor flags of a code object without notes",
  async (target, flags) => {
    const root = await createTestTempDirectory("rea-amdgpu-processor-");
    const path = join(root, "code-object.elf");
    const bytes = elfFixture(224, []);
    bytes.writeUInt32LE(flags, 48);
    await writeFile(path, bytes);
    const provider = new GpuCodeObjectsProvider();
    onTestFinished(() => provider.close());

    const result = await provider.inspect({ path, analysis: "kernels" });

    if (!result.ok) throw result.error;
    expect(result.value.objects).toHaveLength(1);
    expect(result.value.objects[0]).toMatchObject({
      target,
      amd_target_metadata: { processor: target },
    });
  },
);
