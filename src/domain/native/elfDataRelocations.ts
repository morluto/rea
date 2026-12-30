interface AbsoluteDataKinds {
  readonly machine: number;
  readonly bits: 32 | 64;
  readonly word32: readonly number[];
  readonly word64?: readonly number[];
}

const ABSOLUTE_DATA_KINDS: readonly AbsoluteDataKinds[] = [
  { machine: 2, bits: 32, word32: [3, 23] },
  { machine: 3, bits: 32, word32: [1] },
  { machine: 4, bits: 32, word32: [1] },
  { machine: 8, bits: 32, word32: [2] },
  { machine: 20, bits: 32, word32: [1, 24] },
  { machine: 21, bits: 64, word32: [1, 24], word64: [38, 43] },
  { machine: 22, bits: 64, word32: [4], word64: [22] },
  { machine: 40, bits: 32, word32: [2] },
  { machine: 43, bits: 64, word32: [3, 23], word64: [32, 54] },
  { machine: 62, bits: 32, word32: [10] },
  { machine: 62, bits: 64, word32: [10], word64: [1] },
  { machine: 83, bits: 32, word32: [1] },
  { machine: 105, bits: 32, word32: [1] },
  { machine: 164, bits: 32, word32: [6] },
  { machine: 183, bits: 64, word32: [258], word64: [257] },
  { machine: 243, bits: 32, word32: [1] },
  { machine: 243, bits: 64, word32: [1], word64: [2] },
  { machine: 247, bits: 64, word32: [3], word64: [2] },
  { machine: 258, bits: 32, word32: [1] },
  { machine: 258, bits: 64, word32: [1], word64: [2] },
];

export const elfAbsoluteDataRelocationWidths = (
  machine: number,
  bits: 32 | 64,
): ReadonlyMap<number, 4 | 8> | undefined => {
  const kinds = ABSOLUTE_DATA_KINDS.find(
    (entry) => entry.machine === machine && entry.bits === bits,
  );
  if (kinds === undefined) return undefined;
  return new Map<number, 4 | 8>([
    ...kinds.word32.map((type) => [type, 4] as const),
    ...(kinds.word64 ?? []).map((type) => [type, 8] as const),
  ]);
};
