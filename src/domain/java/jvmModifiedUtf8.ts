const modifiedUtf8Units = (bytes: Uint8Array): number | null => {
  const isContinuation = (byte: number | undefined): boolean =>
    byte !== undefined && (byte & 0xc0) === 0x80;
  let units = 0;
  let i = 0;
  while (i < bytes.length) {
    const a = bytes[i]!;
    if (a === 0 || a >= 0xf0) return null;
    if (a < 0x80) i += 1;
    else if (a < 0xe0) {
      if (a < 0xc0 || !isContinuation(bytes[i + 1])) return null;

      const unit = ((a & 0x1f) << 6) | (bytes[i + 1]! & 0x3f);
      if (unit < 0x80 && !(a === 0xc0 && bytes[i + 1] === 0x80)) return null;
      i += 2;
    } else {
      if (!isContinuation(bytes[i + 1]) || !isContinuation(bytes[i + 2]))
        return null;

      if (a === 0xe0 && bytes[i + 1]! < 0xa0) return null;
      i += 3;
    }
    units += 1;
  }
  return units;
};

const DECODE_CHUNK = 8192;

const decodeValidModifiedUtf8 = (bytes: Uint8Array, units: number): string => {
  const out = new Uint16Array(units);
  let u = 0;
  let i = 0;
  while (i < bytes.length) {
    const a = bytes[i]!;
    if (a < 0x80) {
      out[u] = a;
      i += 1;
    } else if (a < 0xe0) {
      out[u] = ((a & 0x1f) << 6) | (bytes[i + 1]! & 0x3f);
      i += 2;
    } else {
      out[u] =
        ((a & 0x0f) << 12) |
        ((bytes[i + 1]! & 0x3f) << 6) |
        (bytes[i + 2]! & 0x3f);
      i += 3;
    }
    u += 1;
  }
  let text = "";
  for (let at = 0; at < units; at += DECODE_CHUNK)
    text += String.fromCharCode(...out.subarray(at, at + DECODE_CHUNK));
  return text;
};

export const decodeJvmModifiedUtf8 = (bytes: Uint8Array): string | null => {
  const units = modifiedUtf8Units(bytes);
  return units === null ? null : decodeValidModifiedUtf8(bytes, units);
};

export type ReadUtf8Constant = (index: number) => string | null;

export const matchUtf8Constant = (expected: string | undefined) => {
  if (expected === undefined) return undefined;
  const results = new Map<number, boolean | null>();
  return (index: number, read: ReadUtf8Constant) => {
    const prior = results.get(index);
    if (prior !== undefined) return prior;
    const text = read(index);
    const match = text === null ? null : text === expected;
    results.set(index, match);
    return match;
  };
};
