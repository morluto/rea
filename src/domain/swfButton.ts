import type { BinaryReader } from "./binaryContainer.js";
import type { SwfScriptMetadata } from "./formatMetadata/swfMetadata.js";
import { afterFilters } from "./swfClipActions.js";
import {
  afterColorTransformWithAlpha,
  afterMatrix,
} from "./swfDisplayFields.js";

type Button = NonNullable<SwfScriptMetadata["button"]>;

const transitions: Button["events"] = [
  "rollOver",
  "rollOut",
  "press",
  "release",
  "dragOut",
  "dragOver",
  "releaseOutside",
  "idleToOverDown",
  "overDownToIdle",
];

const legacyActions = (bytes: Buffer): number => {
  let at = 2;
  while (at < bytes.length) {
    const flags = bytes[at++]!;
    if (flags === 0) return at;
    if (flags & 0xc0) return -1;
    at = afterMatrix(bytes, at + 4);
    if (flags & 0x10) at = afterFilters(bytes, at);
    if (at < 0) return -1;
    if (flags & 0x20 && (at >= bytes.length || bytes[at++]! > 14)) return -1;
  }
  return -1;
};

const recordEnd = (bytes: Buffer, start: number): number => {
  const flags = bytes[start]!;
  if (flags & 0xc0) return -1;
  let at = afterColorTransformWithAlpha(bytes, afterMatrix(bytes, start + 5));
  if (at < 0) return -1;
  if (flags & 0x10) at = afterFilters(bytes, at);
  if (at < 0) return -1;
  if (flags & 0x20 && (at >= bytes.length || bytes[at++]! > 14)) return -1;
  return at;
};

export const readButton = (
  code: 7 | 34,
  reader: BinaryReader,
  visit: (offset: number, end: number, button: Button) => boolean,
): "ok" | "malformed" | "limited" => {
  const bytes = reader.bytes;
  if (bytes.length < (code === 7 ? 3 : 6)) return "malformed";
  const character_id = reader.u16(0);
  if (!character_id) return "malformed";
  if (code === 7) {
    const start = legacyActions(bytes);
    if (start < 0) return "malformed";
    if (start === bytes.length) return "ok";
    return visit(start, bytes.length, {
      character_id,
      conditions: null,
      key_code: null,
      events: ["release"],
    })
      ? "ok"
      : "limited";
  }

  if (bytes[2]! & 0xfe) return "malformed";
  const offset = reader.u16(3);
  if (offset === 0) {
    let at = 5;
    while (at < bytes.length) {
      if (!bytes[at]) return "ok";
      at = recordEnd(bytes, at);
      if (at < 0) return "malformed";
    }
    return "malformed";
  }
  let at = 3 + offset;
  if (offset < 3 || bytes[at - 1] !== 0) return "malformed";
  let records = 5;
  while (records < at - 1) {
    if (!bytes[records]) return "malformed";
    records = recordEnd(bytes, records);
    if (records < 0) return "malformed";
  }
  if (records !== at - 1) return "malformed";
  while (at + 5 <= bytes.length) {
    const size = reader.u16(at);
    const end = size === 0 ? bytes.length : at + size;
    if (end < at + 5 || end > bytes.length) return "malformed";
    const conditions = reader.u16(at + 2);
    const events = transitions.filter((_, index) => conditions & (1 << index));
    const key_code = conditions >> 9 || null;
    if (!visit(at + 4, end, { character_id, conditions, key_code, events }))
      return "limited";
    if (size === 0) return "ok";
    at = end;
  }
  return "malformed";
};
