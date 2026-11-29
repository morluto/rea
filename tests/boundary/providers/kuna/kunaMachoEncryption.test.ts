import { expect, it as test } from "vitest";

import { encryptedMacho } from "../../../../src/domain/apple/machoEncryption.fixture.js";
import { run, session } from "./kunaSessionFixture.js";

const it = test.skipIf(process.platform === "win32");

const encryptionNotes = async (cryptid: number) => {
  const { open } = await session(
    "rea-kuna-macho-encryption-",
    {},
    {},
    undefined,
    undefined,
    { bytes: encryptedMacho(cryptid), format: "mach-o", architecture: "arm64" },
  );
  return (await run(open(), "health")).limitations.join("\n");
};

it("states the ciphertext range of an encrypted slice on Kuna results", async () => {
  expect(await encryptionNotes(1)).toContain(
    "Bytes 16384-32768 (input file offsets, end exclusive) of the slice at offset 0 are ciphertext (cryptid 1), at VM addresses 0x100004000-0x100008000 (end exclusive)",
  );
});

it("adds no encryption limitation for an unencrypted slice", async () => {
  expect(await encryptionNotes(0)).not.toMatch(/ciphertext|Encryption status/u);
});
