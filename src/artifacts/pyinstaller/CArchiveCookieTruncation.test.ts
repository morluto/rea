import { expect, it } from "vitest";

import { collectEntries } from "../../../tests/fixtures/artifactEntries.js";
import { createTestTempFile } from "../../../tests/fixtures/temporaryDirectory.js";
import { PyInstallerArtifactReader } from "../PyInstallerArtifactReader.js";

const CARCHIVE_COOKIE_MAGIC = Buffer.from("MEI\x0c\x0b\x0a\x0b\x0e", "latin1");

const expectShortCookie = async (bytes: Buffer): Promise<void> => {
  const path = await createTestTempFile("rea-pyi-short-cookie-", "app", bytes);
  const reader = new PyInstallerArtifactReader(path);
  try {
    await expect(collectEntries(reader)).rejects.toMatchObject({
      name: "ArtifactReaderFailure",
      reason: "truncated",
      message: expect.stringContaining(
        "CArchive cookie extends past the end of the file",
      ),
    });
  } finally {
    await reader.close();
  }
};

it("reports a CArchive cookie cut before its declared size as truncated", async () => {
  await expectShortCookie(
    Buffer.concat([CARCHIVE_COOKIE_MAGIC, Buffer.alloc(16)]),
  );
});

it("reports a magic-only CArchive cookie as truncated", async () => {
  await expectShortCookie(CARCHIVE_COOKIE_MAGIC);
});
