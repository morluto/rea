import type { PeSectionBytes } from "./PeSectionBytes.js";

const IMAGE_FILE_MACHINE_I386 = 0x14c;
const IMAGE_FILE_MACHINE_AMD64 = 0x8664;
const IMAGE_FILE_MACHINE_ARM64 = 0xaa64;
const ARM64_RETURN = 0xd65f03c0;
const ARM64_CLEAR_RESULT = 0xd2800000;
const MAXIMUM_JUMPS = 8;

export type PeCodeStub =
  | { readonly kind: "returns-address"; readonly rva: number }
  | { readonly kind: "indirect-jump"; readonly slotRva: number }
  | {
      readonly kind: "returns-loaded";
      readonly rva: number;
      readonly slotRva: number;
    }
  | { readonly kind: "returns-null"; readonly rva: number }
  | { readonly kind: "code"; readonly rva: number };

type DecodedStub =
  | Exclude<PeCodeStub, { kind: "code" }>
  | { readonly kind: "jump"; readonly rva: number };

const signExtend = (value: number, bits: number): number =>
  (value << (32 - bits)) >> (32 - bits);

const arm64PageOffset = (
  rva: number,
  adrp: number,
): { readonly register: number; readonly page: number } | null => {
  if ((adrp & 0x9f000000) >>> 0 !== 0x90000000) return null;
  const pages = signExtend(
    (((adrp >>> 5) & 0x7ffff) << 2) | ((adrp >>> 29) & 3),
    21,
  );
  return {
    register: adrp & 0x1f,
    page: Math.floor(rva / 0x1000) * 0x1000 + pages * 0x1000,
  };
};

const decodeArm64 = (
  sections: PeSectionBytes,
  rva: number,
): DecodedStub | null => {
  const first = sections.u32(rva);
  if (first === null) return null;
  if ((first & 0xfc000000) >>> 0 === 0x14000000)
    return {
      kind: "jump",
      rva: rva + signExtend(first & 0x3ffffff, 26) * 4,
    };
  const second = sections.u32(rva + 4);
  if (first === ARM64_CLEAR_RESULT && second === ARM64_RETURN)
    return { kind: "returns-null", rva };
  const third = sections.u32(rva + 8);
  const target = arm64PageOffset(rva, first);
  if (second === null || third === null || target === null) return null;
  const source = (second >>> 5) & 0x1f;
  const destination = second & 0x1f;
  const immediate = (second >>> 10) & 0xfff;
  if (source !== target.register) return null;
  if (
    (second & 0xffc00000) >>> 0 === 0x91000000 &&
    destination === 0 &&
    third === ARM64_RETURN
  )
    return { kind: "returns-address", rva: target.page + immediate };
  if ((second & 0xffc00000) >>> 0 !== 0xf9400000) return null;
  const slotRva = target.page + immediate * 8;
  if (destination === 0 && third === ARM64_RETURN)
    return { kind: "returns-loaded", rva, slotRva };
  return third === (0xd61f0000 | (destination << 5)) >>> 0
    ? { kind: "indirect-jump", slotRva }
    : null;
};

const decodeX86 = (
  sections: PeSectionBytes,
  machine: number,
  rva: number,
): DecodedStub | null => {
  const opcode = sections.u8(rva);
  if (opcode === 0xe9) {
    const displacement = sections.i32(rva + 1);
    return displacement === null
      ? null
      : { kind: "jump", rva: rva + 5 + displacement };
  }
  if (opcode === 0xeb) {
    const displacement = sections.u8(rva + 1);
    return displacement === null
      ? null
      : { kind: "jump", rva: rva + 2 + signExtend(displacement, 8) };
  }
  if (
    opcode === 0x33 &&
    sections.u8(rva + 1) === 0xc0 &&
    sections.u8(rva + 2) === 0xc3
  )
    return { kind: "returns-null", rva };
  if (machine === IMAGE_FILE_MACHINE_I386) {
    if ((opcode === 0xb8 || opcode === 0xa1) && sections.u8(rva + 5) === 0xc3) {
      const target = sections.pointer(rva + 1);
      if (target === null) return null;
      return opcode === 0xb8
        ? { kind: "returns-address", rva: target }
        : { kind: "returns-loaded", rva, slotRva: target };
    }
    if (opcode === 0xff && sections.u8(rva + 1) === 0x25) {
      const target = sections.pointer(rva + 2);
      return target === null
        ? null
        : { kind: "indirect-jump", slotRva: target };
    }
    return null;
  }
  const rexPrefixed = opcode === 0x48;
  const operation = sections.u8(rva + 1);
  if (
    rexPrefixed &&
    (operation === 0x8d || operation === 0x8b) &&
    sections.u8(rva + 2) === 0x05 &&
    sections.u8(rva + 7) === 0xc3
  ) {
    const displacement = sections.i32(rva + 3);
    if (displacement === null) return null;
    const target = rva + 7 + displacement;
    return operation === 0x8d
      ? { kind: "returns-address", rva: target }
      : { kind: "returns-loaded", rva, slotRva: target };
  }
  const start = rexPrefixed ? rva + 1 : rva;
  if (sections.u8(start) !== 0xff || sections.u8(start + 1) !== 0x25)
    return null;
  const displacement = sections.i32(start + 2);
  return displacement === null
    ? null
    : { kind: "indirect-jump", slotRva: start + 6 + displacement };
};

export const peCodeStubMachine = (machine: number): boolean =>
  machine === IMAGE_FILE_MACHINE_I386 ||
  machine === IMAGE_FILE_MACHINE_AMD64 ||
  machine === IMAGE_FILE_MACHINE_ARM64;

const X86_THIS_ADJUSTMENTS = [
  { prefix: [0x83, 0xe9], bytes: 3 },
  { prefix: [0x81, 0xe9], bytes: 6 },
  { prefix: [0x83, 0x6c, 0x24, 0x04], bytes: 5 },
  { prefix: [0x81, 0x6c, 0x24, 0x04], bytes: 8 },
];
const X64_THIS_ADJUSTMENTS = [
  { prefix: [0x48, 0x83, 0xe9], bytes: 4 },
  { prefix: [0x48, 0x81, 0xe9], bytes: 7 },
];

const thisAdjustmentBytes = (
  sections: PeSectionBytes,
  machine: number,
  rva: number,
): number => {
  if (machine === IMAGE_FILE_MACHINE_ARM64) {
    const instruction = sections.u32(rva);
    return instruction !== null &&
      (instruction & 0xff8003ff) >>> 0 === 0xd1000000
      ? 4
      : 0;
  }
  const forms =
    machine === IMAGE_FILE_MACHINE_I386
      ? X86_THIS_ADJUSTMENTS
      : X64_THIS_ADJUSTMENTS;
  return (
    forms.find(({ prefix }) =>
      prefix.every((byte, index) => sections.u8(rva + index) === byte),
    )?.bytes ?? 0
  );
};

const decodeStub = (
  sections: PeSectionBytes,
  machine: number,
  rva: number,
): DecodedStub | null => {
  const decode = (start: number): DecodedStub | null =>
    machine === IMAGE_FILE_MACHINE_ARM64
      ? decodeArm64(sections, start)
      : decodeX86(sections, machine, start);
  const adjustment = thisAdjustmentBytes(sections, machine, rva);
  if (adjustment === 0) return decode(rva);
  const adjusted = decode(rva + adjustment);
  return adjusted?.kind === "jump" || adjusted?.kind === "indirect-jump"
    ? adjusted
    : null;
};

interface PeCodeEnd {
  readonly rva: number;
  readonly decoded: Exclude<DecodedStub, { kind: "jump" }> | null;
}

const followPeJumps = (
  sections: PeSectionBytes,
  machine: number,
  start: number,
): PeCodeEnd => {
  let rva = start;
  for (let jumps = 0; jumps < MAXIMUM_JUMPS; jumps++) {
    const decoded = decodeStub(sections, machine, rva);
    if (decoded?.kind !== "jump") return { rva, decoded };
    if (!sections.executable(decoded.rva)) return { rva, decoded: null };
    rva = decoded.rva;
  }
  return { rva: start, decoded: null };
};

export const resolvePeCodeStub = (
  sections: PeSectionBytes,
  machine: number,
  start: number,
): PeCodeStub => {
  const { rva, decoded } = followPeJumps(sections, machine, start);
  return decoded ?? { kind: "code", rva };
};

export interface PeCodeTarget {
  readonly rva: number;
  readonly importSlotRva: number | null;
}

export const resolvePeCodeTarget = (
  sections: PeSectionBytes,
  machine: number,
  start: number,
): PeCodeTarget => {
  const { rva, decoded } = followPeJumps(sections, machine, start);
  return {
    rva,
    importSlotRva: decoded?.kind === "indirect-jump" ? decoded.slotRva : null,
  };
};
