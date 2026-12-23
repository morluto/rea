import type { BinaryReader } from "./binaryContainer.js";
import type { SwfScriptMetadata } from "./formatMetadata/swfMetadata.js";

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

const afterMatrix = (bytes: Buffer, offset: number): number => {
  let bit = offset * 8;
  const read = (count: number) => {
    let n = 0;
    for (let i = 0; i < count; i++, bit++) {
      const b = bytes[bit >> 3];
      if (b === undefined) return Number.NaN;
      n = 2 * n + ((b >> (7 - (bit & 7))) & 1);
    }
    return n;
  };
  const pair = () => {
    const width = read(5);
    bit += 2 * width;
  };
  if (read(1)) pair();
  if (read(1)) pair();
  pair();
  return Math.ceil(bit / 8);
};

const legacyActions = (bytes: Buffer): number => {
  let at = 2;
  while (at < bytes.length) {
    const flags = bytes[at++]!;
    if (flags === 0) return at;
    if (flags & 0xf0) return -1;
    at = afterMatrix(bytes, at + 4);
  }
  return -1;
};

export const readButton = (
  code: 7 | 34,
  reader: BinaryReader,
  visit: (offset: number, end: number, button: Button) => boolean,
): "ok" | "malformed" | "limited" => {
  const bytes = reader.bytes;
  if (bytes.length < (code === 7 ? 4 : 6)) return "malformed";
  const character_id = reader.u16(0);
  if (!character_id) return "malformed";
  if (code === 7) {
    const start = legacyActions(bytes);
    if (start < 0 || start >= bytes.length) return "malformed";
    return visit(start, bytes.length, {
      character_id,
      conditions: null,
      key_code: null,
      events: ["release"],
    })
      ? "ok"
      : "limited";
  }

  const offset = reader.u16(3);
  if (offset === 0) return "ok";
  let at = 3 + offset;
  if (offset < 3 || bytes[at - 1] !== 0) return "malformed";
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
