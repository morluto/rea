import type { SvdAccessMode } from "./firmwareSvdBitfields.js";

export const maskRange64 = (lsb: number, msb: number): bigint => {
  const width = msb - lsb + 1;
  if (width <= 0) return 0n;
  return ((1n << BigInt(width)) - 1n) << BigInt(lsb);
};

const HEX_RE = /^0[xX]([0-9a-fA-F]{1,16})$/u;
const BIN_0B_RE = /^0[bB]([01]{1,64})$/u;
const BIN_HASH_RE = /^#([01]{1,64})$/u;
const BIN_HASH_X_RE = /^#([01xX]{1,16})$/u;
const DEC_RE = /^([0-9]{1,19})$/u;

export const parseSvdUint = (raw: string | null): bigint | null => {
  if (raw === null) return null;
  const h = HEX_RE.exec(raw);
  if (h !== null) return BigInt(`0x${h[1]!}`);
  const b0 = BIN_0B_RE.exec(raw);
  if (b0 !== null) return BigInt(`0b${b0[1]!}`);
  const bh = BIN_HASH_RE.exec(raw);
  if (bh !== null) return BigInt(`0b${bh[1]!}`);
  const d = DEC_RE.exec(raw);
  if (d !== null) return BigInt(d[1]!);
  return null;
};

export const expandBinaryDontCare = (raw: string | null): readonly bigint[] => {
  const exact = parseSvdUint(raw);
  if (exact !== null) return [exact];
  if (raw === null) return [];
  const m = BIN_HASH_X_RE.exec(raw);
  if (m === null) return [];
  const pat = m[1]!.toLowerCase();
  const xPositions: number[] = [];
  let base = 0n;
  for (let i = 0; i < pat.length; i += 1) {
    base <<= 1n;
    const ch = pat[i];
    if (ch === "1") base |= 1n;
    else if (ch === "x") xPositions.push(pat.length - 1 - i);
  }
  if (xPositions.length > 4) return [];
  const total = 1 << xPositions.length;
  const out: bigint[] = [];
  for (let combo = 0; combo < total; combo += 1) {
    let v = base;
    for (let b = 0; b < xPositions.length; b += 1) {
      if (((combo >>> b) & 1) !== 0) v |= 1n << BigInt(xPositions[b]!);
    }
    out.push(v);
  }
  return out;
};

export const parseSvdAccess = (raw: string | null): SvdAccessMode => {
  if (raw === "read-only") return "read-only";
  if (raw === "write-only" || raw === "writeOnce") return "write-only";
  if (raw === "read-write" || raw === "read-writeOnce") return "read-write";
  return null;
};
