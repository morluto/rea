import { describe, expect, it } from "vitest";
import { projectFirmwareRegisterBitfieldsView } from "../../domain/analysisView/firmwareRegisterBitfieldsView.js";
import type { FirmwareRegisterBitfieldsReport } from "../../domain/firmware/firmwareRegisterBitfields.js";
import { jsonValueByteLength } from "../../domain/jsonValueByteLength.js";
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

  it("bounds summary and page header previews when touched_field_names exceed 32 KiB while preserving full retained rows", async () => {
    const manyNames = Array.from(
      { length: 1000 },
      (_, i) =>
        `FIELD_LONG_IDENTIFIER_${String(i).padStart(4, "0")}_ABCDEFGHIJKLMNOPQRSTUVWXYZ`,
    );
    const svc = new FirmwareRegisterBitfieldsService({
      identity: FIRMWARE_REGISTER_BITFIELDS_PROVIDER,
      inspect: async (input) =>
        ok({
          ...sampleReport(input.path),
          touched_svd_registers: [
            {
              target_address: "0x40021000",
              peripheral_name: "RCC",
              register_name: "CR",
              access_count: 1,
              touched_field_names: manyNames,
            },
          ],
        }),
    });
    const evRes = await svc.inspect({
      path: "/fw/stm32.bin",
      architecture: "arm-thumb",
      base_address: "0x08000000",
    });
    expect(evRes.ok).toBe(true);
    if (!evRes.ok) return;

    const parent = {
      evidenceId: evRes.value.evidence_id,
      operation: evRes.value.operation,
      predicateType: evRes.value.predicate_type,
      normalizedResult: evRes.value.normalized_result,
      limitations: evRes.value.limitations,
    };
    const summaryRes = projectFirmwareRegisterBitfieldsView(parent, {
      kind: "summary",
    });
    expect(summaryRes.ok).toBe(true);
    if (summaryRes.ok && summaryRes.value.kind === "summary") {
      expect(jsonValueByteLength(summaryRes.value)).toBeLessThan(4_096);
      expect(summaryRes.value.summary.top_touched_registers[0]).toMatchObject({
        touched_field_count: 1000,
      });
      expect(
        summaryRes.value.summary.top_touched_registers[0]
          ?.sample_touched_field_names,
      ).toHaveLength(8);
    }

    const pageRequest = {
      kind: "firmware-register-bitfields",
      collection: "touched_svd_registers",
      offset: 0,
      limit: 1,
    } as const;
    const pageRes = projectFirmwareRegisterBitfieldsView(parent, pageRequest);
    expect(pageRes.ok).toBe(true);
    if (pageRes.ok && pageRes.value.kind === "firmware-register-bitfields") {
      const firstRow = pageRes.value.items[0] as {
        readonly touched_field_names: readonly string[];
      };
      expect(firstRow.touched_field_names).toHaveLength(1000);
    }
    await svc.close();
  });
});
