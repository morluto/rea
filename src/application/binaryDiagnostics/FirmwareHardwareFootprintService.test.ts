import { describe, expect, it } from "vitest";
import { FirmwareHardwareFootprintService } from "./FirmwareHardwareFootprintService.js";
import { FIRMWARE_HARDWARE_FOOTPRINT_PROVIDER } from "../../domain/investigationProviders.js";
import type { FirmwareHardwareFootprintReport } from "../../domain/firmware/firmwareHardwareFootprint.js";
import { ok } from "../../domain/result.js";

const sampleFootprint = (path: string): FirmwareHardwareFootprintReport => ({
  artifact: { path, sha256: "3".repeat(64), size_bytes: 64 },
  scan_range: { start: 0, end: 64 },
  coverage: {
    status: "complete",
    examined_bytes: 64,
    available_from_offset_bytes: 64,
  },
  architecture_candidates: [],
  mmio_apertures: [],
  soc_family_matches: [],
  active_subsystems: {
    vector_table: false,
    mmio_peripherals: false,
    system_timers_or_irqs: false,
    memory_protection_mpu_pmp: false,
    hardware_watchdog: false,
    fpu_coprocessor_setup: false,
  },
  recommended_probes: [],
  counts: {
    architecture_candidate_count: 0,
    mmio_aperture_count: 0,
    soc_family_match_count: 0,
    recommended_probe_count: 0,
  },
  limitations: [],
});

describe("FirmwareHardwareFootprintService", () => {
  it("retains completed Evidence and caller selections on late cancellation", async () => {
    const controller = new AbortController();
    const service = new FirmwareHardwareFootprintService({
      identity: FIRMWARE_HARDWARE_FOOTPRINT_PROVIDER,
      inspect: async (input) => {
        controller.abort(new Error("late cancel"));
        return ok(sampleFootprint(input.path));
      },
    });
    const res = await service.inspect(
      { path: "/tmp/unknown.bin", architecture_hint: "arm-thumb" },
      { signal: controller.signal },
    );
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.error._tag).toBe("AnalysisCancelledError");
    expect(res.error.partialObservation).toMatchObject({
      operation: "inspect_firmware_hardware_footprint",
      parameters: { path: "/tmp/unknown.bin", architecture_hint: "arm-thumb" },
    });
    await service.close();
  });

  it("rejects mismatched count invariants from provider", async () => {
    const service = new FirmwareHardwareFootprintService({
      identity: FIRMWARE_HARDWARE_FOOTPRINT_PROVIDER,
      inspect: async (input) => {
        const bad = sampleFootprint(input.path);
        return ok({
          ...bad,
          counts: { ...bad.counts, mmio_aperture_count: 7 },
        });
      },
    });
    const res = await service.inspect({ path: "/tmp/unknown.bin" });
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.error._tag).toBe("AnalysisOutputError");
    }
  });
});
