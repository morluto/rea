import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { ArtifactProvider } from "../../../src/artifacts/ArtifactProvider.js";
import { espFlashDump } from "../../../src/domain/firmware/espFlash.fixture.js";
import { createTestBinarySession } from "../../fixtures/binarySession.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";

it.each([
  {
    name: "default table",
    tableAt: 0x8000,
    cutAt: 0x800a,
    entryAt: 0x8000,
    options: {},
  },
  {
    name: "second entry",
    tableAt: 0x8000,
    cutAt: 0x802a,
    entryAt: 0x8020,
    options: {},
  },
  {
    name: "explicit table in a shifted dump",
    tableAt: 0x7000,
    cutAt: 0x700a,
    entryAt: 0x7000,
    options: {
      loadSelection: { format: "esp-flash-image" },
      espFlash: { flashOffset: 0x1000, partitionTableOffset: 0x8000 },
    },
  },
] as const)(
  "reports the byte extent of a cut ESP flash $name",
  async ({ tableAt, cutAt, entryAt, options }) => {
    const root = await createTestTempDirectory("rea-esp-flash-short-table-");
    const path = join(root, "flash.bin");
    await writeFile(path, espFlashDump({ tableAt }).subarray(0, cutAt));
    const session = createTestBinarySession(new ArtifactProvider({}));
    onTestFinished(async () => {
      await session.close();
    });
    expect((await session.open(path, options)).ok).toBe(true);
    expect(await session.execute("inspect_artifact", {})).toMatchObject({
      ok: false,
      error: {
        _tag: "AnalysisTargetFailureError",
        failure: {
          kind: "truncated",
          format: "esp-flash-image",
          field: "partition_table",
          offset: entryAt,
          extent: { availableBytes: 10, requiredBytes: 32 },
        },
      },
    });
  },
);

it("does not infer a cut entry when the image ends between entries", async () => {
  const root = await createTestTempDirectory("rea-esp-flash-between-entries-");
  const path = join(root, "flash.bin");
  await writeFile(path, espFlashDump().subarray(0, 0x8020));
  const session = createTestBinarySession(new ArtifactProvider({}));
  onTestFinished(async () => {
    await session.close();
  });
  expect(await session.open(path)).toMatchObject({ ok: false });
});
