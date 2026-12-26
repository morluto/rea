import { readFile } from "node:fs/promises";

import { expect, it } from "vitest";

import { inspectBundleKeyedArchive } from "../../../src/artifacts/apple/KeyedArchiveReader.js";
import {
  keyedArchiveSharedEntryFixture,
  keyedArchiveWideIntegerFixture,
} from "../../fixtures/keyedArchiveWideIntegers.js";
import {
  archiveNumberMetadataCases,
  expectKeyedArchiveNumberMetadata,
  keyedArchiveNumberMetadataFixture,
} from "../../fixtures/keyedArchiveNumberMetadata.js";

it("preserves 16-byte binary integers and adjacent 64-bit integer metadata", async () => {
  const fixture = await keyedArchiveWideIntegerFixture();
  const result = await inspectBundleKeyedArchive({
    bundlePath: fixture.root,
    targetSha256: fixture.digest,
    parameters: { path: "archive.bin" },
  });
  expect(result.archive_sha256).toBe(fixture.digest);
  expect(result.objects).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        id: 1,
        kind: "scalar",
        status: "observed",
        value: {
          $plist_type: "integer",
          decimal: "18446744073709551615",
        },
      }),
      expect.objectContaining({
        id: 2,
        kind: "scalar",
        status: "observed",
        value: {
          $plist_type: "integer",
          decimal: "9223372036854775807",
        },
      }),
    ]),
  );
  expect(result.limitations).not.toContainEqual(
    expect.stringMatching(/metadata could not be completely observed/u),
  );
});

const sharedEntryObjects = [
  expect.objectContaining({
    id: 1,
    status: "observed",
    value: { $plist_type: "integer", decimal: "9007199254740993" },
  }),
  expect.objectContaining({
    id: 2,
    status: "observed",
    value: { $plist_type: "integer", decimal: "9007199254740993" },
  }),
  expect.objectContaining({
    id: 3,
    status: "observed",
    value: { $plist_type: "integer", decimal: "1152921504606846979" },
  }),
];

it("keeps exact integers when two object-table entries share one record", async () => {
  const fixture = await keyedArchiveSharedEntryFixture();
  const result = await inspectBundleKeyedArchive({
    bundlePath: fixture.root,
    targetSha256: fixture.digest,
    parameters: { path: "archive.plist" },
  });
  expect(result.archive_sha256).toBe(fixture.digest);
  expect(result.objects.slice(1)).toEqual(sharedEntryObjects);
  expect(result.limitations).not.toContainEqual(
    expect.stringMatching(/metadata could not be completely observed/u),
  );
  expect(Buffer.compare(await readFile(fixture.path), fixture.bytes)).toBe(0);
});

it.each(archiveNumberMetadataCases)(
  "preserves numeric meaning for $name",
  async (item) => {
    const fixture = await keyedArchiveNumberMetadataFixture(item);
    expectKeyedArchiveNumberMetadata(
      await inspectBundleKeyedArchive({
        bundlePath: fixture.root,
        targetSha256: fixture.digest,
        parameters: { path: "archive.plist" },
      }),
      item,
      fixture.digest,
    );
  },
);
