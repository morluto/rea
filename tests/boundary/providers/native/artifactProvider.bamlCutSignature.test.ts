import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";

import { closedAfterTest } from "../../../support/closedAfterTest.js";
import { projectCliAnalysisResult } from "../../../../src/cli/projectCliAnalysisResult.js";
import { createBamlService } from "../../../../src/composition/baml.js";
import { createDirectAnalysis } from "../../../../src/composition/directAnalysis.js";
import { recognizeArtifactFormat } from "../../../../src/domain/artifactFormatRecognition.js";
import { createTestTempDirectory } from "../../../fixtures/temporaryDirectory.js";

const { runProviderAnalysis } = createDirectAnalysis({});

const BAML_SIGNATURE = Buffer.concat([
  Buffer.of(12, 0, 0, 0),
  Buffer.from("MSBAML", "utf16le"),
]);

const writeBaml = async (bytes: Buffer): Promise<string> => {
  const directory = await createTestTempDirectory("rea-baml-cut-signature-");
  const path = join(directory, "view.baml");
  await writeFile(path, bytes);
  return path;
};

const inspectArtifact = (path: string) =>
  runProviderAnalysis(path, "inspect_artifact", {}).then(
    projectCliAnalysisResult,
  );

it.each([5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15])(
  "recognizes BAML cut after %i signature bytes and reports it as truncated",
  async (length) => {
    const path = await writeBaml(BAML_SIGNATURE.subarray(0, length));

    await expect(inspectArtifact(path)).resolves.toMatchObject({
      code: "unsupported_target",
      details: {
        operation: "inspect_artifact",
        failure_kind: "truncated",
        format: "baml",
        offset: 0,
        field: "header",
        available_bytes: length,
        required_bytes: 28,
      },
    });

    const service = closedAfterTest(createBamlService());
    const result = await service.inspect({ path });
    if (result.ok) throw new Error("Expected a truncated BAML signature");
    expect(result.error).toMatchObject({
      _tag: "AnalysisTargetFailureError",
      failure: {
        kind: "truncated",
        format: "baml",
        detail: "The BAML header feature is truncated",
        offset: 4,
        field: "header",
        extent: { availableBytes: length, requiredBytes: 16 },
      },
    });
  },
);

it.each([5, 8, 15])(
  "claims %i BAML signature bytes only when they are the whole file",
  (length) => {
    const recognized = (fileSize: number) =>
      recognizeArtifactFormat({
        prefix: BAML_SIGNATURE.subarray(0, length),
        fileSize,
        espFlashLayout: false,
      })?.format;
    expect(recognized(length)).toBe("baml");
    expect(recognized(64)).not.toBe("baml");
  },
);

it.each([
  ["only the feature length", BAML_SIGNATURE.subarray(0, 4)],
  [
    "a longer file that leaves the signature",
    Buffer.concat([BAML_SIGNATURE.subarray(0, 6), Buffer.alloc(14)]),
  ],
])("keeps %s unsupported", async (_name, bytes) => {
  const path = await writeBaml(bytes);
  await expect(inspectArtifact(path)).resolves.toMatchObject({
    code: "target_unavailable",
  });
});
