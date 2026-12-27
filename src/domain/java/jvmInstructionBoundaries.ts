import { err, ok, type Result } from "../result.js";

export const SPLIT_VERIFIER_MAJOR_VERSION = 51;

export type BytecodeDecodeError =
  | {
      readonly kind: "illegal-opcode";
      readonly pc: number;
      readonly opcode: number;
    }
  | {
      readonly kind: "truncated-instruction";
      readonly pc: number;
    }
  | {
      readonly kind: "illegal-wide-opcode";
      readonly pc: number;
    }
  | {
      readonly kind: "invalid-switch";
      readonly pc: number;
    }
  | {
      readonly kind: "subroutine-instruction";
      readonly pc: number;
      readonly opcode: number;
    };

export interface InstructionBoundaries {
  readonly startsAt: (pc: number) => boolean;
}

const JSR = 0xa8;
const RET = 0xa9;
const JSR_W = 0xc9;
const TABLESWITCH = 0xaa;
const LOOKUPSWITCH = 0xab;
const WIDE = 0xc4;
const IINC = 0x84;

const FIXED_LENGTHS: readonly number[] = (() => {
  const lengths = Array<number>(0xca).fill(1);
  const set = (from: number, to: number, length: number): void => {
    for (let opcode = from; opcode <= to; opcode += 1) lengths[opcode] = length;
  };
  set(0x10, 0x10, 2);
  set(0x11, 0x11, 3);
  set(0x12, 0x12, 2);
  set(0x13, 0x14, 3);
  set(0x15, 0x19, 2);
  set(0x36, 0x3a, 2);
  set(IINC, IINC, 3);
  set(0x99, 0xa8, 3);
  set(0xa9, 0xa9, 2);
  set(TABLESWITCH, LOOKUPSWITCH, 0);
  set(0xb2, 0xb8, 3);
  set(0xb9, 0xba, 5);
  set(0xbb, 0xbb, 3);
  set(0xbc, 0xbc, 2);
  set(0xbd, 0xbd, 3);
  set(0xc0, 0xc1, 3);
  set(WIDE, WIDE, 0);
  set(0xc5, 0xc5, 4);
  set(0xc6, 0xc7, 3);
  set(0xc8, 0xc9, 5);
  return lengths;
})();

const isWideLocalOpcode = (opcode: number): boolean =>
  (opcode >= 0x15 && opcode <= 0x19) ||
  (opcode >= 0x36 && opcode <= 0x3a) ||
  opcode === 0xa9;

const s4 = (code: Uint8Array, at: number): number =>
  (code[at]! << 24) |
  (code[at + 1]! << 16) |
  (code[at + 2]! << 8) |
  code[at + 3]!;

const variableLength = (
  code: Uint8Array,
  pc: number,
  opcode: number,
): Result<number, BytecodeDecodeError> => {
  if (opcode === WIDE) {
    if (pc + 1 >= code.length)
      return err({ kind: "truncated-instruction", pc });
    const modified = code[pc + 1]!;
    if (modified === IINC) return ok(6);
    return isWideLocalOpcode(modified)
      ? ok(4)
      : err({ kind: "illegal-wide-opcode", pc });
  }
  const operands = pc + 1 + ((4 - ((pc + 1) % 4)) % 4);
  const fixedOperands = opcode === TABLESWITCH ? 12 : 8;
  if (operands + fixedOperands > code.length)
    return err({ kind: "truncated-instruction", pc });
  if (opcode === TABLESWITCH) {
    const low = s4(code, operands + 4);
    const high = s4(code, operands + 8);
    if (high < low) return err({ kind: "invalid-switch", pc });
    return ok(operands - pc + 12 + (high - low + 1) * 4);
  }
  const pairs = s4(code, operands + 4);
  if (pairs < 0) return err({ kind: "invalid-switch", pc });
  return ok(operands - pc + 8 + pairs * 8);
};

export function* decodeInstructionBoundariesSteps(
  code: Uint8Array,
  majorVersion: number,
  checkpoint: () => boolean,
): Generator<void, Result<InstructionBoundaries, BytecodeDecodeError>> {
  const noSubroutines = majorVersion >= SPLIT_VERIFIER_MAJOR_VERSION;
  const starts = new Uint8Array(code.length);
  let pc = 0;
  while (pc < code.length) {
    if (checkpoint()) yield;
    const opcode = code[pc]!;
    const fixed = FIXED_LENGTHS[opcode];
    if (fixed === undefined) return err({ kind: "illegal-opcode", pc, opcode });
    const subroutine =
      opcode === JSR ||
      opcode === RET ||
      opcode === JSR_W ||
      (opcode === WIDE && code[pc + 1] === RET);
    if (noSubroutines && subroutine)
      return err({ kind: "subroutine-instruction", pc, opcode });
    let length = fixed;
    if (length === 0) {
      const measured = variableLength(code, pc, opcode);
      if (!measured.ok) return measured;
      length = measured.value;
    }
    if (pc + length > code.length)
      return err({ kind: "truncated-instruction", pc });
    starts[pc] = 1;
    pc += length;
  }
  return ok({
    startsAt: (at) => at >= 0 && at < starts.length && starts[at] === 1,
  });
}
