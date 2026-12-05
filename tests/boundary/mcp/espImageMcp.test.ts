import { readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import {
  inspectInventorySummary,
  inspectRetainedOccurrences,
} from "../../fixtures/artifactInventoryMcp.js";
import { connectLocalToolsMcp } from "../../fixtures/localToolsMcp.js";
import { parseMcpToolError } from "../../fixtures/mcpToolError.js";
import {
  ESP32C3_APP_SEGMENTS,
  esp8266Image,
  espImage,
  signedEspImage,
} from "../../fixtures/espImage.js";
import { ESP8266_REFUSAL } from "../../../src/domain/firmware/espImage.js";
import { parseEvidence } from "../../../src/domain/evidence.js";
import { artifactExtractionResultSchema } from "../../../src/domain/artifactGraph.js";

// The compiled stdio fixture checks advertised schemas against their dialect and
// validates actual tool responses, avoiding a second source server module graph.
// Full-profile retained-view schema work needs the compiled MCP boundary budget.
it.each(["compact"] as const)(
  "exposes ESP image facts and segment extraction through MCP (%s)",
  async (profile) => {
    const root = await createTestTempDirectory("rea-esp-mcp-");
    const path = join(root, "firmware.bin");
    const image = signedEspImage(espImage({ segments: ESP32C3_APP_SEGMENTS }), [
      "ecdsa-p256",
    ]);
    await writeFile(path, image);
    const { call } = await connectLocalToolsMcp({
      REA_MCP_TOOL_FAMILIES: "session,artifact,application",
      REA_MCP_INPUT_SCHEMA_PROFILE: profile,
      REA_MCP_OUTPUT_SCHEMA_PROFILE: profile,
    });
    let outputRoot: string | undefined;
    try {
      const opened = await call("open_binary", { path });
      expect(opened.isError, JSON.stringify(opened)).not.toBe(true);
      const summary = await inspectInventorySummary(call);
      expect(summary.summary.root_format_metadata).toMatchObject({
        kind: "esp-image",
        chip: { target: "esp32c3", isa: "riscv", source: "ESP-IDF v6.1" },
        checksum: { status: "valid" },
        appended_sha256: { status: "valid" },
        undescribed_trailing: [],
        signature_sector_offset: 4096,
        descriptor: { kind: "app", project_name: "rea_esp_fixture" },
      });
      const view = await inspectRetainedOccurrences(
        call,
        summary.parent_evidence_id,
        {
          logical_paths: ["segment-03.bin", "signature-block-0.bin"],
          fields: ["logical_path", "format_metadata", "source_location"],
        },
      );
      expect(view).toMatchObject({
        kind: "inventory",
        items: expect.arrayContaining([
          expect.objectContaining({
            logical_path: "segment-03.bin",
            format_metadata: expect.objectContaining({
              classification: "mapped",
            }),
          }),
          expect.objectContaining({
            logical_path: "signature-block-0.bin",
            format_metadata: expect.objectContaining({
              scheme: "ecdsa",
              signature_status: "unverified",
            }),
          }),
        ]),
      });
      const extracted = await call("extract_artifact", {});
      expect(extracted.isError, JSON.stringify(extracted)).not.toBe(true);
      const result = artifactExtractionResultSchema.parse(
        parseEvidence(extracted.structuredContent).normalized_result,
      );
      outputRoot = result.output_root;
      expect(
        Buffer.compare(
          await readFile(join(result.output_root, "segment-03.bin")),
          image.subarray(392, 456),
        ),
      ).toBe(0);
      await call("close_binary", {});
      await rm(outputRoot, { recursive: true, force: true });
      outputRoot = undefined;
      const esp8266 = esp8266Image();
      await writeFile(path, esp8266);
      const refused = await call("open_binary", { path });
      expect(JSON.stringify(parseMcpToolError(refused))).toContain(
        ESP8266_REFUSAL,
      );
      // Naming the chip reads the same bytes.
      const named = await call("open_binary", {
        path,
        format: "esp8266-image",
      });
      expect(named.isError, JSON.stringify(named)).not.toBe(true);
      expect(
        (await inspectInventorySummary(call)).summary.root_format_metadata,
      ).toMatchObject({
        kind: "esp8266-image",
        header: { segment_count: 2 },
        checksum: { status: "valid" },
        undescribed_trailing: [],
      });
      const segments = await call("extract_artifact", {});
      expect(segments.isError, JSON.stringify(segments)).not.toBe(true);
      const written = artifactExtractionResultSchema.parse(
        parseEvidence(segments.structuredContent).normalized_result,
      );
      outputRoot = written.output_root;
      expect(
        Buffer.compare(
          await readFile(join(written.output_root, "segment-00.bin")),
          esp8266.subarray(16, 48),
        ),
      ).toBe(0);
    } finally {
      if (outputRoot !== undefined)
        await rm(outputRoot, { recursive: true, force: true });
    }
  },
);
