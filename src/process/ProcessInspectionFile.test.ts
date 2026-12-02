import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { createTestTempDirectory } from "../../tests/fixtures/temporaryDirectory.js";
import { readProcessInspectionFile } from "./ProcessInspectionFile.js";

it.runIf(process.platform === "linux")(
  "bounds transient chunk allocation across a short procfs metadata scan",
  async () => {
    const expected = await readFile("/proc/self/comm", "utf8");
    const records = 128;
    const allocate = Buffer.allocUnsafe;
    let allocated = 0;
    const meter = vi.spyOn(Buffer, "allocUnsafe").mockImplementation((bytes) => {
      allocated += bytes;
      return allocate(bytes);
    });
    try {
      for (let index = 0; index < records; index++)
        expect(await readProcessInspectionFile("/proc/self/comm")).toBe(expected);
    } finally {
      meter.mockRestore();
    }
    expect(allocated).toBeLessThanOrEqual(records * 8 * 1024);
  },
);

it.each([
  { name: "empty", text: "" },
  { name: "multi-chunk Unicode and NUL metadata", text: "x".repeat(4095) + "Ω" + String.fromCharCode(0) + "VALUE=" + "🚀".repeat(20000) },
])("reads complete $name through the owned descriptor", async ({ text }) => {
  const root = await createTestTempDirectory("rea-procfs-record-");
  const path = join(root, "metadata");
  await writeFile(path, text);
  expect(await readProcessInspectionFile(path)).toBe(text);
});
