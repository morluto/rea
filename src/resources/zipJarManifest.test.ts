import { Uint8ArrayReader, ZipReader } from "@zip.js/zip.js";
import { expect, it, vi } from "vitest";

import { closedAfterTest } from "../../tests/support/closedAfterTest.js";
import { createTestTempFile } from "../../tests/fixtures/temporaryDirectory.js";
import { collectEntries } from "../../tests/fixtures/artifactEntries.js";
import { zipArchive } from "../domain/desktop/zipArchive.fixture.js";
import { ArtifactReaderFailure } from "./ArtifactReader.js";
import { ZipArtifactReader } from "./ZipArtifactReader.js";
import { observeZipJarManifest } from "./zipJarManifest.js";

const manifest = {
  name: "META-INF/MANIFEST.MF",
  data: "Multi-Release: true\n\n",
};

it.each([
  ["limit", [{ ...manifest, declaredSize: 16_000_001 }], 16_000_000],
  ["unreadable", [{ ...manifest, crc: 0 }], null],
  ["unreadable", [{ ...manifest, flags: 1 }], null],
  ["incomplete-directory", [manifest, { name: "hidden", listed: false }], null],
] as const)(
  "keeps a partial manifest observation for %s",
  async (status, members, limit) => {
    const path = await createTestTempFile(
      "rea-jar-manifest-",
      "test.jar",
      zipArchive(members),
    );
    const reader = closedAfterTest(new ZipArtifactReader(path, "jar"));
    expect(await collectEntries(reader)).toContainEqual(
      expect.objectContaining({ path: manifest.name }),
    );
    expect(reader.formatMetadata()).toEqual({
      kind: "jar-manifest",
      stored_name_overrides: "recorded",
      status,
      manifest_path: status === "incomplete-directory" ? null : manifest.name,
      multi_release: null,
      limit_bytes: limit,
    });
  },
);

it.each([
  {
    name: "a manifest name in another case",
    members: [{ ...manifest, name: "meta-inf/Manifest.mf" }],
    expected: ["present", true, "meta-inf/Manifest.mf"],
  },
  {
    name: "an attribute outside the main section",
    members: [
      {
        ...manifest,
        data: "Manifest-Version: 1.0\r\n\r\nName: x\r\nMulti-Release: true\r\n\r\n",
      },
    ],
    expected: ["present", false, manifest.name],
  },
  {
    name: "a dot-prefixed path",
    members: [{ ...manifest, name: `./${manifest.name}` }],
    expected: ["absent", false, null],
  },
  {
    name: "two manifests that differ in case",
    members: [manifest, { ...manifest, name: "meta-inf/manifest.mf" }],
    expected: ["ambiguous", null, null],
  },
  {
    name: "an attribute without a colon",
    members: [{ ...manifest, data: "Multi-Release true\r\n\r\n" }],
    expected: ["malformed", null, manifest.name],
  },
])(
  "decides whether a JAR is multi-release from $name",
  async ({ members, expected: [status, multi_release, manifest_path] }) => {
    const path = await createTestTempFile(
      "rea-jar-manifest-",
      "test.jar",
      zipArchive(members),
    );
    const reader = closedAfterTest(new ZipArtifactReader(path, "jar"));
    await collectEntries(reader);
    expect(reader.formatMetadata()).toMatchObject({
      status,
      multi_release,
      manifest_path,
    });
  },
);

it.each([null, { caller: "stopped manifest read" }])(
  "preserves cancellation during manifest decoding with reason %j",
  async (reason) => {
    const reader = closedAfterTest(
      new ZipReader(new Uint8ArrayReader(zipArchive([manifest]))),
    );
    const caller = new AbortController();
    const [entry] = await reader.getEntries();
    if (entry === undefined || entry.directory)
      throw new Error("Expected a manifest file");
    vi.spyOn(entry, "getData").mockImplementationOnce(async () => {
      caller.abort(reason);
      throw new Error("ZIP stream interrupted");
    });
    const failure: unknown = await observeZipJarManifest(
      { entry, integrity: "fail" },
      { status: "complete", limitations: [] },
      caller.signal,
    ).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(ArtifactReaderFailure);
    if (!(failure instanceof ArtifactReaderFailure))
      throw new Error("Expected a typed cancellation");
    expect(failure.reason).toBe("cancelled");
    expect(failure.cause).toBe(reason);
    expect(failure.cancellation?.reason).toBe(reason);
  },
);
