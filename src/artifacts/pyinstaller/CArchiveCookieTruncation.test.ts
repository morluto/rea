import { expect, it } from "vitest";

import { collectEntries } from "../../../tests/fixtures/artifactEntries.js";
import { createTestTempFile } from "../../../tests/fixtures/temporaryDirectory.js";
import { PyInstallerArtifactReader } from "../PyInstallerArtifactReader.js";
import {
  PYINSTALLER_COOKIE_V20_BYTES,
  PYINSTALLER_COOKIE_V21_BYTES,
} from "./CArchiveLayout.js";

const CARCHIVE_COOKIE_MAGIC = Buffer.from("MEI\x0c\x0b\x0a\x0b\x0e", "latin1");

const expectCookieFailure = async (
  bytes: Buffer,
  reason: "malformed" | "truncated",
  message: string,
): Promise<void> => {
  const path = await createTestTempFile("rea-pyi-short-cookie-", "app", bytes);
  const reader = new PyInstallerArtifactReader(path);
  try {
    await expect(collectEntries(reader)).rejects.toMatchObject({
      name: "ArtifactReaderFailure",
      reason,
      message: expect.stringContaining(message),
    });
  } finally {
    await reader.close();
  }
};

const commonHeader = () => {
  const bytes = Buffer.alloc(PYINSTALLER_COOKIE_V20_BYTES);
  CARCHIVE_COOKIE_MAGIC.copy(bytes);
  return bytes;
};

it("reports a CArchive cookie cut before its common fields are complete", async () => {
  await expectCookieFailure(
    commonHeader().subarray(0, PYINSTALLER_COOKIE_V20_BYTES - 1),
    "truncated",
    "23 of 24 bytes available",
  );
});

it("reports a magic-only CArchive cookie as truncated", async () => {
  await expectCookieFailure(
    CARCHIVE_COOKIE_MAGIC,
    "truncated",
    "8 of 24 bytes available",
  );
});

it("reports the expected size when the fields identify a modern cookie", async () => {
  const bytes = commonHeader();
  bytes.writeUInt32BE(
    PYINSTALLER_COOKIE_V21_BYTES,
    CARCHIVE_COOKIE_MAGIC.length,
  );
  await expectCookieFailure(bytes, "truncated", "24 of 88 bytes available");
});

it("reports a complete common header with invalid package dimensions as malformed", async () => {
  await expectCookieFailure(
    commonHeader(),
    "malformed",
    "does not describe a table of contents",
  );
});
