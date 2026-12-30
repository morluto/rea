import { describe, expect, it } from "vitest";
import { hardwareInstructionChannelsResultSchema } from "./hardwareInstructionChannels.js";
import { analyzeProcedureHardwareInstructions } from "./hardwareInstructionClassifiers.js";

const analyzeX86 = (
  architecture: "x86" | "x86_64",
  instructions: readonly string[],
) =>
  analyzeProcedureHardwareInstructions({
    procedure: {
      name: "pio_transfer",
      address: "0x7c00",
      classification: null,
      body: { available: false, reason: "fixture" },
    },
    architecture,
    instructions,
  });

describe("x86 string port I/O", () => {
  it.each(["x86", "x86_64"] as const)(
    "reports %s string transfers with a .REP mnemonic suffix as DX port I/O",
    (architecture) => {
      const result = analyzeX86(architecture, [
        "0x7c00: INSB.REP ES:EDI, DX",
        "0x7c02: INSW.REP ES:EDI, DX",
        "0x7c05: INSD.REP ES:EDI, DX",
        "0x7c07: OUTSB.REP DX, ESI",
        "0x7c09: OUTSW.REP DX, ESI",
        "0x7c0c: OUTSD.REP DX, ESI",
      ]);

      expect(
        hardwareInstructionChannelsResultSchema.safeParse(result).success,
      ).toBe(true);
      expect(
        result.channels.map((channel) => [
          channel.instruction_address,
          channel.mnemonic,
          channel.direction,
        ]),
      ).toEqual([
        ["0x7c00", "insb", "read"],
        ["0x7c02", "insw", "read"],
        ["0x7c05", "insd", "read"],
        ["0x7c07", "outsb", "write"],
        ["0x7c09", "outsw", "write"],
        ["0x7c0c", "outsd", "write"],
      ]);
      expect(result.channels[1]).toEqual({
        instruction_index: 1,
        instruction_address: "0x7c02",
        raw_instruction: "0x7c02: INSW.REP ES:EDI, DX",
        mnemonic: "insw",
        category: "port_io",
        direction: "read",
        target: null,
        target_description: "String I/O port indexed by DX",
        target_basis: "unresolved_register",
      });
      expect(result.summary).toEqual({
        by_category: { port_io: 6 },
        distinct_targets: [],
        unresolved_dynamic_count: 6,
      });
    },
  );

  it("reports prefix, suffix and unrepeated spellings alike", () => {
    const result = analyzeX86("x86", [
      "rep insw es:[edi], dx",
      "INSW.REP ES:EDI, DX",
      "INSW ES:EDI, DX",
    ]);

    expect(
      result.channels.map(({ mnemonic, category, direction, target }) => ({
        mnemonic,
        category,
        direction,
        target,
      })),
    ).toEqual(
      Array.from({ length: 3 }, () => ({
        mnemonic: "insw",
        category: "port_io",
        direction: "read",
        target: null,
      })),
    );
  });

  it("leaves repeated memory string operations unmatched", () => {
    const result = analyzeX86("x86", [
      "0x7c00: MOVSD.REP ES:EDI, ESI",
      "0x7c02: STOSD.REP ES:EDI",
    ]);

    expect(result.examined_instruction_count).toBe(2);
    expect(result.channels).toEqual([]);
  });
});

describe("x86 software interrupts and fast system calls", () => {
  it.each([
    ["INT 0x13", "0x13"],
    ["int 13h", "0x13"],
    ["int $0x80", "0x80"],
    ["INT 21", "0x15"],
  ])("reports the vector of %s", (instruction, target) => {
    const result = analyzeX86("x86", [`0x7c00: ${instruction}`]);
    expect(
      hardwareInstructionChannelsResultSchema.safeParse(result).success,
    ).toBe(true);
    expect(result.channels).toEqual([
      {
        instruction_index: 0,
        instruction_address: "0x7c00",
        raw_instruction: `0x7c00: ${instruction}`,
        mnemonic: "int",
        category: "privilege_or_trap",
        direction: "control",
        target,
        target_description: "Software Interrupt",
        target_basis: "immediate_constant",
      },
    ]);
  });

  it("does not guess a vector outside one byte", () => {
    expect(analyzeX86("x86", ["INT 0x100"]).channels).toMatchObject([
      { target: null, target_basis: "unresolved_operand" },
    ]);
  });

  it("reports entry, exit, breakpoint and overflow traps", () => {
    expect(
      analyzeX86("x86", ["SYSENTER", "SYSEXIT", "INT3", "INTO"]).channels.map(
        ({ mnemonic, category }) => [mnemonic, category],
      ),
    ).toEqual(
      ["sysenter", "sysexit", "int3", "into"].map((mnemonic) => [
        mnemonic,
        "privilege_or_trap",
      ]),
    );
  });
});
