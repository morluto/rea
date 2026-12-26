import type { BinaryTarget } from "./binaryTargetTypes.js";

export const espAppTargetFixture = (
  slot: "factory" | "ota_0" = "factory",
): Extract<BinaryTarget, { format: "esp-app-program" }> => {
  const slotOffset = slot === "factory" ? 0x10000 : 0x20000;
  const sha256 = "a".repeat(64);
  const chosenApp = slot === "factory" ? "b" : "c";
  return {
    path: "/fixture/flash.bin",
    sha256,
    kind: "executable",
    format: "esp-app-program",
    architecture: "riscv",
    availableArchitectures: ["riscv"],
    bits: 32,
    byteOrder: "little",
    espFlash: { selected: true, flashOffset: 0, partitionTableOffset: 0x9000 },
    espApp: {
      manifest_id: `agm_${"a".repeat(64)}`,
      root_sha256: sha256,
      occurrence_id: `occ_${chosenApp.repeat(64)}`,
      logical_path: `partitions/${slot}.bin`,
      slot_sha256: "d".repeat(64),
      flash_offset: 0,
      table_address: 0x9000,
      slot_offset: slotOffset,
      slot_length: 0x10000,
      partition_size: 0x10000,
      image_end: 80,
      layout_limitations: [],
      image_limitations: [],
      chip: { target: "esp32c3", isa: "riscv", source: "image-header" },
      entry: 0x40380000,
      ranges: [
        {
          kind: "esp-image-segment",
          index: 0,
          classification: "loaded",
          load_addr: 0x40380000,
          data_len: 16,
          header_offset: 24,
          app_offset: 32,
          dump_offset: slotOffset + 32,
          flash_address: slotOffset + 32,
          sha256: "e".repeat(64),
        },
      ],
    },
  };
};
