import { readFile } from "node:fs/promises";
import { beforeAll, expect, it } from "vitest";

beforeAll(async () => {
  await import("../../../../scripts/create-ghidra-windows-fixture.mjs");
});

it("sets the x86 EXE return value after its SEH call", async () => {
  const bytes = await readFile(
    new URL(
      "../../../../build/fixtures/rea-ghidra-windows-x86.exe",
      import.meta.url,
    ),
  );
  expect(bytes[0x210]).toBe(0xe8);
  // Decode the CALL rel32 independently of the fixture's byte encoder.
  expect(0x401015 + bytes.readInt32LE(0x211)).toBe(0x401080);
  expect([...bytes.subarray(0x215, 0x21b)]).toEqual([
    0xb8, 0x2a, 0, 0, 0, 0xc3,
  ]);
});

it.each(["rea-ghidra-windows.exe", "rea-ghidra-windows-x86.dll"])(
  "keeps %s as an independent return-42 leaf",
  async (filename) => {
    const bytes = await readFile(
      new URL(`../../../../build/fixtures/${filename}`, import.meta.url),
    );
    expect([...bytes.subarray(0x210, 0x216)]).toEqual([
      0xb8, 0x2a, 0, 0, 0, 0xc3,
    ]);
  },
);
