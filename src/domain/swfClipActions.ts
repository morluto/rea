import { BinaryFormatFailure, type BinaryReader } from "./binaryContainer.js";
import {
  SWF_CLIP_EVENTS,
  type SwfScriptMetadata,
} from "./formatMetadata/swfMetadata.js";
import {
  afterColorTransformWithAlpha,
  afterMatrix,
} from "./swfDisplayFields.js";

type Clip = NonNullable<SwfScriptMetadata["clip"]>;

const fixedFilterBytes = [23, 9, 15, 27, undefined, undefined, 80];
const minimumTagVersion = { 26: 3, 70: 8 } as const;
const minimumClipVersion = { 26: 5, 70: 8, 94: 19 } as const;

export const afterFilters = (bytes: Buffer, start: number) => {
  let at = start;
  const count = bytes[at++];
  if (count === undefined) return -1;
  for (let i = 0; i < count; i++) {
    const type = bytes[at++];
    if (type === undefined) return -1;
    if (type === 4 || type === 7) {
      const colors = bytes[at];
      if (colors === undefined) return -1;
      at += 20 + 5 * colors;
    } else if (type === 5) {
      const columns = bytes[at];
      const rows = bytes[at + 1];
      if (columns === undefined || rows === undefined) return -1;
      at += 15 + 4 * columns * rows;
    } else {
      const size = fixedFilterBytes[type];
      if (size === undefined) return -1;
      at += size;
    }
    if (at > bytes.length) return -1;
  }
  return at;
};

const actionsOffset = (
  reader: BinaryReader,
  flags: number,
  extra: number,
  start: number,
) => {
  let at = start;
  if (flags & 4) at = afterMatrix(reader.bytes, at);
  if (flags & 8) {
    at = afterColorTransformWithAlpha(reader.bytes, at);
    if (at < 0) return -1;
  }
  if (flags & 16) at += 2;
  if (flags & 32) {
    const end = reader.bytes.indexOf(0, at);
    if (end === -1) return -1;
    at = end + 1;
  }
  if (flags & 64) at += 2;
  if (extra & 1) {
    at = afterFilters(reader.bytes, at);
    if (at < 0) return -1;
  }
  if (extra & 2 && reader.u8(at++) > 14) return -1;
  if (extra & 4) at++;
  if (extra & 32 && reader.u8(at++) > 1) return -1;
  if (extra & 64) at += 4;
  return at;
};

export const readClipActions = (
  code: 26 | 70 | 94,
  reader: BinaryReader,
  version: number,
  visit: (start: number, end: number, clip: Clip) => boolean,
): "ok" | "malformed" | "limited" => {
  if (code !== 94 && version < minimumTagVersion[code]) return "malformed";
  const flags = reader.bytes[0];
  if (!flags || !(flags & 0x80)) return "ok";
  if (version < minimumClipVersion[code]) return "malformed";
  try {
    const extra = code === 26 ? 0 : reader.u8(1);
    const hasClass =
      (extra & 8) !== 0 || ((extra & 16) !== 0 && (flags & 2) === 0);
    if (
      extra & 128 ||
      (version < 11 && extra & 96) ||
      (!(flags & 3) && !hasClass)
    )
      return "malformed";
    let at = code === 26 ? 1 : 2;
    const depth = reader.u16(at);
    at += 2;
    if (hasClass) {
      const end = reader.bytes.indexOf(0, at);
      if (end < 0) return "malformed";
      at = end + 1;
    }
    const character_id = flags & 2 ? reader.u16(at) : null;
    if (!depth || character_id === 0) return "malformed";
    if (character_id !== null) at += 2;
    at = actionsOffset(reader, flags, extra, at);
    if (at < 0 || reader.u16(at) !== 0) return "malformed";
    at += 2;
    const eventFlags = () => {
      const value = version === 5 ? reader.u16(at) : reader.u32(at);
      at += version === 5 ? 2 : 4;
      return value;
    };
    const all = eventFlags();
    const mask = version === 5 ? 0x1ff : version === 6 ? 0x3ffff : 0x7ffff;
    if (all & ~mask) return "malformed";
    let seen = 0;
    while (at < reader.bytes.length) {
      if (
        version >= 6 &&
        reader.bytes.length - at === 2 &&
        reader.u16(at) === 0 &&
        seen === all
      )
        return "ok";
      const event_flags = eventFlags();
      if (!event_flags)
        return (code === 94 || at === reader.bytes.length) && seen === all
          ? "ok"
          : "malformed";
      if (event_flags & ~all) return "malformed";
      seen |= event_flags;
      const size = reader.u32(at);
      at += 4;
      const end = at + size;
      const hasKey = (event_flags & 0x20000) !== 0;
      if (end > reader.bytes.length || size <= (hasKey ? 1 : 0))
        return "malformed";
      const key_code = hasKey ? reader.u8(at++) : null;
      const events = SWF_CLIP_EVENTS.filter((_, i) => event_flags & (1 << i));
      if (
        !visit(at, end, { depth, character_id, event_flags, events, key_code })
      )
        return "limited";
      at = end;
    }
    return "malformed";
  } catch (cause) {
    if (cause instanceof BinaryFormatFailure) return "malformed";
    throw cause;
  }
};
