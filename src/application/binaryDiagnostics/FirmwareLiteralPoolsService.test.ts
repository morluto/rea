import { describe, expect, it } from "vitest";
import { FIRMWARE_LITERAL_POOLS_PROVIDER } from "../../domain/investigationProviders.js";
import { decodeLimit } from "../../domain/parseFailure.js";
import { parseLimitConstraint } from "../../domain/parseFailureAnalysisError.js";
import { firmwareLiteralPoolBudgetLimit } from "../../domain/firmware/firmwareLiteralPools.js";
import { err, ok } from "../../domain/result.js";
import type { FirmwareLiteralPoolsPort } from "../../ports/binaryDiagnostics/FirmwareLiteralPoolsPort.js";
import { FirmwareLiteralPoolsService } from "./FirmwareLiteralPoolsService.js";

describe("FirmwareLiteralPoolsService", () => {
  it("records sha256-bound Evidence, file-offset-range location, caller-only parameters, and hashed svd_xml provenance", async () => {
    const mockPort: FirmwareLiteralPoolsPort = {
      identity: FIRMWARE_LITERAL_POOLS_PROVIDER,
      inspect: async (input) =>
        ok({
          artifact: {
            path: input.path,
            sha256: "d".repeat(64),
            bytes: 256,
          },
          isa: input.isa,
          base_address: "0x8000000",
          scan_range: { start: 32, end: 160, scanned_bytes: 128 },
          coverage: {
            status: "complete",
            available_from_offset_bytes: 128,
            retained_references: 0,
            omitted_references: 0,
          },
          counts: {
            resolved_pool_loads: 0,
            distinct_pool_slots: 0,
            mmio_pool_loads: 0,
            out_of_image_pool_targets: 0,
            suppressed_pool_slot_overlaps: 0,
          },
          svd_profile: {
            supplied: true,
            peripheral_count: 1,
            matched_load_count: 0,
          },
          mmio_summary: [],
          references: [],
          limitations: ["Linear scan scope."],
        }),
    };

    const service = new FirmwareLiteralPoolsService(mockPort);
    const res = await service.inspect({
      path: "/tmp/stm32_app.bin",
      isa: "arm-thumb",
      base_address: "0x08000000",
      scan_offset: 32,
      svd_xml: "<device><peripherals/></device>",
    });

    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.value.operation).toBe("inspect_firmware_literal_pools");
    expect(res.value.subject.identity).toMatchObject({
      kind: "file",
      sha256: "d".repeat(64),
    });
    expect(Object.keys(res.value.parameters).sort()).toEqual([
      "base_address",
      "isa",
      "path",
      "scan_offset",
      "svd_xml_sha256",
    ]);
    expect(res.value.locations).toEqual([
      { kind: "artifact-path", path: "/tmp/stm32_app.bin" },
      { kind: "file-offset-range", start: 32, end: 160 },
    ]);
  });

  it("rejects misaligned base_address before provider execution and propagates parameter budget refusals", async () => {
    let providerCalled = false;
    const mockPort: FirmwareLiteralPoolsPort = {
      identity: FIRMWARE_LITERAL_POOLS_PROVIDER,
      inspect: async (input) => {
        providerCalled = true;
        return err(
          parseLimitConstraint(
            "inspect_firmware_literal_pools",
            "capacity",
            decodeLimit("cmsis-svd", "svd_xml exceeded max_svd_nodes", {
              name: "max_svd_nodes",
              maximum: input.max_svd_nodes,
            }),
            {
              retryable: false,
              limit: firmwareLiteralPoolBudgetLimit(
                "max_svd_nodes",
                input.max_svd_nodes,
              ),
              remediationAction: "Raise max_svd_nodes.",
            },
          ),
        );
      },
    };

    const service = new FirmwareLiteralPoolsService(mockPort);
    const badAlign = await service.inspect({
      path: "/tmp/stm32_app.bin",
      isa: "arm-thumb",
      base_address: "0x08000001",
    });
    expect(badAlign.ok).toBe(false);
    expect(providerCalled).toBe(false);
    if (!badAlign.ok) {
      expect(badAlign.error._tag).toBe("AnalysisInputError");
    }

    const limitRes = await service.inspect({
      path: "/tmp/stm32_app.bin",
      isa: "arm-thumb",
      base_address: "0x08000000",
      svd_xml: "<device/>",
      max_svd_nodes: 32,
    });
    expect(limitRes.ok).toBe(false);
    if (!limitRes.ok) {
      expect(limitRes.error.limit).toMatchObject({
        control_kind: "parameter",
        parameter: "max_svd_nodes",
        effective_value: 32,
      });
    }
  });

  it("retains the validated scan report when cancellation arrives during cooperative Evidence assembly", async () => {
    const controller = new AbortController();
    const cancelReason = { stage: "during-evidence-creation" };
    const longSvdName = "U".repeat(32_768);
    const mockPort: FirmwareLiteralPoolsPort = {
      identity: FIRMWARE_LITERAL_POOLS_PROVIDER,
      inspect: async (input) => {
        setImmediate(() => controller.abort(cancelReason));
        return ok({
          artifact: {
            path: input.path,
            sha256: "e".repeat(64),
            bytes: 1024,
          },
          isa: input.isa,
          base_address: "0x8000000",
          scan_range: { start: 0, end: 512, scanned_bytes: 512 },
          coverage: {
            status: "complete",
            available_from_offset_bytes: 512,
            retained_references: 1,
            omitted_references: 0,
          },
          counts: {
            resolved_pool_loads: 1,
            distinct_pool_slots: 1,
            mmio_pool_loads: 1,
            out_of_image_pool_targets: 0,
            suppressed_pool_slot_overlaps: 0,
          },
          svd_profile: {
            supplied: true,
            peripheral_count: 1,
            matched_load_count: 1,
          },
          mmio_summary: [
            {
              group_key: `svd:${longSvdName}`,
              region_kind: "cortex_m_peripheral",
              basis: "explicit_profile",
              base_address: "0x40011000",
              svd_peripheral: longSvdName,
              architectural_block: null,
              reference_count: 1,
              distinct_constants: ["0x40011004"],
              sample_instruction_addresses: ["0x8000000"],
            },
          ],
          references: [
            {
              instruction_offset: 0,
              instruction_address: "0x8000000",
              mnemonic: "ldr",
              target_register: "r0",
              disassembly: "ldr r0, [pc, #0x4]",
              pool_offset: 8,
              pool_address: "0x8000008",
              loaded_value: "0x40011004",
              region_kind: "cortex_m_peripheral",
              basis: "explicit_profile",
              architectural_block: null,
              svd_peripheral: longSvdName,
              svd_register_offset: "0x4",
            },
          ],
          limitations: ["Linear scan scope."],
        });
      },
    };

    const service = new FirmwareLiteralPoolsService(mockPort);
    const res = await service.inspect(
      {
        path: "/tmp/stm32_app.bin",
        isa: "arm-thumb",
        base_address: "0x08000000",
        svd_xml: "<device><peripherals/></device>",
      },
      { signal: controller.signal },
    );

    expect(res.ok).toBe(false);
    if (res.ok) throw new Error("expected late cancellation");
    expect(res.error._tag).toBe("AnalysisCancelledError");
    expect(res.error.cause).toBe(cancelReason);
    expect(res.error.partialObservation).toBeDefined();
    expect(res.error.partialObservation).toMatchObject({
      artifact: {
        path: "/tmp/stm32_app.bin",
        sha256: "e".repeat(64),
      },
      counts: { resolved_pool_loads: 1 },
    });
  });
});
