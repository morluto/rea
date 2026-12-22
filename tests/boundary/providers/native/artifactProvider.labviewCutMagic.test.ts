import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";
import { projectCliAnalysisResult } from "../../../../src/cli/projectCliAnalysisResult.js";
import { createDirectAnalysis } from "../../../../src/composition/directAnalysis.js";
import { createLabviewArtifactService } from "../../../../src/composition/labview.js";
import { recognizeArtifactFormat } from "../../../../src/domain/artifactFormatRecognition.js";
import { artifactInspectionResultSchema } from "../../../../src/domain/artifactInspection.js";
import { parseEvidence } from "../../../../src/domain/evidence.js";
import { createTestTempDirectory } from "../../../fixtures/temporaryDirectory.js";

const { runProviderAnalysis } = createDirectAnalysis({});

const RSRC_MAGIC = Buffer.from("RSRC\r\n", "latin1");

const writeVi = async (bytes: Buffer): Promise<string> => {
  const directory = await createTestTempDirectory("rea-labview-cut-magic-");
  const path = join(directory, "cut.vi");
  await writeFile(path, bytes);
  return path;
};

const inspectArtifact = (path: string) =>
  runProviderAnalysis(path, "inspect_artifact", {}).then(
    projectCliAnalysisResult,
  );

it.each([1, 2, 3, 4, 5])(
  "recognizes an RSRC magic cut after %i bytes and reports it as truncated",
  async (length) => {
    const path = await writeVi(RSRC_MAGIC.subarray(0, length));

    const inspection = artifactInspectionResultSchema.parse(
      parseEvidence(await inspectArtifact(path)).normalized_result,
    );
    expect(inspection.subject.root_format).toBe("labview-rsrc");
    expect(inspection.next_probes.map(({ operation }) => operation)).toContain(
      "inspect_labview_artifact",
    );

    const service = createLabviewArtifactService();
    try {
      const result = await service.inspect({ path });
      if (result.ok) throw new Error("Expected a truncated RSRC header");
      expect(result.error).toMatchObject({
        _tag: "AnalysisTargetFailureError",
        failure: {
          kind: "truncated",
          format: "labview-rsrc",
          detail: `RSRC header needs 32 bytes; the container has ${String(length)}`,
          offset: 0,
          field: "header",
          extent: { availableBytes: length, requiredBytes: 32 },
        },
      });
    } finally {
      await service.close();
    }
  },
);

it.each([1, 2, 3, 4, 5])(
  "claims %i RSRC magic bytes only when they are the whole file",
  (length) => {
    const recognized = (fileSize: number) =>
      recognizeArtifactFormat({
        prefix: RSRC_MAGIC.subarray(0, length),
        fileSize,
        espFlashLayout: false,
      })?.format;
    expect(recognized(length)).toBe("labview-rsrc");
    expect(recognized(64)).not.toBe("labview-rsrc");
  },
);

it("keeps a longer file that leaves the RSRC magic unsupported", async () => {
  const path = await writeVi(
    Buffer.concat([Buffer.from("RSRC\r\r", "latin1"), Buffer.alloc(32)]),
  );
  await expect(inspectArtifact(path)).resolves.toMatchObject({
    code: "target_unavailable",
  });
});
