import { expect, it } from "vitest";
import {
  oggOpusCommentFixture,
  opusTagsPacket,
} from "../../../../src/artifacts/mediaAsset/mediaAsset.fixture.js";
import { projectCliAnalysisResult } from "../../../../src/cli/projectCliAnalysisResult.js";
import { createDirectAnalysis } from "../../../../src/composition/directAnalysis.js";
import { artifactInventoryResultSchema } from "../../../../src/domain/artifactGraph.js";
import { artifactInspectionResultSchema } from "../../../../src/domain/artifactInspection.js";
import { parseEvidence } from "../../../../src/domain/evidence.js";
import { createTestTempFile } from "../../../fixtures/temporaryDirectory.js";

const { runProviderAnalysis } = createDirectAnalysis({});

it.each([false, true])(
  "preserves incomplete OpusTags in public inspection (truncated: %s)",
  async (truncated) => {
    const packet = opusTagsPacket(Buffer.from("encoder"), [
      Buffer.from("TITLE=song"),
    ]);
    const path = await createTestTempFile(
      "rea-opus-tags-framing-",
      "sample.opus",
      oggOpusCommentFixture(truncated ? packet.subarray(0, -1) : packet),
    );
    const evidence = parseEvidence(
      await runProviderAnalysis(path, "inspect_artifact", {}).then(
        projectCliAnalysisResult,
      ),
    );
    const inspection = artifactInspectionResultSchema.parse(
      evidence.normalized_result,
    );
    expect(inspection.subject.root_format).toBe("ogg-opus");
    const inventory = artifactInventoryResultSchema.parse(
      inspection.substeps[0]?.evidence.normalized_result,
    );
    expect(inventory.coverage.status).toBe(truncated ? "unknown" : "complete");
    expect(inspection.coverage.status).toBe(
      truncated ? "partial" : "complete-within-substeps",
    );
    const root = inventory.occurrences.find(
      ({ logical_path }) => logical_path === ".",
    );
    expect(root?.format_metadata).toMatchObject({
      kind: "ogg-opus",
      vendor: "encoder",
      extent_check: truncated ? "truncated" : "consistent",
    });
    expect(
      inventory.occurrences.map(({ logical_path }) => logical_path).sort(),
    ).toEqual(
      truncated
        ? [".", "pages/0.bin", "pages/1.bin"]
        : [".", "audio.bin", "pages/0.bin", "pages/1.bin"],
    );
    expect(
      inventory.occurrences
        .filter(({ logical_path }) => logical_path.startsWith("pages/"))
        .map(({ hash_status }) => hash_status),
    ).toEqual(["verified", "verified"]);
  },
);
