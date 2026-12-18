import { readArtifactEntries } from "../../tests/fixtures/artifactEntries.js";
import { createTestTempFile } from "../../tests/fixtures/temporaryDirectory.js";
import { expect, it } from "vitest";
import { DfuSeArtifactReader } from "./DfuSeArtifactReader.js";

const read = async (bytes: Buffer) =>
  readArtifactEntries(
    new DfuSeArtifactReader(
      await createTestTempFile("rea-dfuse-short-", "short.dfu", bytes),
    ),
  );

it("reports a DfuSe header cut after its signature as truncated", async () => {
  await expect(read(Buffer.from("DfuSe", "latin1"))).rejects.toMatchObject({
    parseFailure: {
      kind: "truncated",
      format: "dfuse",
      extent: { availableBytes: 5, requiredBytes: 27 },
    },
  });
});

it("reports a DfuSe prefix without its suffix as truncated", async () => {
  const bytes = Buffer.from("DfuSe\x01", "latin1");
  await expect(read(bytes)).rejects.toMatchObject({
    parseFailure: {
      kind: "truncated",
      format: "dfuse",
      extent: { availableBytes: 6, requiredBytes: 27 },
    },
  });
});

it("keeps a short file with an invalid DfuSe version malformed", async () => {
  const bytes = Buffer.from("DfuSe\x02", "latin1");
  await expect(read(bytes)).rejects.toMatchObject({
    parseFailure: { kind: "malformed", format: "dfuse" },
  });
});
