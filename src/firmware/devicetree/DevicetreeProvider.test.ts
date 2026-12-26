import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { inspectDevicetreeInputSchema } from "../../domain/firmware/devicetree.js";
import { createTestTempDirectory } from "../../../tests/fixtures/temporaryDirectory.js";
import { DevicetreeProvider } from "./DevicetreeProvider.js";

const FDT_MAGIC = Buffer.from([0xd0, 0x0d, 0xfe, 0xed]);
let provider: DevicetreeProvider | undefined;

afterEach(async () => {
  await provider?.close();
  provider = undefined;
});

const inspect = async (name: string, bytes: Buffer) => {
  const root = await createTestTempDirectory("rea-dtb-cut-magic-");
  const path = join(root, name);
  await writeFile(path, bytes);
  provider = new DevicetreeProvider();
  return provider.inspect(inspectDevicetreeInputSchema.parse({ path }));
};

it.each([1, 2, 3])(
  "reports a DTB that ends after %i bytes of its FDT magic as a truncated header",
  async (availableBytes) => {
    const result = await inspect(
      "cut.dtb",
      FDT_MAGIC.subarray(0, availableBytes),
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toMatchObject({
      _tag: "AnalysisTargetFailureError",
      failure: {
        kind: "truncated",
        format: "devicetree",
        offset: 0,
        field: "header",
        extent: { availableBytes, requiredBytes: 28 },
      },
    });
  },
);

it.each([
  ["a short file", Buffer.from([0xd0, 0x0d, 0xfe, 0xee])],
  [
    "a longer file",
    Buffer.concat([Buffer.from([0xd0, 0x0e]), Buffer.alloc(38)]),
  ],
  ["an empty file", Buffer.alloc(0)],
  ["a 27-byte zero file", Buffer.alloc(27)],
  ["a 28-byte zero file", Buffer.alloc(28)],
])(
  "reports %s that differs from the FDT magic as unsupported, not truncated",
  async (_label, bytes) => {
    const result = await inspect("other.dtb", bytes);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toMatchObject({
      _tag: "AnalysisTargetFailureError",
      failure: {
        kind: "unsupported",
        detail: "Not a flattened devicetree blob",
      },
    });
  },
);
