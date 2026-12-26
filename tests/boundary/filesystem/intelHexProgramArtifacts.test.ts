import { readFile, truncate, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";

import { binaryTargetSummary } from "../../../src/application/binary/BinaryTargetSummary.js";
import { parseBinaryTarget } from "../../../src/application/BinaryTargetResolver.js";
import { ArtifactProvider } from "../../../src/artifacts/ArtifactProvider.js";
import { projectAnalysisError } from "../../../src/domain/analysisErrorProjection.js";
import type { BinaryTarget } from "../../../src/domain/binaryTargetTypes.js";
import {
  createHexRecordDecoder,
  HEX_RECORD_MAX_FILE_BYTES,
  HEX_RECORD_MAX_RUNS,
} from "../../../src/domain/firmware/hexRecords.js";
import {
  intelHexInterleavedRuns,
  intelHexRecord,
} from "../../../src/domain/firmware/hexRecords.fixture.js";
import { planIntelHexProgram } from "../../../src/domain/firmware/intelHexProgram.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { expectResultValue } from "../../support/expectResultValue.js";
import { sha256 } from "../../support/sha256.js";

it("reports the selected program and keeps the original HEX artifact subject", async () => {
  const directory = await createTestTempDirectory("rea-hex-program-artifacts-");
  const path = join(directory, "toy.hex");
  const outputRoot = join(directory, "extracted");
  const table = [0, 2, 0, 32, 0x1b, 0x03, 0, 8];
  const code = [0x70, 0x47];
  const text = Buffer.from(
    [
      intelHexRecord(4, 0, [8, 0]),
      intelHexRecord(0, 0x180, table),
      intelHexRecord(0, 0x31a, code),
      intelHexRecord(1, 0),
      "",
    ].join("\n"),
  );
  await writeFile(path, text);
  const decoder = expectResultValue(
    createHexRecordDecoder("intel-hex", text.length),
  );
  expectResultValue(decoder.write(text));
  const program = expectResultValue(
    planIntelHexProgram(expectResultValue(decoder.finish()), {
      variant: "armv7-m",
      vectorAddress: 0x08000180,
    }),
  );
  const target = {
    path,
    sha256: sha256(text),
    kind: "executable",
    format: "intel-hex-program",
    architecture: "arm",
    availableArchitectures: ["arm"],
    bits: 32,
    byteOrder: "little",
    intelHex: program,
    packedSha256: sha256(Buffer.from([...table, ...code])),
  } as const satisfies BinaryTarget;
  expect(binaryTargetSummary(target)).toEqual({
    path,
    sha256: target.sha256,
    kind: "executable",
    format: "intel-hex-program",
    architecture: "arm",
    architecture_variant: "armv7-m",
    vector_table_address: "0x8000180",
    entry_point: "0x800031a",
  });

  const client = new ArtifactProvider({}).createClient(target);
  const subject = { path, sha256: target.sha256, format: "intel-hex" };
  const manifest = { root_sha256: target.sha256, root_format: "intel-hex" };
  try {
    const inventory = expectResultValue(
      await client.execute("inventory_artifact", {}),
    );
    expect(inventory.subject).toEqual(subject);
    expect(inventory.result).toMatchObject({ manifest });

    const inspected = expectResultValue(
      await client.execute("inspect_artifact", {}),
    );
    expect(inspected.subject).toEqual(subject);
    expect(inspected.sourceEvidence).toMatchObject([
      {
        subject: {
          identity: {
            kind: "file",
            format: "intel-hex",
            sha256: target.sha256,
            architecture: null,
            selection: null,
          },
        },
      },
    ]);

    const extracted = expectResultValue(
      await client.execute("extract_artifact", { output_root: outputRoot }),
    );
    expect(extracted.subject).toEqual(subject);
    expect(extracted.result).toMatchObject({ manifest });
    expect(
      (await readFile(join(outputRoot, "0x0800031a-0x0800031b.bin"))).equals(
        Buffer.from(code),
      ),
    ).toBe(true);
  } finally {
    expectResultValue(await client.close());
  }
});

const openedProgram = async (path: string) => {
  const opened = await parseBinaryTarget(path, {
    loadSelection: {
      format: "intel-hex-program",
      architecture: "arm",
      architectureVariant: "armv7-m",
      vectorTableAddress: "0x8000000",
    },
  });
  if (opened.ok) throw new Error("Expected the HEX program to be refused");
  return opened.error;
};

it("reports what stopped the reader: its limit on record runs", async () => {
  const path = join(
    await createTestTempDirectory("rea-hex-program-runs-"),
    "runs.hex",
  );
  await writeFile(path, intelHexInterleavedRuns(true));
  const error = await openedProgram(path);
  expect(error).toMatchObject({
    _tag: "AnalysisResourceConstraintError",
    resource: "capacity",
    reason: expect.stringContaining(path),
    reportedLimits: { boundary: "record_runs", maximum: HEX_RECORD_MAX_RUNS },
    fixedAllowance: { limit: HEX_RECORD_MAX_RUNS, unit: "record_runs" },
  });
  expect(projectAnalysisError(error)).toMatchObject({
    code: "resource_constraint",
    retryable: false,
  });
});

it("reports what stopped the reader: its limit on file size", async () => {
  const path = join(
    await createTestTempDirectory("rea-hex-program-size-"),
    "large.hex",
  );
  await writeFile(path, intelHexRecord(1, 0));
  await truncate(path, HEX_RECORD_MAX_FILE_BYTES + 1);
  expect(await openedProgram(path)).toMatchObject({
    _tag: "AnalysisResourceConstraintError",
    resource: "file-size",
    fixedAllowance: { limit: HEX_RECORD_MAX_FILE_BYTES, unit: "bytes" },
  });
});

it("still reports a malformed record as a rejected file", async () => {
  const path = join(
    await createTestTempDirectory("rea-hex-program-malformed-"),
    "malformed.hex",
  );
  await writeFile(path, ":0100000000FE\n");
  expect(await openedProgram(path)).toMatchObject({
    _tag: "BinaryTargetError",
    constraint: "file_format_rejected",
  });
});
