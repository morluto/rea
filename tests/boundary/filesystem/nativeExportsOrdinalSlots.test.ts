import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";
import { peExportImage } from "../../fixtures/binaryDiagnostics/nativeExports.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { readNativeExports } from "../../support/nativeExports.js";

it("reports the last PE ordinal when an unused EAT slot follows it", async () => {
  const root = await createTestTempDirectory("rea-pe-export-last-ordinal-");
  const path = join(root, "exports.dll");
  await writeFile(
    path,
    peExportImage({
      ordinalBase: 0xffff,
      functions: [{ rva: 0x1300 }, null],
      names: [{ name: "Kept", index: 0 }],
    }),
  );

  const report = await readNativeExports(path);
  expect(report).toMatchObject({
    format: "pe",
    coverage: { status: "complete", examined_entries: 2, exports: 1 },
    issues: [],
    exports: [
      {
        name: "Kept",
        ordinal: 0xffff,
        address: "0x180001300",
        forwarder: null,
      },
    ],
  });
});

it("preserves biased PE ordinals above the name-table index width", async () => {
  const root = await createTestTempDirectory("rea-pe-biased-ordinal-");
  const cases = [
    { name: "word-base", base: 0x10000, index: 0, ordinal: 0x10000 },
    {
      name: "maximum-dword-base",
      base: 0xffffffff,
      index: 0,
      ordinal: 0xffffffff,
    },
    {
      name: "sum-above-dword",
      base: 0xffffffff,
      index: 1,
      ordinal: 0x1_0000_0000,
    },
  ];

  for (const fixture of cases) {
    const path = join(root, `${fixture.name}.dll`);
    const functions = Array.from({ length: fixture.index + 1 }, (_, row) =>
      row === fixture.index ? { rva: 0x1300 } : null,
    );
    await writeFile(
      path,
      peExportImage({
        ordinalBase: fixture.base,
        functions,
        names: [{ name: "Named", index: fixture.index }],
      }),
    );

    const report = await readNativeExports(path);
    expect(report).toMatchObject({
      format: "pe",
      coverage: {
        status: "complete",
        examined_entries: fixture.index + 1,
        exports: 1,
      },
      exports: [{ name: "Named", ordinal: fixture.ordinal }],
    });
  }
});

it.each([32, 64] as const)(
  "requires a PE%s export-name terminator inside the declared section extent",
  async (bits) => {
    const root = await createTestTempDirectory("rea-pe-export-extent-");
    const path = join(root, "exports.dll");
    const bytes = peExportImage({
      bits,
      functions: [{ rva: 0x2000 }, { rva: 0x2010 }],
      names: [
        { name: "Kept", index: 0 },
        { name: "TailNote", index: 1 },
      ],
    });
    const tailName = Buffer.from("TailNote\0");
    const lastNameOffset = bytes.indexOf(tailName) - 0x400;
    const nameEnd = lastNameOffset + tailName.length;
    const virtualSizeField = 152 + (bits === 32 ? 224 : 240) + 8;

    for (const [size, expectedNames] of [
      [0, ["Kept", "TailNote"]],
      [nameEnd, ["Kept", "TailNote"]],
      [nameEnd - 1, ["Kept"]],
    ] as const) {
      bytes.writeUInt32LE(size, virtualSizeField);
      await writeFile(path, bytes);
      const report = await readNativeExports(path);
      expect(report.exports.map(({ name }) => name)).toEqual(expectedNames);
      expect(report.coverage).toMatchObject({
        status: expectedNames.length === 2 ? "complete" : "partial",
        examined_entries: 2,
      });
      expect(report.issues).toMatchObject(
        expectedNames.length === 2
          ? []
          : [{ code: "name_unreadable", location: "0x1211" }],
      );
    }
  },
);
