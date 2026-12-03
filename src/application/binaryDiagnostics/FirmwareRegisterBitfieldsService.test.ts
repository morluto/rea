import { describe, expect, it } from "vitest";
import type { FirmwareRegisterBitfieldsReport } from "../../domain/firmware/firmwareRegisterBitfields.js";
import { FIRMWARE_REGISTER_BITFIELDS_PROVIDER } from "../../domain/investigationProviders.js";
import { ok } from "../../domain/result.js";
import { sha256Hex } from "../../kernel/sha256Hex.js";
import { FirmwareRegisterBitfieldsService } from "./FirmwareRegisterBitfieldsService.js";

const sampleReport = (path: string): FirmwareRegisterBitfieldsReport => ({
  artifact: {
    path,
    sha256: "a".repeat(64),
    size_bytes: 32,
  },
  architecture: "arm-thumb",
  base_address: "0x8000000",
  scan_range: { start: 0, end: 32 },
  coverage: {
    status: "complete",
    examined_bytes: 32,
    available_from_offset_bytes: 32,
  },
  svd_slicing: {
    supplied: true,
    total_svd_registers_parsed: 3,
    touched_svd_registers_retained: 1,
  },
  operations: [],
  touched_svd_registers: [
    {
      target_address: "0x40021000",
      peripheral_name: "RCC",
      register_name: "CR",
      access_count: 1,
      touched_field_names: ["HSEON"],
    },
  ],
  anomalies: [],
  counts: {
    operation_count: 0,
    rmw_operation_count: 0,
    poll_loop_count: 0,
    touched_register_count: 1,
    anomaly_count: 0,
  },
  limitations: ["Static Micro-IR register bitfield decode."],
});

describe("FirmwareRegisterBitfieldsService", () => {
  it("hashes inline svd_xml and retains completed Evidence on late cancellation", async () => {
    const inlineSvd = "<device><name>DEMO</name></device>";
    const okSvc = new FirmwareRegisterBitfieldsService({
      identity: FIRMWARE_REGISTER_BITFIELDS_PROVIDER,
      inspect: async (input) => ok(sampleReport(input.path)),
    });
    const res = await okSvc.inspect({
      path: "/fw/stm32.bin",
      architecture: "arm-thumb",
      base_address: "0x08000000",
      svd_xml: inlineSvd,
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.value.parameters).not.toHaveProperty("svd_xml");
    expect(res.value.parameters).toMatchObject({
      path: "/fw/stm32.bin",
      svd_xml_sha256: sha256Hex(inlineSvd),
    });
    await okSvc.close();

    const controller = new AbortController();
    const cancelSvc = new FirmwareRegisterBitfieldsService({
      identity: FIRMWARE_REGISTER_BITFIELDS_PROVIDER,
      inspect: async (input) => {
        controller.abort(new Error("late cancel"));
        return ok(sampleReport(input.path));
      },
    });
    const cancelRes = await cancelSvc.inspect(
      {
        path: "/fw/stm32.bin",
        architecture: "arm-thumb",
        base_address: "0x08000000",
        svd_xml: inlineSvd,
      },
      { signal: controller.signal },
    );
    expect(cancelRes.ok).toBe(false);
    if (cancelRes.ok) return;
    expect(cancelRes.error._tag).toBe("AnalysisCancelledError");
    expect(cancelRes.error.partialObservation).toMatchObject({
      operation: "inspect_firmware_register_bitfields",
    });
    await cancelSvc.close();
  });
});
