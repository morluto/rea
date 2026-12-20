import { Uint8ArrayReader, ZipReader } from "@zip.js/zip.js";
import { expect, it, vi } from "vitest";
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
    const reader = new ZipArtifactReader(path, "jar");
    try {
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
    } finally {
      await reader.close();
    }
  },
);

it.each([null, { caller: "stopped manifest read" }])(
  "preserves cancellation during manifest decoding with reason %j",
  async (reason) => {
    const reader = new ZipReader(new Uint8ArrayReader(zipArchive([manifest])));
    const caller = new AbortController();
    try {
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
    } finally {
      await reader.close();
    }
  },
);
