import type { PeSectionBytes } from "./PeSectionBytes.js";

const IMAGE_FILE_MACHINE_I386 = 0x14c;
const IMAGE_FILE_MACHINE_AMD64 = 0x8664;
const IMAGE_FILE_MACHINE_ARM64 = 0xaa64;
const MAXIMUM_JUMPS = 8;

export type PeCodeStub =
  | { readonly kind: "returns-address"; readonly rva: number }
  | { readonly kind: "indirect-jump"; readonly slotRva: number }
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
    third === 0xd65f03c0
  )
    return { kind: "returns-address", rva: target.page + immediate };
  if (
    (second & 0xffc00000) >>> 0 === 0xf9400000 &&
    third === (0xd61f0000 | (destination << 5)) >>> 0
  )
    return { kind: "indirect-jump", slotRva: target.page + immediate * 8 };
  return null;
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
  if (machine === IMAGE_FILE_MACHINE_I386) {
    if (opcode === 0xb8 && sections.u8(rva + 5) === 0xc3) {
      const target = sections.pointer(rva + 1);
      return target === null ? null : { kind: "returns-address", rva: target };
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
  if (
    rexPrefixed &&
    sections.u8(rva + 1) === 0x8d &&
    sections.u8(rva + 2) === 0x05 &&
    sections.u8(rva + 7) === 0xc3
  ) {
    const displacement = sections.i32(rva + 3);
    return displacement === null
      ? null
      : { kind: "returns-address", rva: rva + 7 + displacement };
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

export const resolvePeCodeStub = (
  sections: PeSectionBytes,
  machine: number,
  start: number,
): PeCodeStub => {
  let rva = start;
  for (let jumps = 0; jumps < MAXIMUM_JUMPS; jumps++) {
    const decoded =
      machine === IMAGE_FILE_MACHINE_ARM64
        ? decodeArm64(sections, rva)
        : decodeX86(sections, machine, rva);
    if (decoded === null) return { kind: "code", rva };
    if (decoded.kind !== "jump") return decoded;
    if (!sections.executable(decoded.rva)) return { kind: "code", rva };
    rva = decoded.rva;
  }
  return { kind: "code", rva: start };
};
