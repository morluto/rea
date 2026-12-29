export const COMPACT_UNWIND_ARCHITECTURES = ["x86_64", "arm64"] as const;
export type CompactUnwindArchitecture =
  (typeof COMPACT_UNWIND_ARCHITECTURES)[number];

export const COMPACT_UNWIND_MODES = [
  "none",
  "rbp_frame",
  "stack_immediate",
  "stack_indirect",
  "frameless",
  "frame",
  "dwarf",
  "unknown",
] as const;
export type CompactUnwindMode = (typeof COMPACT_UNWIND_MODES)[number];

const IS_NOT_FUNCTION_START = 0x80000000;
const HAS_LSDA = 0x40000000;
const PERSONALITY_MASK = 0x30000000;
const PERSONALITY_SHIFT = 28;
const MODE_MASK = 0x0f000000;
const MODE_AND_OPERAND_MASK = 0x0fffffff;
const DWARF_SECTION_OFFSET_MASK = 0x00ffffff;

export const MAX_COMPACT_UNWIND_PERSONALITIES =
  PERSONALITY_MASK >>> PERSONALITY_SHIFT;

const MODES: Readonly<
  Record<CompactUnwindArchitecture, Readonly<Record<number, CompactUnwindMode>>>
> = {
  x86_64: {
    0x01000000: "rbp_frame",
    0x02000000: "stack_immediate",
    0x03000000: "stack_indirect",
    0x04000000: "dwarf",
  },
  arm64: {
    0x02000000: "frameless",
    0x03000000: "dwarf",
    0x04000000: "frame",
  },
};

export interface CompactUnwindEncoding {
  readonly mode: CompactUnwindMode;
  readonly functionStart: boolean;
  readonly hasLsda: boolean;
  readonly personalityIndex: number | null;
  readonly dwarfFdeOffset: number | null;
}

export const compactUnwindArchitecture = (
  architecture: string | null,
): CompactUnwindArchitecture | undefined =>
  COMPACT_UNWIND_ARCHITECTURES.find((supported) => supported === architecture);

export const decodeCompactUnwindEncoding = (
  encoding: number,
  architecture: CompactUnwindArchitecture,
): CompactUnwindEncoding => {
  const mode =
    (encoding & MODE_AND_OPERAND_MASK) === 0
      ? "none"
      : (MODES[architecture][encoding & MODE_MASK] ?? "unknown");
  const personality = (encoding & PERSONALITY_MASK) >>> PERSONALITY_SHIFT;
  return {
    mode,
    functionStart: (encoding & IS_NOT_FUNCTION_START) === 0,
    hasLsda: (encoding & HAS_LSDA) !== 0,
    personalityIndex: personality === 0 ? null : personality,
    dwarfFdeOffset:
      mode === "dwarf" ? encoding & DWARF_SECTION_OFFSET_MASK : null,
  };
};
