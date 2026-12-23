import { BinaryFormatFailure, type BinaryReader } from "./binaryContainer.js";
import {
  SWF_CLIP_EVENTS,
  type SwfScriptMetadata,
} from "./formatMetadata/swfMetadata.js";
import { afterMatrix } from "./swfDisplayFields.js";

type Clip = NonNullable<SwfScriptMetadata["clip"]>;

const actionsOffset = (reader: BinaryReader, flags: number, start: number) => {
  let at = start;
  if (flags & 4) at = afterMatrix(reader.bytes, at);
  if (flags & 8) {
    const first = reader.u8(at);
    const width = (first >> 2) & 15;
    const groups = (first >> 7) + ((first >> 6) & 1);
    at += Math.ceil((6 + 4 * width * groups) / 8);
  }
  if (flags & 16) at += 2;
  if (flags & 32) {
    const end = reader.bytes.indexOf(0, at);
    if (end === -1) return -1;
    at = end + 1;
  }
  if (flags & 64) at += 2;
  return at;
};

export const readClipActions = (
  reader: BinaryReader,
  version: number,
  visit: (start: number, end: number, clip: Clip) => boolean,
): "ok" | "malformed" | "limited" => {
  const flags = reader.bytes[0];
  if (!flags || !(flags & 0x80)) return "ok";
  if (version < 5 || !(flags & 3)) return "malformed";
  try {
    const depth = reader.u16(1);
    const character_id = flags & 2 ? reader.u16(3) : null;
    if (!depth || character_id === 0) return "malformed";
    let at = actionsOffset(reader, flags, character_id === null ? 3 : 5);
    if (at < 0 || reader.u16(at) !== 0) return "malformed";
    at += 2;
    const eventFlags = () => {
      const value = version === 5 ? reader.u16(at) : reader.u32(at);
      at += version === 5 ? 2 : 4;
      return value;
    };
    const all = eventFlags();
    const mask = version === 5 ? 0x1ff : version === 6 ? 0x3ffff : 0x7ffff;
    if (!all || all & ~mask) return "malformed";
    let seen = 0;
    while (at < reader.bytes.length) {
      const event_flags = eventFlags();
      if (!event_flags)
        return at === reader.bytes.length && seen === all ? "ok" : "malformed";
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
