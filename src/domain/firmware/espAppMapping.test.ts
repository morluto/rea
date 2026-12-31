import { expect, it } from "vitest";

import { inventoryArtifact } from "../../../tests/fixtures/artifactInventory.js";
import {
  appDescriptor,
  espImage,
  pattern,
} from "../../../tests/fixtures/espImage.js";
import { createTestTempFile } from "../../../tests/fixtures/temporaryDirectory.js";
import type { ArtifactInventoryResult } from "../artifactGraph.js";
import type { EspAppChip } from "./espAppChip.js";
import { hasMappableEspApp, selectEspAppMapping } from "./espAppMapping.js";
import { espFlashDump, partitionTable } from "./espFlash.fixture.js";

const origin = 0x8000;
const firstSlot = 0x1_0000;
const secondSlot = 0x2_0000;
const slotSize = 0x1_0000;
const code = { address: 0x4038_0000, data: pattern(16, 3) };
const mapped = { address: 0x4200_0020, data: pattern(16, 4) };
const app = espImage({
  segments: [code, { address: 0, data: Buffer.alloc(4) }, mapped],
});

const inventoryOf = async (
  secondApp: Buffer,
  capturedBytes = slotSize,
  flags = 0,
  firstApp = app,
) => {
  const dump = espFlashDump({
    size: secondSlot + capturedBytes,
    table: partitionTable([
      {
        label: "factory",
        type: 0,
        subtype: 0,
        offset: firstSlot,
        size: slotSize,
      },
      {
        label: "ota_0",
        type: 0,
        subtype: 0x10,
        offset: secondSlot,
        size: slotSize,
        flags,
      },
    ]),
    parts: [
      { at: firstSlot, bytes: firstApp },
      { at: secondSlot, bytes: secondApp },
    ],
  });
  const path = await createTestTempFile(
    "rea-esp-app-mapping-",
    "flash.bin",
    dump.subarray(origin),
  );
  return inventoryArtifact(path, {
    espFlashSelection: { flashOffset: origin, partitionTableOffset: origin },
  });
};

const occurrence = (inventory: ArtifactInventoryResult, path: string) =>
  inventory.occurrences.find(({ logical_path }) => logical_path === path)!;

const selectOta = (
  inventory: ArtifactInventoryResult,
  chip: EspAppChip = "esp32c3",
) =>
  selectEspAppMapping(inventory, {
    occurrenceId: occurrence(inventory, "partitions/ota_0.bin").occurrence_id,
    chip,
  });

it("binds identical slot data to distinct occurrences and coordinates", async () => {
  const inventory = await inventoryOf(app);
  const factory = occurrence(inventory, "partitions/factory.bin");
  const ota = occurrence(inventory, "partitions/ota_0.bin");
  expect(factory.artifact_id).toBe(ota.artifact_id);
  expect(factory.occurrence_id).not.toBe(ota.occurrence_id);
  const slotSha = inventory.nodes.find(
    (node) => node.artifact_id === ota.artifact_id,
  )!.sha256;

  for (const [slot, flash] of [
    [factory, firstSlot],
    [ota, secondSlot],
  ] as const) {
    const result = selectEspAppMapping(inventory, {
      occurrenceId: slot.occurrence_id,
      chip: "esp32c3",
    });
    expect(result).toMatchObject({
      ok: true,
      value: {
        manifest_id: inventory.manifest.manifest_id,
        root_sha256: inventory.manifest.root_sha256,
        occurrence_id: slot.occurrence_id,
        logical_path: slot.logical_path,
        slot_sha256: slotSha,
        flash_offset: origin,
        table_address: origin,
        slot_offset: flash - origin,
        slot_length: slotSize,
        partition_size: slotSize,
        image_end: app.length,
        layout_limitations: [],
        image_limitations: [],
        chip: { target: "esp32c3", isa: "riscv" },
        entry: code.address,
        ranges: [
          {
            index: 0,
            classification: "loaded",
            load_addr: code.address,
            data_len: code.data.length,
            app_offset: 32,
            dump_offset: flash - origin + 32,
            flash_address: flash + 32,
          },
          {
            index: 2,
            classification: "mapped",
            load_addr: mapped.address,
            data_len: mapped.data.length,
            app_offset: 68,
            dump_offset: flash - origin + 68,
            flash_address: flash + 68,
          },
        ],
      },
    });
  }

  expect(selectOta(inventory, "esp32c6")).toMatchObject({
    ok: false,
    error: { kind: "chip-mismatch", declaredChip: "esp32c3" },
  });
  expect(hasMappableEspApp(inventory)).toBe(true);
  expect(
    selectEspAppMapping(inventory, { occurrenceId: slotSha, chip: "esp32c3" }),
  ).toMatchObject({ ok: false, error: { kind: "invalid-occurrence" } });
});

it("preserves the stored range when a checksum-only app cannot be mapped", async () => {
  const inventory = await inventoryOf(
    espImage({ segments: [code], hashAppended: false }),
  );
  expect(selectOta(inventory)).toMatchObject({
    ok: false,
    error: {
      kind: "image-integrity",
      message: expect.stringMatching(
        /not-appended.*occurrences.*source_location/u,
      ),
    },
  });
  expect(occurrence(inventory, "partitions/ota_0.bin").source_location).toEqual(
    {
      offset: secondSlot - origin,
      length: slotSize,
    },
  );
});

it("refuses a verified Xtensa app without suggesting a native load", async () => {
  const xtensa = espImage({
    chipId: 0,
    entry: 0x4008_0000,
    segments: [{ ...code, address: 0x4008_0000 }],
  });
  const inventory = await inventoryOf(xtensa, slotSize, 0, xtensa);
  expect(selectOta(inventory)).toMatchObject({
    ok: false,
    error: {
      kind: "unsupported-chip",
      message: expect.stringMatching(/declares esp32\..*esp32c3/u),
    },
  });
  expect(hasMappableEspApp(inventory)).toBe(false);
});

it("keeps a verified image in a partially captured partition", async () => {
  const captured = app.length + 16;
  const inventory = await inventoryOf(app, captured);

  expect(selectOta(inventory)).toMatchObject({
    ok: true,
    value: {
      slot_length: captured,
      partition_size: slotSize,
      image_end: app.length,
      image_limitations: expect.arrayContaining([
        expect.stringContaining("signature blocks may be missing"),
      ]),
    },
  });
});

it("maps the current image in a slot that still holds bytes of a larger update", async () => {
  const leftover = Buffer.concat([app, Buffer.alloc(32, 0xff), pattern(64, 9)]);
  const inventory = await inventoryOf(leftover);
  const clean = await inventoryOf(app);
  const mapped = selectOta(inventory);
  const expected = selectOta(clean);
  if (!mapped.ok || !expected.ok) throw new Error("Expected two mapped apps");
  expect(mapped.value.ranges).toEqual(expected.value.ranges);
  expect(mapped.value.image_end).toBe(app.length);
  expect(mapped.value.image_limitations).toEqual([
    expect.stringContaining(
      `after the ESP image, in 1 range(s) from offset 0x${(app.length + 32).toString(16)}`,
    ),
  ]);
});

const nvs = { label: "nvs", type: 1, subtype: 2, offset: 0x9000, size: 0x4000 };
const ota = {
  label: "ota_0",
  type: 0,
  subtype: 0x10,
  offset: secondSlot,
  size: slotSize,
};
const beyondDump = {
  label: "spiffs",
  type: 1,
  subtype: 0x82,
  offset: 0x4_0000,
  size: slotSize,
};

it.each([
  {
    name: "none for a confirmed layout with a partition outside the dump",
    dump: {
      table: partitionTable([nvs, ota, beyondDump]),
      bootloader: { at: 0, bytes: app },
    },
    selection: {},
    expected: [],
  },
  {
    name: "a rejected table and an assumed dump start",
    dump: { table: partitionTable([nvs, ota], { md5: "corrupt" }) },
    selection: {},
    expected: [/dump starts at flash 0x0/u, /MD5 .* rejects the table/u],
  },
  {
    name: "a table found by scanning",
    dump: {
      table: partitionTable([ota]),
      tableAt: 0xa000,
      bootloader: { at: 0, bytes: app },
    },
    selection: {},
    expected: [/0xa000 was found by scanning/u],
  },
  {
    name: "an image that contradicts the supplied dump start",
    dump: {
      table: partitionTable([nvs, ota]),
      bootloader: { at: 0x1000, bytes: app },
    },
    selection: { flashOffset: 0, partitionTableOffset: 0x8000 },
    expected: [/image is at flash 0x1000, but its ROM loads .* 0x0/u],
  },
  {
    name: "a partition that overlaps the selected slot",
    dump: {
      table: partitionTable([
        nvs,
        ota,
        { ...beyondDump, offset: secondSlot + 0x8000 },
      ]),
      bootloader: { at: 0, bytes: app },
    },
    selection: {},
    expected: [/spiffs\.bin .* overlaps partitions\/ota_0\.bin/u],
  },
])("carries layout caveats: $name", async ({ dump, selection, expected }) => {
  const path = await createTestTempFile(
    "rea-esp-app-layout-",
    "flash.bin",
    espFlashDump({
      size: secondSlot + slotSize,
      parts: [{ at: secondSlot, bytes: app }],
      ...dump,
    }),
  );
  const inventory = await inventoryArtifact(path, {
    espFlashSelection: selection,
  });
  const selected = selectOta(inventory);
  if (!selected.ok) throw new Error(selected.error.message);
  const { layout_limitations: carried } = selected.value;
  expect(carried).toEqual(expected.map((text) => expect.stringMatching(text)));
  expect(inventory.limitations).toEqual(expect.arrayContaining(carried));
});

it("refuses a changed image and an occurrence that is not an app partition", async () => {
  const changed = Buffer.from(app);
  changed.writeUInt8(changed.readUInt8(32) ^ 1, 32);
  const inventory = await inventoryOf(changed);
  expect(selectOta(inventory)).toMatchObject({
    ok: false,
    error: { kind: "image-integrity" },
  });
  expect(
    selectEspAppMapping(inventory, {
      occurrenceId: inventory.occurrences.find(
        (row) => row.parent_occurrence_id === null,
      )!.occurrence_id,
      chip: "esp32c3",
    }),
  ).toMatchObject({ ok: false, error: { kind: "invalid-occurrence" } });
});

it.each([
  { length: 36, message: "Segment 0 has 4 of 16 bytes" },
  { length: app.length - 1, message: "complete appended SHA-256" },
])("refuses a short image with $length captured bytes", async (testCase) => {
  const inventory = await inventoryOf(app, testCase.length);

  expect(selectOta(inventory)).toMatchObject({
    ok: false,
    error: {
      kind: "short-image",
      message: expect.stringContaining(testCase.message),
    },
  });
  expect(
    selectEspAppMapping(inventory, {
      occurrenceId: occurrence(inventory, "partitions/factory.bin")
        .occurrence_id,
      chip: "esp32c3",
    }),
  ).toMatchObject({ ok: true });
});

it("refuses an encrypted partition even when its captured bytes parse as an app", async () => {
  const inventory = await inventoryOf(app, slotSize, 1);

  expect(selectOta(inventory)).toMatchObject({
    ok: false,
    error: { kind: "encrypted-partition" },
  });
});

it.each([
  {
    kind: "conflicting-load-ranges",
    image: espImage({
      segments: [code, { ...code, address: code.address + 4 }],
    }),
  },
  {
    kind: "unbacked-entry",
    image: espImage({
      segments: [code],
      entry: code.address + code.data.length,
    }),
  },
])("refuses an intact image with $kind", async ({ kind, image }) => {
  const inventory = await inventoryOf(image);

  expect(selectOta(inventory)).toMatchObject({ ok: false, error: { kind } });
});

it.each([
  { chip: "esp32c6", chipId: 0x0d },
  { chip: "esp32h2", chipId: 0x10 },
] as const)(
  "requires the entire $chip range to have known placement",
  async ({ chip, chipId }) => {
    const entry = 0x4080_0000;
    const select = async (address: number) =>
      selectOta(
        await inventoryOf(
          espImage({
            chipId,
            entry,
            segments: [
              { ...code, address: entry },
              { ...mapped, address },
            ],
          }),
        ),
        chip,
      );

    expect(await select(0x421f_fff0)).toMatchObject({
      ok: true,
      value: {
        ranges: [
          { classification: "loaded", load_addr: entry },
          { classification: "mapped", load_addr: 0x421f_fff0, data_len: 16 },
        ],
      },
    });
    expect(await select(0x421f_fffc)).toMatchObject({
      ok: false,
      error: {
        kind: "unknown-segment",
        message: expect.stringContaining("0x42200000"),
      },
    });
  },
);

it.each([
  { chip: "esp32c6", chipId: 0x0d, log2: 16, crosses: true },
  { chip: "esp32h2", chipId: 0x10, log2: 14, crosses: true },
  { chip: "esp32c6", chipId: 0x0d, log2: 13, crosses: false },
  { chip: "esp32c6", chipId: 0x0d, log2: 0, crosses: false },
] as const)(
  "maps a $chip segment past 0x42200000 only when its app declares pages that cover it (2^$log2)",
  async ({ chip, chipId, log2, crosses }) => {
    const entry = 0x4080_0000;
    const descriptor = appDescriptor({ mmuPageSizeLog2: log2 });
    const address = 0x4220_0000 - 16;
    const result = selectOta(
      await inventoryOf(
        espImage({
          chipId,
          entry,
          segments: [
            { address, data: descriptor },
            { ...code, address: entry },
          ],
        }),
      ),
      chip,
    );
    if (!crosses) {
      expect(result).toMatchObject({
        ok: false,
        error: {
          kind: "unknown-segment",
          message: expect.stringContaining("0x42200000"),
        },
      });
      return;
    }
    expect(result).toMatchObject({
      ok: true,
      value: {
        mmu_page_bytes: 2 ** log2,
        ranges: [
          {
            classification: "mapped",
            load_addr: address,
            data_len: descriptor.length,
          },
          { classification: "loaded", load_addr: entry },
        ],
      },
    });
  },
);

it.each([
  { start: 0x427f_fffc, boundary: "0x42800000" },
  { start: 0x41ff_fffc, boundary: "0x42000000" },
])(
  "does not extend a single C3 placement across $boundary",
  async ({ start, boundary }) => {
    const inventory = await inventoryOf(
      espImage({ segments: [code, { ...mapped, address: start }] }),
    );
    expect(selectOta(inventory)).toMatchObject({
      ok: false,
      error: {
        kind: "unknown-segment",
        message: expect.stringContaining(boundary),
      },
    });
  },
);
