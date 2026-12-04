import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parseBinaryTarget } from "../../../src/application/BinaryTargetResolver.js";
import {
  ghidraXtensaLimitations,
  ghidraXtensaUnsupportedReason,
} from "../../../src/ghidra/GhidraXtensaProfile.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import {
  assertXtensaCFixturePseudocode,
  assertXtensaFixtureInstructions,
  assertXtensaFixturePseudocode,
  parseXtensaReadelf,
} from "./xtensa-checks.mjs";
import {
  mutateXtensaFixture,
  writeXtensaFixture,
  XTENSA_FIXTURE_SYMBOLS,
} from "./xtensa-fixture.mjs";

// GNU readelf 2.43.1 (Espressif esp-14.2.0_20251107) output for the
// source-owned fixture. This tests the reader boundary, not Ghidra.
const readelf = `ELF Header:
  Magic:   7f 45 4c 46 01 01 01 00 00 00 00 00 00 00 00 00
  Class:                             ELF32
  Data:                              2's complement, little endian
  Version:                           1 (current)
  OS/ABI:                            UNIX - System V
  ABI Version:                       0
  Type:                              EXEC (Executable file)
  Machine:                           Tensilica Xtensa Processor
  Version:                           0x1
  Entry point address:               0x40080004
  Start of program headers:          52 (bytes into file)
  Start of section headers:          4344 (bytes into file)
  Flags:                             0x300
  Size of this header:               52 (bytes)
  Size of program headers:           32 (bytes)
  Number of program headers:         1
  Size of section headers:           40 (bytes)
  Number of section headers:         6
  Section header string table index: 5

Symbol table '.symtab' contains 4 entries:
   Num:    Value  Size Type    Bind   Vis      Ndx Name
     0: 00000000     0 NOTYPE  LOCAL  DEFAULT  UND
     1: 40080000     4 OBJECT  GLOBAL DEFAULT    1 rea_xtensa_literal
     2: 40080004    13 FUNC    GLOBAL DEFAULT    1 rea_xtensa_entry
     3: 40080014     8 FUNC    GLOBAL DEFAULT    1 rea_xtensa_leaf

Displaying notes found in: .xtensa.info
  Owner                Data size \tDescription
  Xtensa_Info          0x00000020\tNT_VERSION (version)\t   description data: 55 53 45 5f 41 42 53 4f 4c 55 54 45 5f 4c 49 54 45 52 41 4c 53 3d 30 0a 41 42 49 3d 30 0a 00 00
`;
const names = Object.keys(XTENSA_FIXTURE_SYMBOLS);

const instruction = (
  mnemonic: string,
  bytes: string,
  flow: { kind: string; direct_destinations: string[] },
  references: { target_address: string }[] = [],
) => ({
  status: "decoded",
  architecture: "Xtensa:LE:32:default",
  mnemonic,
  bytes,
  flow,
  references,
});
const decoded = {
  entry: instruction("entry", "364100", {
    kind: "fallthrough",
    direct_destinations: [],
  }),
  l32r: instruction(
    "l32r",
    "a1feff",
    { kind: "fallthrough", direct_destinations: [] },
    [{ target_address: "0x40080000" }],
  ),
  call8: instruction("call8", "a50000", {
    kind: "call",
    direct_destinations: ["0x40080014"],
  }),
  retw: instruction("retw.n", "1df0", {
    kind: "return",
    direct_destinations: [],
  }),
};
const addresses = { leaf: "0x40080014", literal: "0x40080000" };

// Ghidra 12.1.4 decompiled the fixtures this way in verify:ghidra:xtensa;
// Ghidra 12.2 produced the same entry and C-fixture output.
const ENTRY =
  "\nundefined4 rea_xtensa_entry(void)\n\n{\n  undefined4 uVar1;\n  \n  uVar1 = rea_xtensa_leaf(0x12345678);\n  return uVar1;\n}\n\n";
const LEAF =
  "\nint rea_xtensa_leaf(int param_1)\n\n{\n  return param_1 + 7;\n}\n\n";
const C_ENTRY =
  "\n/* WARNING: Unknown calling convention -- yet parameter storage is locked */\n\nuint rea_xtensa_c_entry(void)\n\n{\n  uint uVar1;\n  \n  memw();\n  uVar1 = rea_xtensa_c_scale(rea_xtensa_c_global,5);\n  return uVar1;\n}\n\n";
const C_SCALE =
  "\nuint rea_xtensa_c_scale(uint value,uint factor)\n\n{\n  return value * factor + 0x1234567;\n}\n\n";
const VALUES = { literal: 0x12345678, addend: 7 };
const C_VALUES = {
  global: "rea_xtensa_c_global",
  factor: 5,
  constant: 0x1234567,
};
const entryWith = (body: string) =>
  `undefined4 rea_xtensa_entry(void)\n{\n  ${body}\n}`;
const leafWith = (body: string) =>
  `int rea_xtensa_leaf(int param_1)\n{\n  ${body}\n}`;

describe("Xtensa lane oracle and assertions", () => {
  it("reads the header, symbols and windowed declaration GNU readelf reports", () => {
    expect(parseXtensaReadelf(readelf, names)).toEqual({
      xtensa: {
        elfClass: 32,
        byteOrder: "little",
        type: 2,
        flags: 0x300,
        abi: { status: "declared", abi: "windowed" },
        literals: { status: "declared", literals: "pc-relative" },
      },
      symbols: {
        rea_xtensa_literal: "0x40080000",
        rea_xtensa_entry: "0x40080004",
        rea_xtensa_leaf: "0x40080014",
      },
      descriptor: "USE_ABSOLUTE_LITERALS=0\nABI=0\n",
    });
    expect(() =>
      parseXtensaReadelf(readelf.replace(/Displaying notes[^]*$/u, ""), names),
    ).toThrow(/Xtensa_Info note/u);
  });

  it("accepts the fixture's decoded instructions and refuses a wrong call target", () => {
    expect(() =>
      assertXtensaFixtureInstructions(decoded, addresses),
    ).not.toThrow();
    expect(() =>
      assertXtensaFixtureInstructions(
        {
          ...decoded,
          call8: instruction("call8", "a50000", {
            kind: "call",
            direct_destinations: ["0x40080018"],
          }),
        },
        addresses,
      ),
    ).toThrow(/call8 does not target the leaf/u);
    expect(() =>
      assertXtensaFixtureInstructions(
        { ...decoded, l32r: instruction("l32r", "a1feff", decoded.l32r.flow) },
        addresses,
      ),
    ).toThrow(/no reference to its literal/u);
  });

  it("writes a fixture REA admits, and the declaration mutations the lane checks", async () => {
    const directory = await createTestTempDirectory("rea-xtensa-fixture-");
    const fixture = await writeXtensaFixture(directory);
    const target = await parseBinaryTarget(fixture.path);
    if (!target.ok) throw target.error;
    expect(target.value).toMatchObject({
      architecture: "xtensa",
      xtensa: {
        elfClass: 32,
        byteOrder: "little",
        type: 2,
        flags: 0x300,
        abi: { status: "declared", abi: "windowed" },
        literals: { status: "declared", literals: "pc-relative" },
      },
    });
    expect(ghidraXtensaUnsupportedReason(target.value)).toBeNull();
    expect(ghidraXtensaLimitations(target.value)).toEqual([]);
    const parseMutated = async (
      name: string,
      change: Parameters<typeof mutateXtensaFixture>[1],
    ) => {
      const path = join(directory, `${name}.elf`);
      await writeFile(path, mutateXtensaFixture(fixture.bytes, change));
      const mutated = await parseBinaryTarget(path);
      if (!mutated.ok) throw mutated.error;
      return mutated.value;
    };
    const call0 = await parseMutated("call0", { abi: "1" });
    expect(ghidraXtensaUnsupportedReason(call0)).toBeNull();
    expect(ghidraXtensaLimitations(call0)).toEqual([
      expect.stringMatching(/^Call0 ABI \(ABI=1 in \.xtensa\.info\):/u),
    ]);
    for (const [index, [change, reason]] of (
      [
        [{ literals: "1" }, "USE_ABSOLUTE_LITERALS=1"],
        [{ literals: "2" }, "USE_ABSOLUTE_LITERALS=2"],
        [{ abi: "2" }, "ABI=2"],
        [{ renameInfoSection: true }, "has no .xtensa.info section"],
      ] as const
    ).entries())
      expect(
        ghidraXtensaUnsupportedReason(
          await parseMutated(`refused-${index}`, change),
        ),
      ).toContain(reason);
  });
});

describe("Xtensa lane decompiled dataflow", () => {
  it.each([
    { name: "Ghidra 12.1.4 output", entry: ENTRY, leaf: LEAF },
    {
      name: "a direct return with a cast and a decimal literal",
      entry: entryWith("return (undefined4)rea_xtensa_leaf(305419896);"),
      leaf: leafWith("return 7 + param_1;"),
    },
  ])("accepts the call8 dataflow in $name", ({ entry, leaf }) => {
    expect(() =>
      assertXtensaFixturePseudocode(entry, leaf, VALUES),
    ).not.toThrow();
  });

  it.each([
    {
      name: "the literal returned instead of passed",
      entry: entryWith("rea_xtensa_leaf(0);\n  return 0x12345678;"),
      leaf: LEAF,
      error: /must pass 0x12345678 to rea_xtensa_leaf/u,
    },
    {
      name: "an unmodeled argument register",
      entry: ENTRY.replace("0x12345678", "in_a10"),
      leaf: LEAF,
      error: /must pass 0x12345678 to rea_xtensa_leaf/u,
    },
    {
      name: "the call result discarded",
      entry: entryWith("rea_xtensa_leaf(0x12345678);\n  return 0;"),
      leaf: LEAF,
      error: /must return the rea_xtensa_leaf result/u,
    },
    {
      name: "the call result overwritten",
      entry: ENTRY.replace("return uVar1", "uVar1 = 0;\n  return uVar1"),
      leaf: LEAF,
      error: /must return the rea_xtensa_leaf result/u,
    },
    {
      name: "the call result incremented",
      entry: ENTRY.replace("return uVar1", "uVar1++;\n  return uVar1"),
      leaf: LEAF,
      error: /must return the rea_xtensa_leaf result/u,
    },
    {
      name: "a leaf that ignores its argument",
      entry: ENTRY,
      leaf: leafWith("return in_a2 + 7;"),
      error: /must return its argument plus 7/u,
    },
    ...[
      "param_1 = param_1 + 100;",
      "param_1 += 100;",
      "param_1++;",
      "--param_1;",
      "(param_1) = param_1 + 100;",
      "*(&param_1) = 0;",
    ].map((write) => ({
      name: `a leaf that writes its argument (${write})`,
      entry: ENTRY,
      leaf: leafWith(`${write}\n  return param_1 + 7;`),
      error: /rea_xtensa_leaf must hold only its return statement/u,
    })),
    {
      name: "a narrowed argument",
      entry: entryWith("return rea_xtensa_leaf((char)0x12345678);"),
      leaf: LEAF,
      error: /must pass 0x12345678 to rea_xtensa_leaf/u,
    },
    {
      name: "a narrowed leaf argument",
      entry: ENTRY,
      leaf: leafWith("return (char)param_1 + 7;"),
      error: /must return its argument plus 7/u,
    },
    {
      name: "a jump past the returned call",
      entry: entryWith(
        "goto done;\n  return rea_xtensa_leaf(0x12345678);\n  done: return 0;",
      ),
      leaf: LEAF,
      error: /rea_xtensa_entry is not one straight-line function/u,
    },
    {
      name: "a branch before the call",
      entry: ENTRY.replace("uVar1 = ", "if (in_a2 != 0) return 0;\n  uVar1 = "),
      leaf: LEAF,
      error: /rea_xtensa_entry is not one straight-line function/u,
    },
    {
      name: "a second return after the call's",
      entry: ENTRY.replace("return uVar1;", "return uVar1;\n  return 0;"),
      leaf: LEAF,
      error: /rea_xtensa_entry must end in its only return statement/u,
    },
    {
      name: "a labelled leaf",
      entry: ENTRY,
      leaf: leafWith("top: return param_1 + 7;"),
      error: /rea_xtensa_leaf is not one straight-line function/u,
    },
    ...["(uVar1) = 0;", "rea_xtensa_other();"].map((statement) => ({
      name: `a statement between the call and its return (${statement})`,
      entry: ENTRY.replace("return uVar1", `${statement}\n  return uVar1`),
      leaf: LEAF,
      error: /must return the rea_xtensa_leaf result/u,
    })),
  ])("refuses $name", ({ entry, leaf, error }) => {
    expect(() => assertXtensaFixturePseudocode(entry, leaf, VALUES)).toThrow(
      error,
    );
  });
});

describe("Xtensa lane decompiled C dataflow", () => {
  it.each([
    { name: "Ghidra 12.1.4 output", entry: C_ENTRY, scale: C_SCALE },
    {
      name: "a direct return and reordered operands",
      entry:
        "uint rea_xtensa_c_entry(void)\n{\n  return rea_xtensa_c_scale(rea_xtensa_c_global,5);\n}",
      scale: C_SCALE.replace(
        "value * factor + 0x1234567",
        "0x1234567 + (factor * value)",
      ),
    },
  ])("accepts the C fixture dataflow in $name", ({ entry, scale }) => {
    expect(() =>
      assertXtensaCFixturePseudocode(entry, scale, C_VALUES),
    ).not.toThrow();
  });

  it.each([
    {
      name: "swapped call8 arguments",
      entry: C_ENTRY.replace("rea_xtensa_c_global,5", "5,rea_xtensa_c_global"),
      scale: C_SCALE,
      error: /must pass rea_xtensa_c_global, 0x5 to rea_xtensa_c_scale/u,
    },
    {
      name: "the C call result discarded",
      entry: C_ENTRY.replace(
        "uVar1 = rea_xtensa_c_scale",
        "rea_xtensa_c_scale",
      ).replace("return uVar1", "return 0"),
      scale: C_SCALE,
      error: /must return the rea_xtensa_c_scale result/u,
    },
    {
      name: "the constant without the product",
      entry: C_ENTRY,
      scale: C_SCALE.replace("value * factor + ", ""),
      error: /must return value \* factor \+ 0x1234567/u,
    },
    {
      name: "a callee that writes its value before the product",
      entry: C_ENTRY,
      scale: C_SCALE.replace("  return", "  value = value << 1;\n  return"),
      error: /rea_xtensa_c_scale must hold only its return statement/u,
    },
  ])("refuses $name", ({ entry, scale, error }) => {
    expect(() =>
      assertXtensaCFixturePseudocode(entry, scale, C_VALUES),
    ).toThrow(error);
  });
});
