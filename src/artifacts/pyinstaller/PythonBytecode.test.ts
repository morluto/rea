import { open } from "node:fs/promises";
import { expect, it } from "vitest";

import { closedAfterTest } from "../../../tests/support/closedAfterTest.js";

import { createTestTempFile } from "../../../tests/fixtures/temporaryDirectory.js";
import { pyzArchive } from "./CArchive.fixture.js";
import { pythonVersionForMagic } from "./PythonBytecode.js";
import { readPyzArchive } from "./PyzArchive.js";

const magicBytes = (magic: number): Buffer => {
  const bytes = Buffer.from([0, 0, 0x0d, 0x0a]);
  bytes.writeUInt16LE(magic, 0);
  return bytes;
};

it.each([
  [3394, "3.7"],
  [3413, "3.8"],
  [3425, "3.9"],
  [3439, "3.10"],
  [3495, "3.11"],
  [3531, "3.12"],
  [3571, "3.13"],
  [3627, "3.14"],
  [3666, "3.15"],
] as const)("maps final magic %i to Python %s", (magic, version) => {
  expect(pythonVersionForMagic(magicBytes(magic))).toBe(version);
});

it.each([3392, 3412, 3550, 3663])(
  "does not reconstruct headers for non-final magic %i",
  (magic) => {
    expect(pythonVersionForMagic(magicBytes(magic))).toBeUndefined();
  },
);

it("lists modules from a Python 3.15 PYZ", async () => {
  const image = pyzArchive({
    magic: magicBytes(3666),
    modules: [{ name: "json.decoder", typeCode: 0, body: Buffer.from("x") }],
  });
  const path = await createTestTempFile("rea-pyz-315-", "image.pyz", image);
  const handle = closedAfterTest(await open(path, "r"));
  const parsed = await readPyzArchive(handle, 0, image.length);
  expect(parsed).toMatchObject({
    ok: true,
    value: { kind: "entries", pythonVersion: "3.15" },
  });
  if (!parsed.ok || parsed.value.kind !== "entries")
    throw new Error("Expected PYZ entries");
  expect(parsed.value.entries).toMatchObject([
    { name: "json.decoder", typeCode: 0, role: "module" },
  ]);
});
