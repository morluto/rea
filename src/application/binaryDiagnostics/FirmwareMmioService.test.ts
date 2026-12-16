import { describe, expect, it } from "vitest";
import { AnalysisCancelledError } from "../../domain/analysisErrorCore.js";
import { FirmwareMmioService } from "./FirmwareMmioService.js";
import { FIRMWARE_MMIO_PROVIDER } from "../../domain/investigationProviders.js";
import { decodeLimit } from "../../domain/parseFailure.js";
import { parseLimitConstraint } from "../../domain/parseFailureAnalysisError.js";
import {
  firmwareMmioBudgetLimit,
  type FirmwareMmioReport,
} from "../../domain/firmware/firmwareMmio.js";
import { err, ok } from "../../domain/result.js";
import type { FirmwareMmioPort } from "../../ports/binaryDiagnostics/FirmwareMmioPort.js";

const sampleReport = (
  path: string,
  scanOffset: number,
): FirmwareMmioReport => ({
  artifact: {
    path,
    sha256: "f".repeat(64),
    bytes: 256,
  },
  architecture: "riscv32",
  base_address: "0x8000000",
  mmio_only: true,
  scan_range: { start: scanOffset, end: scanOffset + 16 },
  coverage: {
    status: "partial",
    available_from_offset_bytes: 256 - scanOffset,
  },
  decoder: {
    kind: "split_immediate",
    decoded_instructions: 4,
    max_window_instructions: 16,
  },
  counts: {
    candidate_accesses: 0,
    mmio_accesses: 0,
    loads: 0,
    stores: 0,
    address_materializations: 0,
  },
  svd_profile: {
    supplied: true,
    peripheral_count: 0,
    matched_access_count: 0,
    exact_register_match_count: 0,
  },
  accesses: [],
  peripheral_groups: [],
  anomalies: [],
  limitations: ["Scanned 16 bytes up to max_scan_bytes."],
});

describe("FirmwareMmioService", () => {
  it("refuses a provider report whose stored access counts disagree with its accesses", async () => {
    const inspectWith = (counts: Partial<FirmwareMmioReport["counts"]>) =>
      new FirmwareMmioService({
        identity: FIRMWARE_MMIO_PROVIDER,
        inspect: async (input) => {
          const report = sampleReport(input.path, input.scan_offset);
          return ok({ ...report, counts: { ...report.counts, ...counts } });
        },
      }).inspect({
        path: "/tmp/riscv.bin",
        architecture: "riscv32",
        base_address: "0x08000000",
      });
    // Control: the schema-valid report with matching counts is accepted.
    expect((await inspectWith({})).ok).toBe(true);
    const res = await inspectWith({ loads: 1 });
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.error.message).toContain("malformed output");
  });

  it("records sha256-bound Evidence, file-offset-range location, and hashed svd_xml provenance", async () => {
    const mockPort: FirmwareMmioPort = {
      identity: FIRMWARE_MMIO_PROVIDER,
      inspect: async (input) => ok(sampleReport(input.path, input.scan_offset)),
    };
    const service = new FirmwareMmioService(mockPort);
    const res = await service.inspect({
      path: "/tmp/riscv.bin",
      architecture: "riscv32",
      base_address: "0x08000000",
      svd_xml: "<device><peripherals/></device>",
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.value.operation).toBe("inspect_firmware_mmio");
    expect(res.value.parameters).toEqual({
      path: "/tmp/riscv.bin",
      architecture: "riscv32",
      base_address: "0x08000000",
      svd_xml_sha256: expect.stringMatching(/^[0-9a-f]{64}$/u),
    });
    expect(res.value.locations).toEqual([
      { kind: "artifact-path", path: "/tmp/riscv.bin" },
      { kind: "file-offset-range", start: 0, end: 16 },
    ]);
  });

  it("retains the validated report on late cancellation", async () => {
    const controller = new AbortController();
    const reason = { source: "mmio synthesis completion" };
    const report = sampleReport("/tmp/riscv.bin", 0);
    const service = new FirmwareMmioService({
      identity: FIRMWARE_MMIO_PROVIDER,
      inspect: async () => {
        controller.abort(reason);
        return ok(report);
      },
    });
    const result = await service.inspect(
      {
        path: "/tmp/riscv.bin",
        architecture: "riscv32",
        base_address: "0x08000000",
      },
      { signal: controller.signal },
    );
    if (result.ok) throw new Error("Expected late cancellation");
    expect(result.error).toBeInstanceOf(AnalysisCancelledError);
    expect(result.error.cause).toBe(reason);
    expect(result.error.partialObservation).toEqual(report);
  });

  it("rejects a misaligned literal-pool base_address before provider execution", async () => {
    let providerCalled = false;
    const service = new FirmwareMmioService({
      identity: FIRMWARE_MMIO_PROVIDER,
      inspect: async () => {
        providerCalled = true;
        return ok(sampleReport("/tmp/stm32_app.bin", 0));
      },
    });
    const badAlign = await service.inspect({
      path: "/tmp/stm32_app.bin",
      architecture: "arm-thumb",
      base_address: "0x08000001",
    });
    expect(providerCalled).toBe(false);
    if (badAlign.ok) throw new Error("Expected input refusal");
    expect(badAlign.error._tag).toBe("AnalysisInputError");
  });

  it("propagates parameter limit refusals with control_kind: parameter", async () => {
    const mockPort: FirmwareMmioPort = {
      identity: FIRMWARE_MMIO_PROVIDER,
      inspect: async (input) =>
        err(
          parseLimitConstraint(
            "inspect_firmware_mmio",
            "file-size",
            decodeLimit("firmware-mmio", "File exceeds max_file_bytes", {
              name: "max_file_bytes",
              maximum: input.max_file_bytes,
            }),
            {
              retryable: false,
              limit: firmwareMmioBudgetLimit(
                "max_file_bytes",
                input.max_file_bytes,
              ),
            },
          ),
        ),
    };
    const res = await new FirmwareMmioService(mockPort).inspect({
      path: "/tmp/huge.bin",
      architecture: "riscv32",
      base_address: "0x08000000",
      max_file_bytes: 16,
    });
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.error.limit).toMatchObject({
      control_kind: "parameter",
      parameter: "max_file_bytes",
      effective_value: 16,
    });
  });
});
