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

  const flash = {
    path: "/tmp/flash.bin",
    sha256: "c".repeat(64),
    bytes: 65536,
  };
  const range = {
    start: 36864,
    end: 45056,
    page_count: 2,
    trailing_unaligned_bytes: 0,
  };

  it.each([
    ["another file", { ...flash, path: "/tmp/other.bin" }, range],
    ["a file over the byte limit", { ...flash, bytes: 65537 }, range],
    ["another partition offset", flash, { ...range, start: 32768, end: 40960 }],
    ["a range past the end of the file", { ...flash, bytes: 45055 }, range],
    ["a shorter partition", flash, { ...range, end: 40960, page_count: 1 }],
  ])("rejects a provider report for %s", async (_, artifact, reported) => {
    const service = new EspNvsService({
      identity: ESP_NVS_PROVIDER,
      inspect: async () => ok(emptyNvsReport(artifact, reported)),
    });
    expect(
      await service.inspect({
        path: flash.path,
        partition_offset: 36864,
        partition_bytes: 8192,
        max_file_bytes: 65536,
      }),
    ).toMatchObject({ ok: false, error: { _tag: "AnalysisOutputError" } });
  });
});
