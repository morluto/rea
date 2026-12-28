import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";

import { ESP32C3_APP_SEGMENTS, espImage } from "../../fixtures/espImage.js";
import { artifactInventoryResultSchema } from "../../../src/domain/artifactGraph.js";
import type { Evidence } from "../../../src/domain/evidence.js";
import {
  historicalInventoryEvidence,
  occurrenceAt,
} from "../../fixtures/artifactEvidence.js";
import {
  compareArtifactInventories,
  createArtifactFixtureComparison,
  observeArtifact,
} from "../../fixtures/artifactComparison.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";

it("reports an ESP segment whose load address alone changed", async () => {
  const { inspect, compare } = await createArtifactFixtureComparison(
    "rea-esp-comparison-",
    (segments: typeof ESP32C3_APP_SEGMENTS) => espImage({ segments }),
  );

  const moved = ESP32C3_APP_SEGMENTS.map((item, index) =>
    index === 1 ? { ...item, address: 0x3fc8_a000 } : item,
  );
  const left = await inspect("app.bin", ESP32C3_APP_SEGMENTS);
  const right = await inspect("moved.bin", moved);
  const leftSegment = occurrenceAt(left, "segment-01.bin");
  const rightSegment = occurrenceAt(right, "segment-01.bin");
  expect(rightSegment.artifact_id).toBe(leftSegment.artifact_id);
  expect(leftSegment.format_metadata).toMatchObject({ load_addr: 0x3fc8_8000 });
  expect(rightSegment.format_metadata).toMatchObject({
    load_addr: 0x3fc8_a000,
  });

  const changed = await compare(left, right);
  expect(
    changed.changes.filter(({ logical_path }) => logical_path !== "."),
  ).toEqual([
    {
      classification: "changed",
      logical_path: "segment-01.bin",
      dimensions: ["metadata"],
      left_occurrence_id: leftSegment.occurrence_id,
      right_occurrence_id: rightSegment.occurrence_id,
      left_artifact_id: leftSegment.artifact_id,
      right_artifact_id: rightSegment.artifact_id,
      evidence_links: [left.evidence_id, right.evidence_id],
    },
  ]);

  const same = await compare(
    left,
    await inspect("copy.bin", ESP32C3_APP_SEGMENTS),
  );
  expect(same.changes).toEqual([]);
});

const withoutFlashDump = (source: Evidence): Evidence => {
  return historicalInventoryEvidence(
    source,
    (occurrence) => {
      if (occurrence.format_metadata?.kind !== "esp-image") return occurrence;
      const { flash_dump: _dump, ...historical } = occurrence.format_metadata;
      return {
        ...occurrence,
        format_metadata: historical as typeof occurrence.format_metadata,
      };
    },
    "observed",
  );
};

it("refuses ESP image inventory Evidence without flash_dump", async () => {
  const root = await createTestTempDirectory("rea-esp-historical-");
  const path = join(root, "app.bin");
  await writeFile(path, espImage({ segments: ESP32C3_APP_SEGMENTS }));
  const current = await observeArtifact(path);
  const rootMetadata = artifactInventoryResultSchema
    .parse(current.normalized_result)
    .occurrences.find(
      ({ logical_path }) => logical_path === ".",
    )?.format_metadata;
  expect(rootMetadata).toMatchObject({ kind: "esp-image", flash_dump: null });

  await expect(
    compareArtifactInventories(withoutFlashDump(current), current),
  ).rejects.toThrow("flash_dump");
});
