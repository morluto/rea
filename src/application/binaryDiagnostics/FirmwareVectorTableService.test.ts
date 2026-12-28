import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { FirmwareVectorTableService } from "./FirmwareVectorTableService.js";
import { FIRMWARE_VECTOR_TABLE_PROVIDER } from "../../domain/investigationProviders.js";
import type { FirmwareVectorTable } from "../../domain/firmware/firmwareVectorTable.js";
import { ok } from "../../domain/result.js";
import type { FirmwareVectorTablePort } from "../../ports/binaryDiagnostics/FirmwareVectorTablePort.js";

const sampleArmReport = (
  path: string,
  vectorTableOffset: number,
): FirmwareVectorTable => ({
  artifact: {
    path,
    sha256: "e".repeat(64),
    bytes: 256,
  },
  architecture: "armv7-m",
  base_address: "0x8000000",
  vector_table_offset: vectorTableOffset,
  vector_table_address: `0x${(0x08000000 + vectorTableOffset).toString(16)}`,
  vtor_aligned: vectorTableOffset % 128 === 0,
  examined_entries: 4,
  table_file_range: { start: vectorTableOffset, end: vectorTableOffset + 16 },
  coverage: {
    status: "partial",
    examined_bytes: 16,
    available_from_offset_bytes: 256 - vectorTableOffset,
  },
  initial_stack_pointer: "0x20010000",
  reset_code_address: "0x8000100",
  trap_entry_address: null,
  riscv_table_shape: null,
  avr_slot_bytes: null,
  arm_entries: [],
  active_arm_entry_count: 0,
  arm_ar_slots: [],
  recognized_arm_ar_slot_count: 0,
  riscv_slots: [],
  recognized_riscv_slot_count: 0,
  avr_slots: [],
  recognized_avr_slot_count: 0,
  m68k_entries: [],
  active_m68k_entry_count: 0,
  shared_handler_groups: [],
  svd_interrupts: {
    supplied: true,
    mapped_irq_count: 0,
    ambiguous_irq_count: 0,
    unmapped_active_irq_count: 0,
  },
  anomalies: [],
  limitations: ["Decoded 4 slots up to max_entries."],
});

describe("FirmwareVectorTableService", () => {
  it("refuses a provider report whose stored slot counts disagree with its slots", async () => {
    const mockPort: FirmwareVectorTablePort = {
      identity: FIRMWARE_VECTOR_TABLE_PROVIDER,
      inspect: async (input) =>
        ok({
          ...sampleArmReport(input.path, input.vector_table_offset),
          active_arm_entry_count: 1,
        }),
    };
    const res = await new FirmwareVectorTableService(mockPort).inspect({
      path: "/tmp/stm32.bin",
      architecture: "armv7-m",
      base_address: "0x08000000",
    });
    expect(res).toMatchObject({
      ok: false,
      error: {
        _tag: "AnalysisOutputError",
        message: expect.stringContaining("malformed output"),
      },
    });
  });

  it("records sha256-bound Evidence, file-offset-range location, hashed svd_xml provenance, and omits defaulted controls", async () => {
    const mockPort: FirmwareVectorTablePort = {
      identity: FIRMWARE_VECTOR_TABLE_PROVIDER,
      inspect: async (input) =>
        ok(sampleArmReport(input.path, input.vector_table_offset)),
    };

    const service = new FirmwareVectorTableService(mockPort);
    const xml = "<device><peripherals/></device>";
    const res = await service.inspect({
      path: "/tmp/stm32.bin",
      architecture: "armv7-m",
      base_address: "0x08000000",
      svd_xml: xml,
    });

    if (!res.ok) throw res.error;
    expect(res.value.operation).toBe("inspect_firmware_vector_table");
    expect(res.value.subject.identity).toMatchObject({
      kind: "file",
      sha256: "e".repeat(64),
    });
    expect(res.value.parameters).toEqual({
      path: "/tmp/stm32.bin",
      architecture: "armv7-m",
      base_address: "0x08000000",
      svd_xml_sha256: createHash("sha256").update(xml).digest("hex"),
    });
    expect(res.value.locations).toEqual([
      { kind: "artifact-path", path: "/tmp/stm32.bin" },
      { kind: "file-offset-range", start: 0, end: 16 },
    ]);
    expect(res.value.limitations).toEqual([
      "Decoded 4 slots up to max_entries.",
      "Inline svd_xml UTF-8 text is not retained in Evidence and is unavailable from this record; parameters.svd_xml_sha256 records the SHA-256 digest of the caller-supplied svd_xml.",
    ]);

    const withoutSvd = await service.inspect({
      path: "/tmp/stm32.bin",
      architecture: "armv7-m",
      base_address: "0x08000000",
    });
    if (!withoutSvd.ok) throw withoutSvd.error;
    expect(withoutSvd.value.limitations).toEqual([
      "Decoded 4 slots up to max_entries.",
    ]);
  });
});
