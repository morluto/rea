import { describe, expect, it } from "vitest";

import { disassembleEvmBytecode } from "./evmInstructions.js";
import { EVM_FORKS, type EvmFork } from "./evmOpcodes.js";

const decode = (hex: string, fork: EvmFork | "unknown" = "cancun") =>
  disassembleEvmBytecode(Buffer.from(hex, "hex"), fork);

describe("EVM disassembly", () => {
  it("keeps JUMPDEST-like PUSH data out of the instruction stream", () => {
    const report = decode("6003565b00");
    expect(
      report.instructions.map(({ pc, mnemonic }) => [pc, mnemonic]),
    ).toEqual([
      [0, "PUSH1"],
      [2, "JUMP"],
      [3, "JUMPDEST"],
      [4, "STOP"],
    ]);
    expect(report.blocks[0]?.jump).toEqual({ status: "direct", target_pc: 3 });

    const hidden = decode("600456605b00");
    expect(hidden.blocks[0]?.jump).toEqual({
      status: "invalid_target",
      target_pc: 4,
    });
    expect(hidden.instructions[2]?.immediate).toEqual({
      start: 4,
      end: 5,
      hex: "5b",
      missing_bytes: 0,
    });
  });

  it("reports the bytes missing from a truncated PUSH", () => {
    const report = decode("7fabcd");
    expect(report.instructions).toEqual([
      {
        pc: 0,
        opcode: "0x7f",
        mnemonic: "PUSH32",
        status: "defined",
        immediate: { start: 1, end: 3, hex: "abcd", missing_bytes: 30 },
      },
    ]);
    expect(report.blocks).toMatchObject([{ end_pc: 3, exit: "end_of_code" }]);
  });

  it.each([
    ["5f", "PUSH0", "shanghai"],
    ["5c", "TLOAD", "cancun"],
    ["5d", "TSTORE", "cancun"],
    ["5e", "MCOPY", "cancun"],
    ["49", "BLOBHASH", "cancun"],
    ["4a", "BLOBBASEFEE", "cancun"],
    ["1e", "CLZ", "osaka"],
  ] as const)("admits 0x%s (%s) from %s", (hex, mnemonic, introduced_in) => {
    const before = EVM_FORKS[EVM_FORKS.indexOf(introduced_in) - 1]!;
    expect(decode(`${hex}00`, before)).toMatchObject({
      instructions: [
        { mnemonic, status: "undefined", introduced_in },
        { mnemonic: "STOP" },
      ],
      blocks: [{ exit: "undefined_opcode" }, { exit: "stop" }],
      graph_coverage: "complete",
    });
    expect(decode(`${hex}00`, introduced_in)).toMatchObject({
      instructions: [{ mnemonic, status: "defined" }, { mnemonic: "STOP" }],
      blocks: [{ exit: "stop" }],
      graph_coverage: "complete",
    });
    expect(decode(`${hex}00`, "unknown")).toMatchObject({
      instructions: [
        { mnemonic, status: "fork_dependent", introduced_in },
        { mnemonic: "STOP" },
      ],
      counts: { fork_dependent_opcodes: 1 },
      graph_coverage: "partial",
    });
  });

  it("decodes every byte for Prague as it does for Cancun", () => {
    const hex = Array.from({ length: 256 }, (_, byte) =>
      byte.toString(16).padStart(2, "0"),
    );
    for (const byte of hex)
      expect(decode(`${byte}00`, "prague")).toEqual(
        decode(`${byte}00`, "cancun"),
      );
  });

  it("continues the block after CLZ when the fork is unknown", () => {
    const code = "5b5f1e9056";
    expect(decode(code, "unknown").blocks).toMatchObject([
      { start_pc: 0, end_pc: 5, instruction_count: 5, exit: "jump" },
    ]);
    expect(decode(code, "prague").blocks).toMatchObject([
      { end_pc: 3, exit: "undefined_opcode" },
      { start_pc: 3, exit: "jump" },
    ]);
  });

  it("does not call an unassigned opcode settled when the fork is unknown", () => {
    expect(decode("0c00", "unknown")).toMatchObject({
      instructions: [{ mnemonic: null, status: "undefined" }, {}],
      graph_coverage: "partial",
    });
    expect(decode("0c00", "osaka").graph_coverage).toBe("complete");
  });
});

describe("EVM basic blocks", () => {
  it("separates computed jumps from resolved ones", () => {
    const report = decode("6000355657005b00");
    expect(report.blocks).toEqual([
      {
        start_pc: 0,
        end_pc: 4,
        instruction_count: 3,
        exit: "jump",
        fallthrough_pc: null,
        jump: { status: "unresolved", target_pc: null },
      },
      {
        start_pc: 4,
        end_pc: 5,
        instruction_count: 1,
        exit: "jumpi",
        fallthrough_pc: 5,
        jump: { status: "unresolved", target_pc: null },
      },
      {
        start_pc: 5,
        end_pc: 6,
        instruction_count: 1,
        exit: "stop",
        fallthrough_pc: null,
        jump: null,
      },
      {
        start_pc: 6,
        end_pc: 8,
        instruction_count: 2,
        exit: "stop",
        fallthrough_pc: null,
        jump: null,
      },
    ]);
    expect(report).toMatchObject({
      counts: { unresolved_jumps: 2, direct_jumps: 0 },
      graph_coverage: "partial",
    });
  });

  it("falls through into a JUMPDEST and resolves a PUSH0 loop", () => {
    expect(decode("5b5f56").blocks[0]?.jump).toEqual({
      status: "direct",
      target_pc: 0,
    });
    expect(decode("60015b00").blocks[0]).toMatchObject({
      exit: "fallthrough",
      fallthrough_pc: 2,
    });
  });

  it("keeps a jump target wider than a safe integer out of target_pc", () => {
    expect(decode(`7f${"ff".repeat(32)}56`).blocks[0]?.jump).toEqual({
      status: "invalid_target",
      target_pc: null,
    });
  });

  it("covers every byte once and accepts empty code", () => {
    const code = Array.from({ length: 256 }, (_, byte) =>
      byte.toString(16).padStart(2, "0"),
    ).join("");
    const { instructions, blocks } = decode(code);
    let pc = 0;
    for (const row of instructions) {
      expect(row.pc).toBe(pc);
      pc = row.immediate?.end ?? pc + 1;
    }
    expect(pc).toBe(256);
    expect(blocks.map(({ start_pc }) => start_pc)).toEqual([
      0,
      ...blocks.slice(0, -1).map(({ end_pc }) => end_pc),
    ]);
    expect(decode("")).toMatchObject({
      instructions: [],
      blocks: [],
      graph_coverage: "complete",
    });
  });
});
