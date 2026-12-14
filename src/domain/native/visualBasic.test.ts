import { describe, expect, it } from "vitest";
import {
  ansiText,
  classifyVisualBasic,
  fixedAnsiText,
  formatGuid,
  isVbIdentifier,
  readImportJump,
  readPcodeStubDescriptor,
  readVbEntryStub,
  visualBasicObjectKind,
  visualBasicSchema,
  type VisualBasicReport,
} from "./visualBasic.js";

const entry = (magic: string | null): VisualBasicReport["entry"] => ({
  rva: 0x1000,
  offset: 0x400,
  header_va: "0x401100",
  header_magic_hex: magic,
  call_target_rva: 0x1010,
});
const runtime: VisualBasicReport["runtime"] = {
  dll: "MSVBVM60.DLL",
  function: "ThunRTMain",
  ordinal: 100,
  iat_rva: 0x1008,
};
const header = {} as NonNullable<VisualBasicReport["header"]>;

describe("Visual Basic verdict", () => {
  it.each([
    ["x86", entry("56423521"), header, runtime, "identified", null],
    [
      "x86",
      entry("56423521"),
      header,
      null,
      "unknown",
      "runtime_call_unresolved",
    ],
    [
      "x86",
      entry("4d5a9000"),
      null,
      runtime,
      "unknown",
      "header_magic_mismatch",
    ],
    ["x86", entry(null), null, null, "unknown", "header_unmapped"],
    ["x86", null, null, null, "unknown", "no_entry_stub"],
    ["x86_64", null, null, null, "unknown", "not_x86"],
  ] as const)(
    "follows from the entry, header and runtime %#",
    (architecture, stub, decoded, call, status, reason) => {
      expect(
        classifyVisualBasic({
          architecture,
          entry: stub,
          header: decoded,
          runtime: call,
        }),
      ).toMatchObject({ status, unknown_reason: reason });
    },
  );

  const report = (
    overrides: Partial<VisualBasicReport> = {},
  ): Record<string, unknown> => {
    const base = {
      artifact: { path: "/a.exe", sha256: "0".repeat(64), bytes: 4096 },
      format: "pe",
      architecture: "x86",
      image_base: "0x400000",
      entry: null,
      runtime: null,
      header: null,
      project: null,
      object_table: null,
      objects: [],
      gui_table: [],
      issues: [],
      coverage: {
        status: "complete",
        stop_reason: null,
        declared_objects: 0,
        examined_objects: 0,
        examined_controls: 0,
        examined_methods: 0,
        issues: 0,
      },
      limitations: ["bounded"],
      ...overrides,
    };
    return {
      ...base,
      verdict:
        overrides.verdict ??
        classifyVisualBasic(base as unknown as VisualBasicReport),
      compilation: overrides.compilation ?? null,
    };
  };

  it("accepts a report whose verdict follows from its facts", () => {
    expect(visualBasicSchema.safeParse(report()).success).toBe(true);
  });

  it("rejects a verdict, compilation or coverage its facts do not support", () => {
    expect(
      visualBasicSchema.safeParse(
        report({
          verdict: {
            status: "identified",
            unknown_reason: null,
            basis: "claimed",
          },
        }),
      ).success,
    ).toBe(false);
    expect(
      visualBasicSchema.safeParse(report({ compilation: "native" })).success,
    ).toBe(false);
    expect(
      visualBasicSchema.safeParse(
        report({
          coverage: {
            status: "complete",
            stop_reason: "max_objects",
            declared_objects: 2,
            examined_objects: 1,
            examined_controls: 0,
            examined_methods: 0,
            issues: 0,
          },
        }),
      ).success,
    ).toBe(false);
  });
});

describe("entry and method stubs", () => {
  it("reads push imm32; call rel32 and nothing else", () => {
    const stub = Buffer.from("6844244000e8eeffffff", "hex");
    expect(readVbEntryStub(stub)).toEqual({
      headerVa: 0x402444,
      callDisplacement: -0x12,
    });
    expect(readVbEntryStub(Buffer.from("5589e583ec08e8000000", "hex"))).toBe(
      undefined,
    );
    expect(readVbEntryStub(stub.subarray(0, 9))).toBe(undefined);
  });

  it("reads the IAT slot of jmp dword ptr [imm32]", () => {
    expect(readImportJump(Buffer.from("ff2524124000", "hex"))).toBe(0x401224);
    expect(readImportJump(Buffer.from("e92412400000", "hex"))).toBe(undefined);
  });

  it("follows both P-code stub forms and nothing else", () => {
    expect(readPcodeStubDescriptor(Buffer.from("ba78563412e9", "hex"))).toBe(
      0x12345678,
    );
    expect(readPcodeStubDescriptor(Buffer.from("33c0ba78563412", "hex"))).toBe(
      0x12345678,
    );
    expect(readPcodeStubDescriptor(Buffer.from("33c0bb78563412", "hex"))).toBe(
      undefined,
    );
  });
});

describe("object kinds", () => {
  it.each([
    [0x18001, "module"],
    [0x118003, "interface-object"],
    [0x1da003, "interface-object"],
    [0x158003, "interface-object"],
    [0x158803, "interface-object"],
    [0x800002, "interface-object"],
    [0x18083, "form"],
  ] as const)("reads 0x%s as %s", (flags, kind) => {
    expect(visualBasicObjectKind(flags)).toBe(kind);
  });
});

describe("names", () => {
  it("keeps ASCII as text and other bytes as hex", () => {
    expect(ansiText(Buffer.from("frmMain"))).toEqual({
      text: "frmMain",
      hex: null,
    });
    expect(ansiText(Buffer.from([0x66, 0xe9]))).toEqual({
      text: null,
      hex: "66e9",
    });
    expect(fixedAnsiText(Buffer.from("*\0\0garbage"))).toEqual({
      text: "*",
      hex: null,
    });
  });

  it("accepts VB identifiers only", () => {
    for (const name of ["Run", "cmdGo_Click", "x1"])
      expect(isVbIdentifier(Buffer.from(name))).toBe(true);
    for (const name of ["", "@", "1x", "_x", "a b"])
      expect(isVbIdentifier(Buffer.from(name))).toBe(false);
    expect(isVbIdentifier(Buffer.from([0x82, 0xa0]))).toBe(true);
  });

  it("formats a little-endian GUID in registry form", () => {
    expect(
      formatGuid(Buffer.from("f24ead339966cf11b70c00aa0060d393", "hex")),
    ).toBe("{33AD4EF2-6699-11CF-B70C-00AA0060D393}");
  });
});
