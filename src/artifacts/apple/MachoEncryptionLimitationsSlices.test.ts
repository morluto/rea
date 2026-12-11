import { expect, it, vi } from "vitest";

import { plaintextBesideEncryptedSlice } from "../../domain/apple/machoEncryption.fixture.js";
import type { MachoEncryptionFacts } from "../../domain/apple/machoEncryption.js";
import { machoTargetEncryptionLimitations } from "../../domain/apple/machoEncryptionLimitations.js";

const read = vi.hoisted(() => ({ facts: [] as unknown[] }));

vi.mock("../../domain/apple/machoEncryptionReader.js", async (original) => {
  const reader =
    await original<
      typeof import("../../domain/apple/machoEncryptionReader.js")
    >();
  return {
    ...reader,
    readMachoEncryption: async (
      ...args: Parameters<typeof reader.readMachoEncryption>
    ) => {
      const facts = await reader.readMachoEncryption(...args);
      read.facts.push(facts);
      return facts;
    },
  };
});

it("maps the ciphertext range of the selected slice only", async () => {
  const image = plaintextBesideEncryptedSlice();
  await machoTargetEncryptionLimitations(
    async (position, length) => image.subarray(position, position + length),
    image.byteLength,
    0x4000,
    { kind: "rea-universal-container", engine: "Fixture" },
  );
  const [facts] = read.facts as MachoEncryptionFacts[];
  if (facts?.status !== "parsed") throw new Error("Expected parsed slices");
  expect(
    facts.slices.map(({ container_file_offset, range }) => [
      container_file_offset,
      range?.mapping,
    ]),
  ).toEqual([
    [0x4000, expect.objectContaining({ status: "mapped" })],
    [
      0xc000,
      {
        status: "unknown",
        reason: "range mapping was not requested for this slice",
      },
    ],
  ]);
});
