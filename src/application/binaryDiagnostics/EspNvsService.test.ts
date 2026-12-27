import { describe, expect, it } from "vitest";
import { EspNvsService } from "./EspNvsService.js";
import { ESP_NVS_PROVIDER } from "../../domain/investigationProviders.js";
import type { EspNvsReport } from "../../domain/firmware/espNvs.js";
import { ok } from "../../domain/result.js";
import type { EspNvsPort } from "../../ports/binaryDiagnostics/EspNvsPort.js";

const emptyNvsReport = (
  artifact: EspNvsReport["artifact"],
  partitionRange: EspNvsReport["partition_range"],
): EspNvsReport => ({
  artifact,
  partition_range: partitionRange,
  coverage: {
    status: "complete",
    examined_pages: partitionRange.page_count,
    retained_entries: 0,
    omitted_entries: 0,
  },
  pages: [],
  namespaces: [],
  entries: [],
  corrupt_entry_count: 0,
  undecoded_page_count: 0,
  anomalies: [],
  limitations: [],
});

describe("EspNvsService", () => {
  it("wraps NVS report in sha256-bound Evidence with caller-selected parameters only", async () => {
    const mockPort: EspNvsPort = {
      identity: ESP_NVS_PROVIDER,
      inspect: async (input) =>
        ok(
          emptyNvsReport(
            { path: input.path, sha256: "c".repeat(64), bytes: 65536 },
            {
              start: 36864,
              end: 45056,
              page_count: 2,
              trailing_unaligned_bytes: 0,
            },
          ),
        ),
    };

    const service = new EspNvsService(mockPort);
    const res = await service.inspect({
      path: "/tmp/flash.bin",
      partition_offset: 36864,
      partition_bytes: 8192,
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.value.operation).toBe("inspect_esp_nvs");
    expect(res.value.parameters).toEqual({
      path: "/tmp/flash.bin",
      partition_offset: 36864,
      partition_bytes: 8192,
    });
    expect(res.value.subject.identity).toMatchObject({
      kind: "file",
      sha256: "c".repeat(64),
    });
    expect(res.value.locations).toEqual([
      { kind: "artifact-path", path: "/tmp/flash.bin" },
      { kind: "file-offset-range", start: 36864, end: 45056 },
    ]);
  });

  it("rejects a provider report whose partition_range is shorter than requested partition_bytes", async () => {
    const mockPort: EspNvsPort = {
      identity: ESP_NVS_PROVIDER,
      inspect: async (input) =>
        ok(
          emptyNvsReport(
            { path: input.path, sha256: "f".repeat(64), bytes: 8192 },
            { start: 0, end: 8192, page_count: 2, trailing_unaligned_bytes: 0 },
          ),
        ),
    };
    const service = new EspNvsService(mockPort);
    const res = await service.inspect({
      path: "/tmp/two_pages.bin",
      partition_offset: 0,
      partition_bytes: 12288,
    });
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.error._tag).toBe("AnalysisOutputError");
  });
});
