import { writeFile } from "node:fs/promises";
import { join } from "node:path";

import { expect, it } from "vitest";

import { inspectEvtxArchiveEvidence } from "../../../src/application/evtxArchive/EvtxArchiveService.js";
import { projectCliAnalysisResult } from "../../../src/cli/projectCliAnalysisResult.js";
import { createDirectAnalysis } from "../../../src/composition/directAnalysis.js";
import { recognizeArtifactFormat } from "../../../src/domain/artifactFormatRecognition.js";
import { artifactInspectionResultSchema } from "../../../src/domain/artifactInspection.js";
import { parseEvidence } from "../../../src/domain/evidence.js";
import { evtxArchiveSchema } from "../../../src/domain/evtxArchive/evtxArchive.js";
import { createTestArtifactResourceScope } from "../../fixtures/artifactResourceScope.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";

const { runProviderAnalysis } = createDirectAnalysis({});

const SIGNATURE = Buffer.from("ElfFile\0", "latin1");

const recognizedFormat = (prefix: Buffer, fileSize: number) =>
  recognizeArtifactFormat({ prefix, fileSize, espFlashLayout: false })?.format;

const write = async (bytes: Buffer): Promise<string> => {
  const directory = await createTestTempDirectory("rea-evtx-cut-signature-");
  const path = join(directory, "capture.data");
  await writeFile(path, bytes);
  return path;
};

const inventory = async (path: string) => {
  const evidence = parseEvidence(
    await runProviderAnalysis(path, "inspect_artifact", {}).then(
      projectCliAnalysisResult,
    ),
  );
  const inspection = artifactInspectionResultSchema.parse(
    evidence.normalized_result,
  );
  return {
    format: inspection.subject.root_format,
    probes: inspection.next_probes.map(({ operation }) => operation),
  };
};

const diagnostics = async (path: string) => {
  const result = await inspectEvtxArchiveEvidence(
    { path },
    createTestArtifactResourceScope(),
  );
  if (!result.ok) throw result.error;
  const archive = evtxArchiveSchema.parse(
    result.value.evidence.normalized_result,
  );
  return archive.diagnostics.map(({ code, message }) => ({ code, message }));
};

it.each([4, 5, 6, 7])(
  "routes an EVTX log cut to %i signature bytes to a truncated header",
  async (length) => {
    const bytes = SIGNATURE.subarray(0, length);
    expect(recognizedFormat(bytes, length)).toBe("evtx");
    const path = await write(bytes);
    expect(await inventory(path)).toEqual({
      format: "evtx",
      probes: ["inspect_evtx_archive"],
    });
    expect(await diagnostics(path)).toEqual([
      {
        code: "truncated-header",
        message:
          "The EVTX file header is truncated before its 128-byte extent.",
      },
    ]);
  },
);

it.each([1, 2, 3])(
  "leaves a %i-byte file that only starts like the EVTX signature unclaimed",
  (length) => {
    expect(recognizedFormat(SIGNATURE.subarray(0, length), length)).not.toBe(
      "evtx",
    );
  },
);

it.each([1, 2, 3, 4, 5, 6, 7])(
  "keeps a %i-byte EVTX signature prefix of a 64-byte file out of the format",
  (length) => {
    expect(recognizedFormat(SIGNATURE.subarray(0, length), 64)).not.toBe(
      "evtx",
    );
  },
);

it("keeps a file that leaves the signature at its last byte unclaimed", async () => {
  const bytes = Buffer.concat([
    SIGNATURE.subarray(0, 7),
    Buffer.from([0x21]),
    Buffer.alloc(120),
  ]);
  expect(recognizedFormat(bytes, bytes.length)).not.toBe("evtx");
  expect(
    (await diagnostics(await write(bytes))).map(({ code }) => code),
  ).toEqual(["not-an-evtx-file"]);
});
