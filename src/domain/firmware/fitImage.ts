import { BinaryFormatFailure, BinaryReader } from "../binaryContainer.js";
import {
  hasDevicetreeMagic,
  readDevicetreeHeader,
} from "./devicetreeHeader.js";

export const hasFitImagesNode = (prefix: Buffer): boolean => {
  if (!hasDevicetreeMagic(prefix)) return false;
  let extent: ReturnType<typeof readDevicetreeHeader>;
  try {
    extent = readDevicetreeHeader(prefix);
  } catch (cause) {
    if (cause instanceof BinaryFormatFailure) return false;
    throw cause;
  }
  const start = extent.header.off_dt_struct;
  const end = Math.min(
    prefix.length,
    extent.header.totalsize,
    extent.structureEnd,
  );
  const structurePrefix = prefix.subarray(0, end);
  const reader = new BinaryReader(structurePrefix, false, "fit");
  let cursor = start;
  let depth = 0;
  while (cursor <= end - 4) {
    const token = reader.u32(cursor);
    if (token === 1) {
      const nul = structurePrefix.indexOf(0, cursor + 4);
      if (nul < 0) return false;
      const next = Math.ceil((nul + 1) / 4) * 4;
      if (next > end) return false;
      if (depth === 0 && nul !== cursor + 4) return false;
      if (
        depth === 1 &&
        structurePrefix.toString("latin1", cursor + 4, nul) === "images"
      )
        return true;
      depth += 1;
      cursor = next;
    } else if (token === 2) {
      depth -= 1;
      if (depth <= 0) return false;
      cursor += 4;
    } else if (token === 3) {
      if (cursor > end - 12) return false;
      cursor += Math.ceil((12 + reader.u32(cursor + 4)) / 4) * 4;
    } else if (token === 4) cursor += 4;
    else return false;
  }
  return false;
};
