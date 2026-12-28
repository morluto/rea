import { createHash } from "node:crypto";
import { expect, it } from "vitest";

import { scanCanonicalArtifactInventory } from "../../tests/fixtures/artifactInventory.js";
import { createTestTempFile } from "../../tests/fixtures/temporaryDirectory.js";
import { buildXar } from "./macosPkg/MacosPkg.fixture.js";

const XAR_CONTENT = Buffer.from("installer payload\n".repeat(8));
const xarWithChecksum = (style: string, value: string): Promise<string> =>
  createTestTempFile(
    "rea-macos-pkg-checksum-",
    "fixture.pkg",
    buildXar({
      files: [
        {
          path: "notes.txt",
          bytes: XAR_CONTENT,
          encoding: "application/x-gzip",
          extractedChecksum: { style, value },
        },
      ],
    }),
  );

it.each(["sha1", "sha256", "md5"])(
  "verifies XAR file contents against a recorded %s checksum",
  async (style) => {
    const declared = createHash(style).update(XAR_CONTENT).digest("hex");
    const matching = await scanCanonicalArtifactInventory(
      await xarWithChecksum(style, declared.toUpperCase()),
    );
    expect(matching.integrity_contradictions).toEqual([]);
    expect(
      matching.occurrences.find((row) => row.logical_path === "notes.txt"),
    ).toMatchObject({
      declared_integrity: { algorithm: style, digest: declared },
      hash_status: "verified",
    });

    const damaged = await xarWithChecksum(style, "0".repeat(declared.length));
    await expect(scanCanonicalArtifactInventory(damaged)).rejects.toMatchObject(
      { reason: "integrity" },
    );
    const recorded = await scanCanonicalArtifactInventory(damaged, {
      integrity: "record-and-continue",
    });
    expect(recorded.integrity_contradictions).toEqual([
      expect.objectContaining({
        logical_path: "notes.txt",
        [`declared_${style}`]: "0".repeat(declared.length),
        [`observed_${style}`]: declared,
      }),
    ]);
  },
);

it.each([
  ["an uncompared algorithm", "sha512", "0".repeat(128)],
  ["a digest of the wrong length", "sha1", "abcd"],
])("reports %s without an integrity claim", async (_name, style, value) => {
  const snapshot = await scanCanonicalArtifactInventory(
    await xarWithChecksum(style, value),
  );
  expect(snapshot.integrity_contradictions).toEqual([]);
  const row = snapshot.occurrences.find(
    ({ logical_path }) => logical_path === "notes.txt",
  );
  expect(row?.declared_integrity ?? null).toBeNull();
  expect(row?.format_metadata).toMatchObject({
    extracted_checksum: { algorithm: style, value },
  });
});
