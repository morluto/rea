import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";
import { projectCliAnalysisResult } from "../../../../src/cli/projectCliAnalysisResult.js";
import { createDirectAnalysis } from "../../../../src/composition/directAnalysis.js";
import { artifactInspectionResultSchema } from "../../../../src/domain/artifactInspection.js";
import { parseEvidence } from "../../../../src/domain/evidence.js";
import { createTestTempDirectory } from "../../../fixtures/temporaryDirectory.js";

const { runProviderAnalysis } = createDirectAnalysis({});

const FDT_MAGIC = Buffer.from([0xd0, 0x0d, 0xfe, 0xed]);

const inspectArtifact = (path: string) =>
  runProviderAnalysis(path, "inspect_artifact", {}).then(
    projectCliAnalysisResult,
  );

it.each([1, 2, 3, 4])(
  "keeps a whole-file FDT magic cut after %i bytes actionable in inspect_artifact",
  async (length) => {
    const directory = await createTestTempDirectory("rea-fdt-cut-magic-");
    const path = join(directory, "cut.dtb");
    await writeFile(path, FDT_MAGIC.subarray(0, length));

    const inspection = artifactInspectionResultSchema.parse(
      parseEvidence(await inspectArtifact(path)).normalized_result,
    );
    expect(inspection.subject.root_format).toBe("devicetree");
    expect(inspection.next_probes.map(({ operation }) => operation)).toContain(
      "inspect_devicetree",
    );
  },
);
