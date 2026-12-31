import { writeFile } from "node:fs/promises";
import { expect, it } from "vitest";

import { parseBinaryTarget } from "../../../src/application/BinaryTargetResolver.js";
import { ArtifactProvider } from "../../../src/artifacts/ArtifactProvider.js";
import {
  openBinaryInputSchema,
  openBinaryTargetSelection,
} from "../../../src/contracts/sessionLifecycleInputs.js";
import {
  espFlashDump,
  partitionTable,
} from "../../../src/domain/firmware/espFlash.fixture.js";
import { binaryTargetIdentity } from "../../../src/domain/targetIdentity.js";
import { targetSelectionInputs } from "../../../src/domain/targetSelectionInputs.js";
import { inventoryArtifact } from "../../fixtures/artifactInventory.js";
import { espImage, pattern } from "../../fixtures/espImage.js";
import { createTestTempFile } from "../../fixtures/temporaryDirectory.js";
import { expectResultValue } from "../../support/expectResultValue.js";
import { sha256 } from "../../support/sha256.js";

const code = Buffer.from("1300000067800000", "hex");
const data = pattern(0x1_0000, 12);
const flash = { flashOffset: 0x8000, partitionTableOffset: 0x8000 };
const fixture = async (
  entry = 0x4038_0000,
  chipId = 5,
  address = 0x4038_0000,
) => {
  const app = espImage({
    entry,
    chipId,
    segments: [
      { address: 0x4200_0020, data },
      { address: 0, data: Buffer.alloc(4) },
      { address, data: code },
    ],
  });
  const bytes = espFlashDump({
    size: 0x5_0000,
    table: partitionTable([
      {
        label: "factory",
        type: 0,
        subtype: 0,
        offset: 0x1_0000,
        size: 0x2_0000,
      },
      {
        label: "ota_0",
        type: 0,
        subtype: 0x10,
        offset: 0x3_0000,
        size: 0x2_0000,
      },
    ]),
    parts: [
      { at: 0x1_0000, bytes: app },
      { at: 0x3_0000, bytes: app },
    ],
  }).subarray(flash.flashOffset);
  const path = await createTestTempFile("rea-esp-program-", "flash.bin", bytes);
  const inventory = await inventoryArtifact(path, { espFlashSelection: flash });
  const request = (slot: string) => ({
    path,
    format: "esp-app-program",
    chip: "esp32c3",
    occurrence_id: inventory.occurrences.find(
      (row) => row.logical_path === `partitions/${slot}.bin`,
    )!.occurrence_id,
    flash_offset: "0x8000",
    partition_table_offset: "0x8000",
  });
  return { bytes, path, request, inventory };
};

const open = async (input: unknown) => {
  const parsed = openBinaryInputSchema.parse(input);
  return parseBinaryTarget(parsed.path, openBinaryTargetSelection(parsed));
};

it("opens exactly one ESP app and still inventories the original dump", async () => {
  const { bytes, request, inventory } = await fixture();
  for (const [slot, offset] of [
    ["factory", 0x8000],
    ["ota_0", 0x2_8000],
  ] as const) {
    const input = request(slot);
    const target = expectResultValue(await open(input));
    expect(target).toMatchObject({
      sha256: sha256(bytes),
      format: "esp-app-program",
      kind: "executable",
      architecture: "riscv",
      espFlash: { selected: true, ...flash },
      espApp: {
        occurrence_id: input.occurrence_id,
        slot_offset: offset,
        entry: 0x4038_0000,
        root_sha256: sha256(bytes),
        manifest_id: inventory.manifest.manifest_id,
        ranges: [
          { index: 0, dump_offset: offset + 32, sha256: sha256(data) },
          {
            index: 2,
            dump_offset: offset + 32 + data.length + 20,
            sha256: sha256(code),
          },
        ],
      },
    });
    const client = new ArtifactProvider({}).createClient(target);
    try {
      const observed = expectResultValue(
        await client.execute("inventory_artifact", {}),
      );
      expect(observed.subject).toMatchObject({
        format: "esp-flash-image",
        sha256: sha256(bytes),
        selection: {
          kind: "esp-flash",
          flash_offset: flash.flashOffset,
          partition_table_offset: flash.partitionTableOffset,
        },
      });
      expect(observed.result).toMatchObject({ manifest: inventory.manifest });
    } finally {
      expectResultValue(await client.close());
    }
  }
});

it.each([
  { chip: "esp32c6", chipId: 0x0d, other: "esp32h2" },
  { chip: "esp32h2", chipId: 0x10, other: "esp32c6" },
])(
  "keeps the selected $chip occurrence and offsets when reopening",
  async ({ chip, chipId, other }) => {
    const entry = 0x4080_0000;
    const { request, path } = await fixture(entry, chipId, entry);
    const input = { ...request("ota_0"), chip };
    const target = expectResultValue(await open(input));
    const identity = binaryTargetIdentity(target);
    expect(identity.selection).toEqual({
      kind: "esp-app",
      version: 1,
      occurrence_id: input.occurrence_id,
      chip,
      flash_offset: 0x8000,
      partition_table_offset: 0x8000,
    });
    expect(target).toMatchObject({
      architecture: "riscv",
      espApp: { entry, slot_offset: 0x2_8000, chip: { target: chip } },
    });
    const reopened = expectResultValue(
      await open({ path, ...targetSelectionInputs(target) }),
    );
    expect(binaryTargetIdentity(reopened)).toEqual(identity);
    expect(await open({ ...input, chip: other })).toMatchObject({
      ok: false,
      error: {
        constraint: "load_selection_rejected",
        field: "chip",
        diagnostics: {
          reason: "chip-mismatch",
          occurrence_id: input.occurrence_id,
        },
        remediationAction: expect.stringContaining(`chip=${chip}`),
      },
    });
  },
);

it("requires the selected chip and occurrence and refuses stale selections before launch", async () => {
  const { request, path, bytes } = await fixture();
  const input = request("factory");
  for (const change of [
    { occurrence_id: undefined },
    { chip: undefined },
    { chip: "esp32c2" },
    { architecture: "arm" },
    { format: "esp-flash-image" },
    { entry_point: "0x4000" },
    { base_address: "0x0" },
  ])
    expect(
      openBinaryInputSchema.safeParse({ ...input, ...change }).success,
    ).toBe(false);
  bytes[bytes.length - 1] = 0;
  await writeFile(path, bytes);
  expect(await open(input)).toMatchObject({
    ok: false,
    error: {
      constraint: "load_selection_rejected",
      field: "occurrence_id",
      remediationAction: expect.stringMatching(
        /open_binary .* format esp-flash-image .* then run inspect_artifact/u,
      ),
      related: { parameters: expect.arrayContaining(["occurrence_id"]) },
    },
  });
});

it("refuses an unaligned RISC-V entry even within a verified range", async () => {
  const { request } = await fixture(0x4038_0001);
  expect(await open(request("ota_0"))).toMatchObject({
    ok: false,
    error: { constraint: "file_format_rejected" },
  });
});

it("names the supported chips when the selected app declares another one", async () => {
  const { request } = await fixture(0x4038_0000, 0);
  expect(await open(request("factory"))).toMatchObject({
    ok: false,
    error: {
      constraint: "file_format_rejected",
      diagnostics: { reason: "unsupported-chip" },
      remediationAction: expect.stringContaining("esp32c3, esp32c6, esp32h2"),
    },
  });
});

it("explains that a standalone app image is not a flash dump", async () => {
  const { request } = await fixture();
  const path = await createTestTempFile(
    "rea-esp-app-only-",
    "app.bin",
    espImage({ segments: [{ address: 0x4038_0000, data: code }] }),
  );
  expect(await open({ ...request("factory"), path })).toMatchObject({
    ok: false,
    error: {
      remediationAction: expect.stringMatching(
        /whole ESP flash dump.*standalone app image/u,
      ),
    },
  });
});
