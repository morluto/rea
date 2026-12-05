import { readUint16At, readUint32At } from "../binaryContainer.js";
import {
  formatHexAddress,
  type FirmwareSplitImmediateArchitecture,
  type FirmwareMmioAccessKind,
} from "./firmwareMmio.js";

export interface RawSynthesizedCandidate {
  readonly highFileOffset: number;
  readonly highAddress: bigint;
  readonly highMnemonic: string;
  readonly lowFileOffset: number;
  readonly lowAddress: bigint;
  readonly lowMnemonic: string;
  readonly baseRegister: string;
  readonly pattern: string;
  readonly accessKind: FirmwareMmioAccessKind;
  readonly accessWidthBytes: number | null;
  readonly synthesizedAddress: bigint;
}

export interface DisassembledStreamResult {
  readonly candidates: readonly RawSynthesizedCandidate[];
  readonly decodedInstructions: number;
  readonly consumedBytes: number;
  readonly stoppedByAddressEnd: boolean;
}

interface TrackedHighState {
  readonly baseValue: bigint;
  readonly highFileOffset: number;
  readonly highAddress: bigint;
  readonly rootMnemonic: string;
  readonly highMnemonic: string;
  readonly rootOpLabel: string;
  readonly highOpLabel: string;
  readonly chainSteps: number;
  readonly age: number;
}

const MASK_32 = 0xffff_ffffn;
const MASK_64 = 0xffff_ffff_ffff_ffffn;
const MAX_CHAIN_STEPS = 4;

const signExtend = (value: bigint, bits: number): bigint => {
  const shift = BigInt(bits - 1);
  const signBit = 1n << shift;
  return (value ^ signBit) - signBit;
};

const wrapArch = (value: bigint, is64: boolean): bigint =>
  is64 ? value & MASK_64 : value & MASK_32;

const createTrackedState = (
  baseValue: bigint,
  highFileOffset: number,
  highAddress: bigint,
  mnemonic: string,
  opLabel: string,
): TrackedHighState => ({
  baseValue,
  highFileOffset,
  highAddress,
  rootMnemonic: mnemonic,
  highMnemonic: mnemonic,
  rootOpLabel: opLabel,
  highOpLabel: opLabel,
  chainSteps: 0,
  age: 0,
});

const advanceTrackedState = (
  tracked: TrackedHighState,
  newBaseValue: bigint,
  stepMnemonic: string,
  stepOpLabel: string,
): TrackedHighState => {
  const nextSteps = tracked.chainSteps + 1;
  const highMnemonic =
    nextSteps <= MAX_CHAIN_STEPS
      ? `${tracked.highMnemonic}; ${stepMnemonic}`
      : `${tracked.rootMnemonic}; ...; ${stepMnemonic} (${String(nextSteps)} steps)`;
  const highOpLabel =
    nextSteps <= MAX_CHAIN_STEPS
      ? `${tracked.highOpLabel}+${stepOpLabel}`
      : `${tracked.rootOpLabel}+...+${stepOpLabel}`;
  return {
    baseValue: newBaseValue,
    highFileOffset: tracked.highFileOffset,
    highAddress: tracked.highAddress,
    rootMnemonic: tracked.rootMnemonic,
    highMnemonic,
    rootOpLabel: tracked.rootOpLabel,
    highOpLabel,
    chainSteps: nextSteps,
    // Preserve original high-producer age rather than resetting to 0.
    age: tracked.age,
  };
};

const ageStates = (
  states: Map<number, TrackedHighState>,
  maxWindow: number,
): void => {
  for (const [reg, st] of states) {
    if (st.age + 1 > maxWindow) states.delete(reg);
    else states.set(reg, { ...st, age: st.age + 1 });
  }
};

const RISCV_ABI_NAMES = [
  "zero",
  "ra",
  "sp",
  "gp",
  "tp",
  "t0",
  "t1",
  "t2",
  "s0",
  "s1",
  "a0",
  "a1",
  "a2",
  "a3",
  "a4",
  "a5",
  "a6",
  "a7",
  "s2",
  "s3",
  "s4",
  "s5",
  "s6",
  "s7",
  "s8",
  "s9",
  "s10",
  "s11",
  "t3",
  "t4",
  "t5",
  "t6",
] as const;

const riscvReg = (r: number): string => RISCV_ABI_NAMES[r] ?? `x${String(r)}`;

const decodeRiscvStream = (options: {
  readonly bytes: Buffer;
  readonly scanOffset: number;
  readonly scanStartAddress: bigint;
  readonly is64: boolean;
  readonly maxWindow: number;
  readonly emit: (candidate: RawSynthesizedCandidate) => void;
}): Omit<DisassembledStreamResult, "candidates"> => {
  const { bytes, scanOffset, scanStartAddress, is64, maxWindow, emit } =
    options;
  const maxAddr = is64 ? MASK_64 : MASK_32;
  const states = new Map<number, TrackedHighState>();
  // not-an-allowance: instruction counter over bounded scan slice
  let decodedInstructions = 0;
  // not-an-allowance: byte cursor over bounded scan slice
  let pos = 0;
  let stoppedByAddressEnd = false;

  while (pos + 2 <= bytes.length) {
    const pc = scanStartAddress + BigInt(pos);
    if (pc > maxAddr - 1n) {
      stoppedByAddressEnd = true;
      break;
    }
    const half = readUint16At(bytes, pos, true);
    const is32Bit = (half & 0x3) === 0x3;
    if (is32Bit) {
      if (pos + 4 > bytes.length) break;
      if (pc > maxAddr - 3n) {
        stoppedByAddressEnd = true;
        break;
      }
      const word = readUint32At(bytes, pos, true);
      decodedInstructions += 1;
      ageStates(states, maxWindow);
      const opcode = word & 0x7f;
      const rd = (word >>> 7) & 0x1f;
      const funct3 = (word >>> 12) & 0x7;
      const rs1 = (word >>> 15) & 0x1f;

      if (opcode === 0x37 || opcode === 0x17) {
        const imm20 = (word >>> 12) & 0xfffff;
        const shifted = signExtend(BigInt(imm20) << 12n, 32);
        const opName = opcode === 0x37 ? "lui" : "auipc";
        if (rd !== 0) {
          const baseVal =
            opcode === 0x37
              ? wrapArch(shifted, is64)
              : wrapArch(pc + shifted, is64);
          states.set(
            rd,
            createTrackedState(
              baseVal,
              scanOffset + pos,
              pc,
              `${opName} ${riscvReg(rd)}, 0x${imm20.toString(16)}`,
              opName,
            ),
          );
        }
      } else if (opcode === 0x13 && funct3 === 0) {
        const simm12 = signExtend(BigInt((word >>> 20) & 0xfff), 12);
        const tracked = states.get(rs1);
        if (tracked !== undefined && rd !== 0) {
          if (simm12 === 0n) {
            states.set(rd, tracked);
          } else {
            const addr = wrapArch(tracked.baseValue + simm12, is64);
            const lowMnemonic = `addi ${riscvReg(rd)}, ${riscvReg(rs1)}, ${String(simm12)}`;
            emit({
              highFileOffset: tracked.highFileOffset,
              highAddress: tracked.highAddress,
              highMnemonic: tracked.highMnemonic,
              lowFileOffset: scanOffset + pos,
              lowAddress: pc,
              lowMnemonic,
              baseRegister: riscvReg(rs1),
              pattern: `${tracked.highOpLabel}+addi`,
              accessKind: "address_materialization",
              accessWidthBytes: null,
              synthesizedAddress: addr,
            });
            states.set(
              rd,
              advanceTrackedState(tracked, addr, lowMnemonic, "addi"),
            );
          }
        } else if (rd !== 0) {
          states.delete(rd);
        }
      } else if (opcode === 0x03) {
        const loadNames: Record<number, readonly [string, number]> = {
          0: ["lb", 1],
          1: ["lh", 2],
          2: ["lw", 4],
          3: ["ld", 8],
          4: ["lbu", 1],
          5: ["lhu", 2],
          6: ["lwu", 4],
        };
        const spec = loadNames[funct3];
        const simm12 = signExtend(BigInt((word >>> 20) & 0xfff), 12);
        const tracked = states.get(rs1);
        if (
          spec !== undefined &&
          (spec[1] < 8 || is64) &&
          tracked !== undefined
        ) {
          const addr = wrapArch(tracked.baseValue + simm12, is64);
          emit({
            highFileOffset: tracked.highFileOffset,
            highAddress: tracked.highAddress,
            highMnemonic: tracked.highMnemonic,
            lowFileOffset: scanOffset + pos,
            lowAddress: pc,
            lowMnemonic: `${spec[0]} ${riscvReg(rd)}, ${String(simm12)}(${riscvReg(rs1)})`,
            baseRegister: riscvReg(rs1),
            pattern: `${tracked.highOpLabel}+${spec[0]}`,
            accessKind: "load",
            accessWidthBytes: spec[1],
            synthesizedAddress: addr,
          });
        }
        if (rd !== 0) states.delete(rd);
      } else if (opcode === 0x23) {
        const storeNames: Record<number, readonly [string, number]> = {
          0: ["sb", 1],
          1: ["sh", 2],
          2: ["sw", 4],
          3: ["sd", 8],
        };
        const spec = storeNames[funct3];
        const rs2 = (word >>> 20) & 0x1f;
        const imm = (((word >>> 25) & 0x7f) << 5) | ((word >>> 7) & 0x1f);
        const simm12 = signExtend(BigInt(imm), 12);
        const tracked = states.get(rs1);
        if (
          spec !== undefined &&
          (spec[1] < 8 || is64) &&
          tracked !== undefined
        ) {
          const addr = wrapArch(tracked.baseValue + simm12, is64);
          emit({
            highFileOffset: tracked.highFileOffset,
            highAddress: tracked.highAddress,
            highMnemonic: tracked.highMnemonic,
            lowFileOffset: scanOffset + pos,
            lowAddress: pc,
            lowMnemonic: `${spec[0]} ${riscvReg(rs2)}, ${String(simm12)}(${riscvReg(rs1)})`,
            baseRegister: riscvReg(rs1),
            pattern: `${tracked.highOpLabel}+${spec[0]}`,
            accessKind: "store",
            accessWidthBytes: spec[1],
            synthesizedAddress: addr,
          });
        }
      } else if (
        opcode === 0x63 ||
        opcode === 0x67 ||
        opcode === 0x6f ||
        (opcode === 0x73 && funct3 === 0)
      ) {
        states.clear();
      } else if (opcode === 0x07 || opcode === 0x27 || opcode === 0x0f) {
        // Floating-point loads/stores and FENCE do not write integer GPRs.
      } else if (rd !== 0) {
        states.delete(rd);
      }
      pos += 4;
      continue;
    }

    // 16-bit RVC compressed instruction
    decodedInstructions += 1;
    ageStates(states, maxWindow);
    if (half === 0 || half === 0xffff) {
      states.clear();
      pos += 2;
      continue;
    }
    const quad = half & 0x3;
    const funct3 = (half >>> 13) & 0x7;
    if (quad === 0x0) {
      const rs1Prime = 8 + ((half >>> 7) & 0x7);
      const rdPrime = 8 + ((half >>> 2) & 0x7);
      if (funct3 === 0x0) {
        // C.ADDI4SPN overwrites rd'
        states.delete(rdPrime);
      } else if (funct3 === 0x2 || funct3 === 0x6) {
        // C.LW / C.SW
        const uimm =
          (((half >>> 5) & 0x1) << 6) |
          (((half >>> 10) & 0x7) << 3) |
          (((half >>> 6) & 0x1) << 2);
        const tracked = states.get(rs1Prime);
        const isLoad = funct3 === 0x2;
        if (tracked !== undefined) {
          const addr = wrapArch(tracked.baseValue + BigInt(uimm), is64);
          const mnem = isLoad ? "c.lw" : "c.sw";
          emit({
            highFileOffset: tracked.highFileOffset,
            highAddress: tracked.highAddress,
            highMnemonic: tracked.highMnemonic,
            lowFileOffset: scanOffset + pos,
            lowAddress: pc,
            lowMnemonic: `${mnem} ${riscvReg(rdPrime)}, ${String(uimm)}(${riscvReg(rs1Prime)})`,
            baseRegister: riscvReg(rs1Prime),
            pattern: `${tracked.highOpLabel}+${mnem}`,
            accessKind: isLoad ? "load" : "store",
            accessWidthBytes: 4,
            synthesizedAddress: addr,
          });
        }
        if (isLoad) states.delete(rdPrime);
      } else if (is64 && (funct3 === 0x3 || funct3 === 0x7)) {
        // RV64 C.LD / C.SD
        const uimm = (((half >>> 5) & 0x3) << 6) | (((half >>> 10) & 0x7) << 3);
        const tracked = states.get(rs1Prime);
        const isLoad = funct3 === 0x3;
        if (tracked !== undefined) {
          const addr = wrapArch(tracked.baseValue + BigInt(uimm), is64);
          const mnem = isLoad ? "c.ld" : "c.sd";
          emit({
            highFileOffset: tracked.highFileOffset,
            highAddress: tracked.highAddress,
            highMnemonic: tracked.highMnemonic,
            lowFileOffset: scanOffset + pos,
            lowAddress: pc,
            lowMnemonic: `${mnem} ${riscvReg(rdPrime)}, ${String(uimm)}(${riscvReg(rs1Prime)})`,
            baseRegister: riscvReg(rs1Prime),
            pattern: `${tracked.highOpLabel}+${mnem}`,
            accessKind: isLoad ? "load" : "store",
            accessWidthBytes: 8,
            synthesizedAddress: addr,
          });
        }
        if (isLoad) states.delete(rdPrime);
      } else if (funct3 === 0x4) {
        // Zcb narrow loads/stores or reserved quadrant-0 encoding
        states.delete(rdPrime);
      }
    } else if (quad === 0x1) {
      const rd = (half >>> 7) & 0x1f;
      if (funct3 === 0x0) {
        if (rd !== 0) {
          const nzimm = (((half >>> 12) & 0x1) << 5) | ((half >>> 2) & 0x1f);
          const simm6 = signExtend(BigInt(nzimm), 6);
          const tracked = states.get(rd);
          if (simm6 === 0n) {
            // C.NOP / C.ADDI rd, 0 leaves rd unchanged.
          } else if (tracked !== undefined) {
            const addr = wrapArch(tracked.baseValue + simm6, is64);
            const lowMnemonic = `c.addi ${riscvReg(rd)}, ${String(simm6)}`;
            emit({
              highFileOffset: tracked.highFileOffset,
              highAddress: tracked.highAddress,
              highMnemonic: tracked.highMnemonic,
              lowFileOffset: scanOffset + pos,
              lowAddress: pc,
              lowMnemonic,
              baseRegister: riscvReg(rd),
              pattern: `${tracked.highOpLabel}+c.addi`,
              accessKind: "address_materialization",
              accessWidthBytes: null,
              synthesizedAddress: addr,
            });
            states.set(
              rd,
              advanceTrackedState(tracked, addr, lowMnemonic, "c.addi"),
            );
          } else {
            states.delete(rd);
          }
        }
      } else if (funct3 === 0x1) {
        if (!is64) {
          // RV32 C.JAL
          states.clear();
        } else if (rd !== 0) {
          // RV64 C.ADDIW overwrites rd
          states.delete(rd);
        }
      } else if (funct3 === 0x2) {
        // C.LI overwrites rd
        if (rd !== 0) states.delete(rd);
      } else if (funct3 === 0x3) {
        if (rd === 2) {
          // C.ADDI16SP overwrites sp
          states.delete(2);
        } else if (rd !== 0) {
          const nzimm = (((half >>> 12) & 0x1) << 5) | ((half >>> 2) & 0x1f);
          if (nzimm !== 0) {
            const shifted = signExtend(BigInt(nzimm) << 12n, 18);
            states.set(
              rd,
              createTrackedState(
                wrapArch(shifted, is64),
                scanOffset + pos,
                pc,
                `c.lui ${riscvReg(rd)}, 0x${(nzimm & 0x3f).toString(16)}`,
                "c.lui",
              ),
            );
          } else {
            states.delete(rd);
          }
        }
      } else if (funct3 === 0x4) {
        // C.SRLI / C.SRAI / C.ANDI / C.SUB / C.XOR / C.OR / C.AND / C.SUBW / C.ADDW
        const rdPrime = 8 + ((half >>> 7) & 0x7);
        states.delete(rdPrime);
      } else {
        // C.J / C.BEQZ / C.BNEZ
        states.clear();
      }
    } else {
      // quad === 0x2
      const rd = (half >>> 7) & 0x1f;
      const rs2 = (half >>> 2) & 0x1f;
      const bit12 = (half >>> 12) & 0x1;
      if (funct3 === 0x0) {
        // C.SLLI overwrites rd
        if (rd !== 0) states.delete(rd);
      } else if (funct3 === 0x2 || (is64 && funct3 === 0x3)) {
        // C.LWSP / RV64 C.LDSP overwrites rd
        if (rd !== 0) states.delete(rd);
      } else if (funct3 === 0x4) {
        if (rs2 === 0) {
          // C.JR / C.JALR / C.EBREAK
          states.clear();
        } else if (bit12 === 0) {
          // C.MV rd, rs2
          if (rd !== 0) {
            const src = states.get(rs2);
            if (src !== undefined) states.set(rd, src);
            else states.delete(rd);
          }
        } else if (rd !== 0) {
          // C.ADD rd, rs2 overwrites rd
          states.delete(rd);
        }
      }
    }
    pos += 2;
  }

  return {
    decodedInstructions,
    consumedBytes: pos,
    stoppedByAddressEnd,
  };
};

const MIPS_REG_NAMES = [
  "zero",
  "at",
  "v0",
  "v1",
  "a0",
  "a1",
  "a2",
  "a3",
  "t0",
  "t1",
  "t2",
  "t3",
  "t4",
  "t5",
  "t6",
  "t7",
  "s0",
  "s1",
  "s2",
  "s3",
  "s4",
  "s5",
  "s6",
  "s7",
  "t8",
  "t9",
  "k0",
  "k1",
  "gp",
  "sp",
  "fp",
  "ra",
] as const;

const mipsReg = (r: number): string => `$${MIPS_REG_NAMES[r] ?? String(r)}`;

const decodeMips32Stream = (options: {
  readonly bytes: Buffer;
  readonly scanOffset: number;
  readonly scanStartAddress: bigint;
  readonly littleEndian: boolean;
  readonly maxWindow: number;
  readonly emit: (candidate: RawSynthesizedCandidate) => void;
}): Omit<DisassembledStreamResult, "candidates"> => {
  const { bytes, scanOffset, scanStartAddress, littleEndian, maxWindow, emit } =
    options;
  const states = new Map<number, TrackedHighState>();
  // not-an-allowance: instruction counter over bounded scan slice
  let decodedInstructions = 0;
  // not-an-allowance: byte cursor over bounded scan slice
  let pos = 0;
  let stoppedByAddressEnd = false;
  let clearAfterDelaySlot = false;

  while (pos + 4 <= bytes.length) {
    const pc = scanStartAddress + BigInt(pos);
    if (pc > MASK_32 - 3n) {
      stoppedByAddressEnd = true;
      break;
    }
    const word = readUint32At(bytes, pos, littleEndian);
    decodedInstructions += 1;
    ageStates(states, maxWindow);
    const delayReset = clearAfterDelaySlot;
    clearAfterDelaySlot = false;

    const op = (word >>> 26) & 0x3f;
    const rs = (word >>> 21) & 0x1f;
    const rt = (word >>> 16) & 0x1f;
    const rd = (word >>> 11) & 0x1f;
    const uimm16 = word & 0xffff;
    const simm16 = signExtend(BigInt(uimm16), 16);

    if (op === 0x0f) {
      if (rs === 0 && rt !== 0) {
        const baseVal = (BigInt(uimm16) << 16n) & MASK_32;
        states.set(
          rt,
          createTrackedState(
            baseVal,
            scanOffset + pos,
            pc,
            `lui ${mipsReg(rt)}, 0x${uimm16.toString(16)}`,
            "lui",
          ),
        );
      } else if (rt !== 0) {
        states.delete(rt);
      }
    } else if (op === 0x0d || op === 0x09) {
      const tracked = states.get(rs);
      const isOri = op === 0x0d;
      const delta = isOri ? BigInt(uimm16) : simm16;
      if (tracked !== undefined && rt !== 0) {
        if (delta === 0n) {
          states.set(rt, tracked);
        } else {
          const addr = isOri
            ? (tracked.baseValue | BigInt(uimm16)) & MASK_32
            : (tracked.baseValue + simm16) & MASK_32;
          const mnem = isOri
            ? `ori ${mipsReg(rt)}, ${mipsReg(rs)}, 0x${uimm16.toString(16)}`
            : `addiu ${mipsReg(rt)}, ${mipsReg(rs)}, ${String(simm16)}`;
          const opName = isOri ? "ori" : "addiu";
          emit({
            highFileOffset: tracked.highFileOffset,
            highAddress: tracked.highAddress,
            highMnemonic: tracked.highMnemonic,
            lowFileOffset: scanOffset + pos,
            lowAddress: pc,
            lowMnemonic: mnem,
            baseRegister: mipsReg(rs),
            pattern: `${tracked.highOpLabel}+${opName}`,
            accessKind: "address_materialization",
            accessWidthBytes: null,
            synthesizedAddress: addr,
          });
          states.set(rt, advanceTrackedState(tracked, addr, mnem, opName));
        }
      } else if (rt !== 0) {
        states.delete(rt);
      }
    } else if (
      op === 0x20 ||
      op === 0x21 ||
      op === 0x23 ||
      op === 0x24 ||
      op === 0x25 ||
      op === 0x28 ||
      op === 0x29 ||
      op === 0x2b
    ) {
      const memSpec: Record<
        number,
        readonly [string, FirmwareMmioAccessKind, number]
      > = {
        0x20: ["lb", "load", 1],
        0x21: ["lh", "load", 2],
        0x23: ["lw", "load", 4],
        0x24: ["lbu", "load", 1],
        0x25: ["lhu", "load", 2],
        0x28: ["sb", "store", 1],
        0x29: ["sh", "store", 2],
        0x2b: ["sw", "store", 4],
      };
      const spec = memSpec[op]!;
      const tracked = states.get(rs);
      if (tracked !== undefined) {
        const addr = (tracked.baseValue + simm16) & MASK_32;
        emit({
          highFileOffset: tracked.highFileOffset,
          highAddress: tracked.highAddress,
          highMnemonic: tracked.highMnemonic,
          lowFileOffset: scanOffset + pos,
          lowAddress: pc,
          lowMnemonic: `${spec[0]} ${mipsReg(rt)}, ${String(simm16)}(${mipsReg(rs)})`,
          baseRegister: mipsReg(rs),
          pattern: `${tracked.highOpLabel}+${spec[0]}`,
          accessKind: spec[1],
          accessWidthBytes: spec[2],
          synthesizedAddress: addr,
        });
      }
      if (spec[1] === "load" && rt !== 0) states.delete(rt);
    } else if (op === 0x2a || op === 0x2e) {
      // SWL / SWR store partial words without writing rt.
    } else if (
      op === 0x31 ||
      op === 0x33 ||
      op === 0x35 ||
      op === 0x39 ||
      op === 0x3d
    ) {
      // LWC1 / PREF / LDC1 / SWC1 / SDC1 do not modify GPRs.
    } else if (op === 0x00) {
      const funct = word & 0x3f;
      if (funct === 0x08 || funct === 0x09) {
        clearAfterDelaySlot = true;
        if (funct === 0x09 && rd !== 0) states.delete(rd);
      } else if (
        funct === 0x0c ||
        funct === 0x0d ||
        (funct >= 0x30 && funct <= 0x36)
      ) {
        states.clear();
      } else if (word !== 0 && rd !== 0) {
        states.delete(rd);
      }
    } else if (op === 0x01) {
      // REGIMM branches (BLTZ/BGEZ/BLTZL/BGEZL/BLTZAL/BGEZAL/BLTZALL/BGEZALL) and traps
      if (
        (rt >= 0x00 && rt <= 0x03) ||
        (rt >= 0x10 && rt <= 0x13) ||
        rt === 0x1c ||
        rt === 0x1d
      ) {
        clearAfterDelaySlot = true;
        if (rt >= 0x10 && rt <= 0x13) states.delete(31);
      } else {
        states.clear();
      }
    } else if ((op >= 0x02 && op <= 0x07) || (op >= 0x14 && op <= 0x17)) {
      // J/JAL/BEQ/BNE/BLEZ/BGTZ and branch-likely BEQL/BNEL/BLEZL/BGTZL
      clearAfterDelaySlot = true;
      if (op === 0x03) states.delete(31);
    } else if (op === 0x10) {
      // COP0: ERET/DERET/WAIT clear tracking; MFC0/CFC0 overwrite rt
      if (rs >= 0x10) {
        states.clear();
      } else if ((rs === 0x00 || rs === 0x02) && rt !== 0) {
        states.delete(rt);
      }
    } else if (op === 0x11 || op === 0x12) {
      // COP1 / COP2: BC1F/BC1T/BC1FL/BC1TL and BC2* branches use rs === 0x08 with a delay slot
      if (rs === 0x08) {
        clearAfterDelaySlot = true;
      } else if (
        (rs === 0x00 ||
          rs === 0x01 ||
          rs === 0x02 ||
          rs === 0x03 ||
          rs === 0x07) &&
        rt !== 0
      ) {
        states.delete(rt);
      }
    } else if (op === 0x1c) {
      // SPECIAL2 (MUL, CLZ, CLO) writes rd
      if (rd !== 0) states.delete(rd);
    } else if (op === 0x1f) {
      // SPECIAL3: EXT/INS/RDHWR and EVA loads write rt; BSHFL (funct 0x20) writes rd; EVA stores write no GPR
      const funct = word & 0x3f;
      if (funct === 0x20) {
        if (rd !== 0) states.delete(rd);
      } else if (
        funct === 0x00 ||
        funct === 0x04 ||
        funct === 0x3b ||
        (funct >= 0x10 && funct <= 0x17) ||
        funct === 0x19 ||
        funct === 0x1b ||
        funct === 0x1e ||
        funct === 0x23 ||
        funct === 0x26
      ) {
        if (rt !== 0) states.delete(rt);
      }
    } else if (rt !== 0) {
      states.delete(rt);
    }

    if (delayReset) states.clear();
    pos += 4;
  }

  return {
    decodedInstructions,
    consumedBytes: pos,
    stoppedByAddressEnd,
  };
};

const ppcReg = (r: number): string => `r${String(r)}`;

const decodePpc32Stream = (options: {
  readonly bytes: Buffer;
  readonly scanOffset: number;
  readonly scanStartAddress: bigint;
  readonly maxWindow: number;
  readonly emit: (candidate: RawSynthesizedCandidate) => void;
}): Omit<DisassembledStreamResult, "candidates"> => {
  const { bytes, scanOffset, scanStartAddress, maxWindow, emit } = options;
  const states = new Map<number, TrackedHighState>();
  // not-an-allowance: instruction counter over bounded scan slice
  let decodedInstructions = 0;
  // not-an-allowance: byte cursor over bounded scan slice
  let pos = 0;
  let stoppedByAddressEnd = false;

  while (pos + 4 <= bytes.length) {
    const pc = scanStartAddress + BigInt(pos);
    if (pc > MASK_32 - 3n) {
      stoppedByAddressEnd = true;
      break;
    }
    const word = readUint32At(bytes, pos, false);
    decodedInstructions += 1;
    ageStates(states, maxWindow);

    const op = (word >>> 26) & 0x3f;
    const rD = (word >>> 21) & 0x1f;
    const rA = (word >>> 16) & 0x1f;
    const uimm16 = word & 0xffff;
    const simm16 = signExtend(BigInt(uimm16), 16);

    if (op === 15) {
      // ADDIS / LIS: r0 is a normal writable GPR; only rA === 0 selects literal base 0.
      if (rA === 0) {
        states.set(
          rD,
          createTrackedState(
            (BigInt(uimm16) << 16n) & MASK_32,
            scanOffset + pos,
            pc,
            `lis ${ppcReg(rD)}, 0x${uimm16.toString(16)}`,
            "lis",
          ),
        );
      } else {
        states.delete(rD);
      }
    } else if (op === 24) {
      // ORI rA_dst, rS_src, uimm16 (rD field holds rS_src; rA field holds rA_dst; r0 is writable/readable)
      const rS = rD;
      const rDst = rA;
      const tracked = states.get(rS);
      if (tracked !== undefined) {
        if (uimm16 === 0) {
          states.set(rDst, tracked);
        } else {
          const addr = (tracked.baseValue | BigInt(uimm16)) & MASK_32;
          const mnem = `ori ${ppcReg(rDst)}, ${ppcReg(rS)}, 0x${uimm16.toString(16)}`;
          emit({
            highFileOffset: tracked.highFileOffset,
            highAddress: tracked.highAddress,
            highMnemonic: tracked.highMnemonic,
            lowFileOffset: scanOffset + pos,
            lowAddress: pc,
            lowMnemonic: mnem,
            baseRegister: ppcReg(rS),
            pattern: `${tracked.highOpLabel}+ori`,
            accessKind: "address_materialization",
            accessWidthBytes: null,
            synthesizedAddress: addr,
          });
          states.set(rDst, advanceTrackedState(tracked, addr, mnem, "ori"));
        }
      } else {
        states.delete(rDst);
      }
    } else if (op === 14) {
      // ADDI rD, rA, simm16: rA === 0 means literal 0 (li rD, simm16), whereas rD === 0 writes r0.
      if (rA === 0) {
        states.delete(rD);
      } else {
        const tracked = states.get(rA);
        if (tracked !== undefined) {
          if (simm16 === 0n) {
            states.set(rD, tracked);
          } else {
            const addr = (tracked.baseValue + simm16) & MASK_32;
            const mnem = `addi ${ppcReg(rD)}, ${ppcReg(rA)}, ${String(simm16)}`;
            emit({
              highFileOffset: tracked.highFileOffset,
              highAddress: tracked.highAddress,
              highMnemonic: tracked.highMnemonic,
              lowFileOffset: scanOffset + pos,
              lowAddress: pc,
              lowMnemonic: mnem,
              baseRegister: ppcReg(rA),
              pattern: `${tracked.highOpLabel}+addi`,
              accessKind: "address_materialization",
              accessWidthBytes: null,
              synthesizedAddress: addr,
            });
            states.set(rD, advanceTrackedState(tracked, addr, mnem, "addi"));
          }
        } else {
          states.delete(rD);
        }
      }
    } else if (op >= 32 && op <= 45) {
      const ppcMem: Record<
        number,
        readonly [string, FirmwareMmioAccessKind, number, boolean] | undefined
      > = {
        32: ["lwz", "load", 4, false],
        33: ["lwzu", "load", 4, true],
        34: ["lbz", "load", 1, false],
        35: ["lbzu", "load", 1, true],
        36: ["stw", "store", 4, false],
        37: ["stwu", "store", 4, true],
        38: ["stb", "store", 1, false],
        39: ["stbu", "store", 1, true],
        40: ["lhz", "load", 2, false],
        41: ["lhzu", "load", 2, true],
        42: ["lha", "load", 2, false],
        43: ["lhau", "load", 2, true],
        44: ["sth", "store", 2, false],
        45: ["sthu", "store", 2, true],
      };
      const spec = ppcMem[op];
      if (spec !== undefined) {
        const [mnem, kind, widthBytes, isUpdate] = spec;
        const invalidUpdate =
          isUpdate && (rA === 0 || (kind === "load" && rA === rD));
        if (invalidUpdate) {
          states.delete(rA);
          states.delete(rD);
        } else {
          const tracked = rA !== 0 ? states.get(rA) : undefined;
          if (tracked !== undefined) {
            const addr = (tracked.baseValue + simm16) & MASK_32;
            const lowMnemonic = `${mnem} ${ppcReg(rD)}, ${String(simm16)}(${ppcReg(rA)})`;
            emit({
              highFileOffset: tracked.highFileOffset,
              highAddress: tracked.highAddress,
              highMnemonic: tracked.highMnemonic,
              lowFileOffset: scanOffset + pos,
              lowAddress: pc,
              lowMnemonic,
              baseRegister: ppcReg(rA),
              pattern: `${tracked.highOpLabel}+${mnem}`,
              accessKind: kind,
              accessWidthBytes: widthBytes,
              synthesizedAddress: addr,
            });
            if (isUpdate) {
              states.set(
                rA,
                advanceTrackedState(tracked, addr, lowMnemonic, mnem),
              );
            }
          } else if (isUpdate) {
            states.delete(rA);
          }
          if (kind === "load") {
            states.delete(rD);
          }
        }
      }
    } else if (op === 46) {
      // LMW rD, d(rA) writes rD..r31
      for (let r = rD; r <= 31; r += 1) states.delete(r);
    } else if (
      op === 47 ||
      op === 10 ||
      op === 11 ||
      op === 48 ||
      op === 50 ||
      op === 52 ||
      op === 54
    ) {
      // STMW, CMPLI/CMPI, and non-update FP loads/stores do not modify GPRs.
    } else if (op === 49 || op === 51 || op === 53 || op === 55) {
      // LFSU / LFDU / STFSU / STFDU update rA
      states.delete(rA);
    } else if (op >= 20 && op <= 29) {
      // RLWIMI/RLWINM/RLWNM and ORIS/XORI/XORIS/ANDI./ANDIS. write rA, not rD!
      states.delete(rA);
    } else if (op === 7 || op === 8 || op === 12 || op === 13) {
      // MULLI / SUBFIC / ADDIC / ADDIC. write rD
      states.delete(rD);
    } else if (op === 16 || op === 17 || op === 18 || op === 19 || op === 3) {
      // BC / SC / B / BCLR/BCCTR/RFI / TWI
      states.clear();
    } else if (op === 31) {
      const xo10 = (word >>> 1) & 0x3ff;
      const rB = (word >>> 11) & 0x1f;
      if (xo10 === 4 || xo10 === 68) {
        // TW / TD trap
        states.clear();
      } else if (xo10 === 444 && rD === rB && (word & 1) === 0) {
        // OR rA, rS, rS (mr rA, rS)
        const src = states.get(rD);
        if (src !== undefined) states.set(rA, src);
        else states.delete(rA);
      } else if (
        xo10 === 0 ||
        xo10 === 32 ||
        xo10 === 54 ||
        xo10 === 86 ||
        xo10 === 144 ||
        xo10 === 146 ||
        xo10 === 150 ||
        xo10 === 151 ||
        xo10 === 215 ||
        xo10 === 246 ||
        xo10 === 278 ||
        xo10 === 306 ||
        xo10 === 407 ||
        xo10 === 467 ||
        xo10 === 470 ||
        xo10 === 566 ||
        xo10 === 598 ||
        xo10 === 662 ||
        xo10 === 854 ||
        xo10 === 918 ||
        xo10 === 982 ||
        xo10 === 1014
      ) {
        // Compares, non-update indexed stores, cache/TLB ops, barriers, and MTSPR/MTCRF/MTMSR write no GPR.
      } else if (
        xo10 === 24 ||
        xo10 === 26 ||
        xo10 === 27 ||
        xo10 === 28 ||
        xo10 === 58 ||
        xo10 === 60 ||
        xo10 === 122 ||
        xo10 === 124 ||
        xo10 === 183 ||
        xo10 === 184 ||
        xo10 === 247 ||
        xo10 === 284 ||
        xo10 === 316 ||
        xo10 === 378 ||
        xo10 === 412 ||
        xo10 === 439 ||
        xo10 === 444 ||
        xo10 === 476 ||
        xo10 === 508 ||
        xo10 === 536 ||
        xo10 === 539 ||
        xo10 === 567 ||
        xo10 === 631 ||
        xo10 === 695 ||
        xo10 === 759 ||
        xo10 === 792 ||
        xo10 === 794 ||
        xo10 === 824 ||
        xo10 === 826 ||
        xo10 === 827 ||
        xo10 === 922 ||
        xo10 === 954 ||
        xo10 === 986
      ) {
        // S-form logical/shift/count/sign-extend and indexed store-update / FP load-update write rA only.
        states.delete(rA);
      } else if (
        xo10 === 53 ||
        xo10 === 55 ||
        xo10 === 119 ||
        xo10 === 311 ||
        xo10 === 373 ||
        xo10 === 375
      ) {
        // Indexed integer load-update (LWZUX/LBZUX/LHZUX/LHAUX/LWAUX/LDUX) writes both rD and rA.
        states.delete(rD);
        states.delete(rA);
      } else {
        // Arithmetic XO-form (ADD/SUBF/MULLW/DIVW) and indexed loads/moves (LWZX/MFSPR/MFCR) write rD only.
        states.delete(rD);
      }
    } else if (op === 58) {
      // LD / LDU / LWA
      states.delete(rD);
      if ((word & 0x3) === 1) states.delete(rA);
    } else if (op === 62) {
      // STD / STDU
      if ((word & 0x3) === 1) states.delete(rA);
    } else if (op === 59 || op === 63) {
      // Single/double FP arithmetic writes FPRs/FPSCR only.
    } else {
      states.delete(rD);
    }

    pos += 4;
  }

  return {
    decodedInstructions,
    consumedBytes: pos,
    stoppedByAddressEnd,
  };
};

const arm64XReg = (r: number): string => (r === 31 ? "xzr" : `x${String(r)}`);

const arm64GpReg = (r: number, is64: boolean): string =>
  is64 ? arm64XReg(r) : r === 31 ? "wzr" : `w${String(r)}`;

const formatArm64MoveWide = (
  op: "movz" | "movn" | "movk",
  rd: number,
  is64: boolean,
  imm16: number,
  shift: number,
): string =>
  `${op} ${arm64GpReg(rd, is64)}, #0x${imm16.toString(16)}${shift === 0 ? "" : `, lsl #${String(shift)}`}`;

const decodeArm64Stream = (options: {
  readonly bytes: Buffer;
  readonly scanOffset: number;
  readonly scanStartAddress: bigint;
  readonly maxWindow: number;
  readonly emit: (candidate: RawSynthesizedCandidate) => void;
}): Omit<DisassembledStreamResult, "candidates"> => {
  const { bytes, scanOffset, scanStartAddress, maxWindow, emit } = options;
  const states = new Map<number, TrackedHighState>();
  // not-an-allowance: instruction counter over bounded scan slice
  let decodedInstructions = 0;
  // not-an-allowance: byte cursor over bounded scan slice
  let pos = 0;
  let stoppedByAddressEnd = false;

  while (pos + 4 <= bytes.length) {
    const pc = scanStartAddress + BigInt(pos);
    if (pc > MASK_64 - 3n) {
      stoppedByAddressEnd = true;
      break;
    }
    const word = readUint32At(bytes, pos, true);
    decodedInstructions += 1;
    ageStates(states, maxWindow);

    if ((word & 0x9f00_0000) >>> 0 === 0x9000_0000) {
      const rd = word & 0x1f;
      if (rd !== 31) {
        const immlo = (word >>> 29) & 0x3;
        const immhi = (word >>> 5) & 0x7ffff;
        const imm21 = signExtend(BigInt((immhi << 2) | immlo), 21);
        const page = ((pc & ~0xfffn) + (imm21 << 12n)) & MASK_64;
        states.set(
          rd,
          createTrackedState(
            page,
            scanOffset + pos,
            pc,
            `adrp ${arm64XReg(rd)}, ${formatHexAddress(page)}`,
            "adrp",
          ),
        );
      }
    } else if ((word & 0x1f80_0000) >>> 0 === 0x1280_0000) {
      // Move wide immediate: MOVN/MOVZ start a constant, MOVK inserts 16 bits into one
      const is64 = (word & 0x8000_0000) !== 0;
      const opc = (word >>> 29) & 0x3;
      const hw = (word >>> 21) & 0x3;
      const imm16 = (word >>> 5) & 0xffff;
      const rd = word & 0x1f;
      const shift = hw * 16;
      const width = is64 ? MASK_64 : MASK_32;
      if (rd === 31 || opc === 1 || (!is64 && hw >= 2)) {
        // Writes to the zero register, and unallocated encodings, change no tracked state
      } else if (opc === 3) {
        const tracked = states.get(rd);
        if (tracked === undefined) {
          states.delete(rd);
        } else {
          const lane = 0xffffn << BigInt(shift);
          const value =
            ((tracked.baseValue & ~lane) | (BigInt(imm16) << BigInt(shift))) &
            width;
          states.set(
            rd,
            advanceTrackedState(
              tracked,
              value,
              formatArm64MoveWide("movk", rd, is64, imm16, shift),
              "movk",
            ),
          );
        }
      } else {
        const op = opc === 0 ? "movn" : "movz";
        const moved = BigInt(imm16) << BigInt(shift);
        const value = (op === "movn" ? ~moved : moved) & width;
        states.set(
          rd,
          createTrackedState(
            value,
            scanOffset + pos,
            pc,
            formatArm64MoveWide(op, rd, is64, imm16, shift),
            op,
          ),
        );
      }
    } else if ((word & 0xff80_0000) >>> 0 === 0x9100_0000) {
      // ADD Xd, Xn, #imm12{, LSL #12}
      const rd = word & 0x1f;
      const rn = (word >>> 5) & 0x1f;
      const imm12 = (word >>> 10) & 0xfff;
      const sh = (word >>> 22) & 0x1;
      const delta = BigInt(imm12) << (sh === 1 ? 12n : 0n);
      const tracked = rn !== 31 ? states.get(rn) : undefined;
      if (tracked !== undefined && rd !== 31) {
        if (delta === 0n) {
          states.set(rd, tracked);
        } else {
          const addr = (tracked.baseValue + delta) & MASK_64;
          const mnem =
            sh === 1
              ? `add ${arm64XReg(rd)}, ${arm64XReg(rn)}, #0x${imm12.toString(16)}, lsl #12`
              : `add ${arm64XReg(rd)}, ${arm64XReg(rn)}, #0x${imm12.toString(16)}`;
          emit({
            highFileOffset: tracked.highFileOffset,
            highAddress: tracked.highAddress,
            highMnemonic: tracked.highMnemonic,
            lowFileOffset: scanOffset + pos,
            lowAddress: pc,
            lowMnemonic: mnem,
            baseRegister: arm64XReg(rn),
            pattern: `${tracked.highOpLabel}+add`,
            accessKind: "address_materialization",
            accessWidthBytes: null,
            synthesizedAddress: addr,
          });
          states.set(rd, advanceTrackedState(tracked, addr, mnem, "add"));
        }
      } else if (rd !== 31) {
        states.delete(rd);
      }
    } else if (
      (word & 0x3b00_0000) >>> 0 === 0x3900_0000 &&
      (word & 0x0400_0000) === 0
    ) {
      // Unsigned-offset integer LDR/STR/LDRB/STRB/LDRH/STRH/LDRSB/LDRSH/LDRSW
      const sizeBits = (word >>> 30) & 0x3;
      const opc = (word >>> 22) & 0x3;
      const imm12 = (word >>> 10) & 0xfff;
      const rn = (word >>> 5) & 0x1f;
      const rt = word & 0x1f;
      const widthBytes = 1 << sizeBits;
      const byteOffset = BigInt(imm12) * BigInt(widthBytes);
      const isStore = opc === 0;
      const tracked = rn !== 31 ? states.get(rn) : undefined;
      if (tracked !== undefined && !(sizeBits === 3 && opc >= 2)) {
        const mnemBase = isStore
          ? sizeBits === 0
            ? "strb"
            : sizeBits === 1
              ? "strh"
              : "str"
          : sizeBits === 0
            ? opc >= 2
              ? "ldrsb"
              : "ldrb"
            : sizeBits === 1
              ? opc >= 2
                ? "ldrsh"
                : "ldrh"
              : opc === 2
                ? "ldrsw"
                : "ldr";
        const regLabel =
          sizeBits === 3 || (!isStore && opc === 2)
            ? rt === 31
              ? "xzr"
              : `x${String(rt)}`
            : rt === 31
              ? "wzr"
              : `w${String(rt)}`;
        const addr = (tracked.baseValue + byteOffset) & MASK_64;
        emit({
          highFileOffset: tracked.highFileOffset,
          highAddress: tracked.highAddress,
          highMnemonic: tracked.highMnemonic,
          lowFileOffset: scanOffset + pos,
          lowAddress: pc,
          lowMnemonic: `${mnemBase} ${regLabel}, [${arm64XReg(rn)}, #0x${byteOffset.toString(16)}]`,
          baseRegister: arm64XReg(rn),
          pattern: `${tracked.highOpLabel}+${mnemBase}`,
          accessKind: isStore ? "store" : "load",
          accessWidthBytes: widthBytes,
          synthesizedAddress: addr,
        });
      }
      if (!isStore && rt !== 31) states.delete(rt);
    } else if (
      (word & 0x7c00_0000) >>> 0 === 0x1400_0000 ||
      (word & 0xff00_0000) >>> 0 === 0x5400_0000 ||
      (word & 0x7e00_0000) >>> 0 === 0x3400_0000 ||
      (word & 0x7e00_0000) >>> 0 === 0x3600_0000 ||
      (word & 0xff00_0000) >>> 0 === 0xd400_0000 ||
      (word & 0xfe00_0000) >>> 0 === 0xd600_0000
    ) {
      // B/BL, B.cond, CBZ/CBNZ, TBZ/TBNZ, SVC/HVC/SMC/BRK, BR/BLR/RET/ERET
      states.clear();
    } else if ((word & 0xff00_0000) >>> 0 === 0xd500_0000) {
      // System instructions: NOP/HINT/barriers/MSR preserve GPRs; MRS/SYSL (L=1) write Xt
      if ((word & 0x0020_0000) !== 0) {
        const rt = word & 0x1f;
        if (rt !== 31) states.delete(rt);
      }
    } else if ((word & 0x3a00_0000) >>> 0 === 0x2800_0000) {
      // Load/Store Pair (STP/LDP/LDPSW/LDNP/STNP): invalidate Rt, Rt2 on integer load and Rn on writeback
      const isFpSimd = (word & 0x0400_0000) !== 0;
      const indexMode = (word >>> 23) & 0x3;
      const isLoad = (word & 0x0040_0000) !== 0;
      const rt = word & 0x1f;
      const rn = (word >>> 5) & 0x1f;
      const rt2 = (word >>> 10) & 0x1f;
      if ((indexMode === 0x1 || indexMode === 0x3) && rn !== 31) {
        states.delete(rn);
      }
      if (isLoad && !isFpSimd) {
        if (rt !== 31) states.delete(rt);
        if (rt2 !== 31) states.delete(rt2);
      }
    } else if ((word & 0x0a00_0000) >>> 0 === 0x0800_0000) {
      // Remaining Load/Store encodings (literal, unscaled/pre/post/reg-offset, atomics, exclusives)
      const rt = word & 0x1f;
      const rn = (word >>> 5) & 0x1f;
      const rt2 = (word >>> 10) & 0x1f;
      const rs = (word >>> 16) & 0x1f;
      const isFpSimd = (word & 0x0400_0000) !== 0;
      const sizeBits = (word >>> 30) & 0x3;
      if ((word & 0x3b00_0000) >>> 0 === 0x1800_0000) {
        // Load register (literal): LDR Wt / LDR Xt / LDRSW Xt read a PC-relative constant
        // (sizeBits === 3 is PRFM, which writes no register)
        if (!isFpSimd && sizeBits !== 3 && rt !== 31) {
          const imm19 = signExtend(BigInt((word >>> 5) & 0x7ffff), 19);
          const literalPos = pos + Number(imm19) * 4;
          const literalBytes = sizeBits === 1 ? 8 : 4;
          if (literalPos >= 0 && literalPos + literalBytes <= bytes.length) {
            const literalAddress = (pc + imm19 * 4n) & MASK_64;
            const low = BigInt(readUint32At(bytes, literalPos, true));
            const value =
              sizeBits === 1
                ? (BigInt(readUint32At(bytes, literalPos + 4, true)) << 32n) |
                  low
                : sizeBits === 2
                  ? signExtend(low, 32) & MASK_64
                  : low;
            const op = sizeBits === 2 ? "ldrsw" : "ldr";
            states.set(
              rt,
              createTrackedState(
                value,
                scanOffset + pos,
                pc,
                `${op} ${arm64GpReg(rt, sizeBits !== 0)}, ${formatHexAddress(literalAddress)} (=${formatHexAddress(value)})`,
                `${op}_literal`,
              ),
            );
          } else {
            // The literal lies outside the scanned bytes, so its value is unknown
            states.delete(rt);
          }
        }
      } else if ((word & 0x3b00_0000) >>> 0 === 0x3800_0000) {
        const bit21 = (word >>> 21) & 0x1;
        const idxMode = (word >>> 10) & 0x3;
        const opc = (word >>> 22) & 0x3;
        if (bit21 === 1 && idxMode === 0x0) {
          // ARMv8.1 LSE atomic memory ops (LDADD/SWP/LDCLR/...): writes initial value into Rt
          if (!isFpSimd && rt !== 31) states.delete(rt);
        } else {
          const writeback =
            (bit21 === 0 && (idxMode === 0x1 || idxMode === 0x3)) ||
            (bit21 === 1 && idxMode === 0x3);
          if (writeback && rn !== 31) {
            states.delete(rn);
          }
          const isPrfm = sizeBits === 3 && opc === 2;
          if (opc !== 0 && !isFpSimd && !isPrfm && rt !== 31) {
            states.delete(rt);
          }
        }
      } else if ((word & 0x3f00_0000) >>> 0 === 0x0800_0000) {
        // Load/Store Exclusive, Load-Acquire/Store-Release, and CAS/CASP (including CASA/CASAL/CASPA/CASPAL where bit 22 is Acquire)
        const bit31 = (word >>> 31) & 0x1;
        const o2 = (word >>> 23) & 0x1;
        const bit22 = (word >>> 22) & 0x1;
        const o1 = (word >>> 21) & 0x1;
        if (o1 === 1 && o2 === 1) {
          // CAS / CASA / CASL / CASAL / CASB* / CASH* overwrite Rs with the loaded comparison word
          if (rs !== 31) states.delete(rs);
        } else if (o1 === 1 && o2 === 0 && bit31 === 0) {
          // CASP / CASPA / CASPL / CASPAL overwrite Rs and Rs+1
          if (rs !== 31) states.delete(rs);
          if (rs + 1 < 31) states.delete(rs + 1);
        } else if (o1 === 1 && o2 === 0 && bit31 === 1) {
          // Exclusive pair: LDXP/LDAXP (bit22=1) writes Rt and Rt2; STXP/STLXP (bit22=0) writes status Rs
          if (bit22 === 1) {
            if (rt !== 31) states.delete(rt);
            if (rt2 !== 31) states.delete(rt2);
          } else if (rs !== 31) {
            states.delete(rs);
          }
        } else if (bit22 === 1) {
          // LDXR / LDAXR / LDLAR write Rt
          if (rt !== 31) states.delete(rt);
        } else if (o2 === 0) {
          // STXR / STLXR write status register Rs (STLR/STLLR has o2=1 and writes no GPR)
          if (rs !== 31) states.delete(rs);
        }
      }
    } else {
      const rd = word & 0x1f;
      if (rd !== 31) states.delete(rd);
    }

    pos += 4;
  }

  return {
    decodedInstructions,
    consumedBytes: pos,
    stoppedByAddressEnd,
  };
};

/** Disassemble split-immediate high/low register pairs for the selected `architecture`. */
export const disassembleSplitImmediateStream = (options: {
  readonly architecture: FirmwareSplitImmediateArchitecture;
  readonly bytes: Buffer;
  readonly scanOffset: number;
  readonly scanStartAddress: bigint;
  readonly maxWindowInstructions: number;
  readonly onCandidate?: (candidate: RawSynthesizedCandidate) => void;
}): DisassembledStreamResult => {
  const {
    architecture,
    bytes,
    scanOffset,
    scanStartAddress,
    maxWindowInstructions,
    onCandidate,
  } = options;
  const candidates: RawSynthesizedCandidate[] = [];
  const emit =
    onCandidate ??
    ((candidate: RawSynthesizedCandidate) => {
      candidates.push(candidate);
    });
  const summary =
    architecture === "riscv32" || architecture === "riscv64"
      ? decodeRiscvStream({
          bytes,
          scanOffset,
          scanStartAddress,
          is64: architecture === "riscv64",
          maxWindow: maxWindowInstructions,
          emit,
        })
      : architecture === "mips32le" || architecture === "mips32be"
        ? decodeMips32Stream({
            bytes,
            scanOffset,
            scanStartAddress,
            littleEndian: architecture === "mips32le",
            maxWindow: maxWindowInstructions,
            emit,
          })
        : architecture === "ppc32be"
          ? decodePpc32Stream({
              bytes,
              scanOffset,
              scanStartAddress,
              maxWindow: maxWindowInstructions,
              emit,
            })
          : decodeArm64Stream({
              bytes,
              scanOffset,
              scanStartAddress,
              maxWindow: maxWindowInstructions,
              emit,
            });
  return {
    candidates,
    ...summary,
  };
};
