import { BinaryReader } from "./binaryContainer.js";
import { decodeUtf8PreservingBomOrNull } from "./strictUtf8.js";

export const readAvm1Try = (
  header: Buffer,
  start: number,
  end: number,
  fail: (status: "malformed" | "unsupported") => never,
) => {
  if (header.length < 8) return fail("malformed");
  const reader = new BinaryReader(header, true, "swf");
  const flags = reader.u8(0);
  const hasCatch = Boolean(flags & 1);
  const hasFinally = Boolean(flags & 2);
  const tryEnd = start + reader.u16(1);
  const catchEnd = tryEnd + reader.u16(3);
  const next = catchEnd + reader.u16(5);
  if (
    next > end ||
    (!hasCatch && tryEnd !== catchEnd) ||
    (!hasFinally && next !== catchEnd)
  )
    return fail("malformed");
  if (flags & 0xf8 || (!hasCatch && !hasFinally)) return fail("unsupported");
  if (flags & 4) {
    if (header.length !== 8) return fail("malformed");
    return {
      tryEnd,
      catchEnd,
      next,
      binding: hasCatch ? reader.u8(7) : undefined,
      hasFinally,
    };
  }
  if (header.indexOf(0, 7) !== header.length - 1) return fail("malformed");
  const name = decodeUtf8PreservingBomOrNull(header.subarray(7, -1));
  if (name === null) return fail("malformed");
  return {
    tryEnd,
    catchEnd,
    next,
    binding: hasCatch ? name : undefined,
    hasFinally,
  };
};
