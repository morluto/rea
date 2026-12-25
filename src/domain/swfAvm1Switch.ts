import type { BinaryReader } from "./binaryContainer.js";

interface Arm {
  source: string;
  jump?: number;
}
interface SwitchReaders {
  literal: (offset: number, push: Buffer) => string;
  branch: (start: number, end: number) => Arm;
  fail: (status: "malformed" | "unsupported", offset: number) => never;
}

const formatArm = (labels: string[], body: string, fallsThrough = false) => {
  const lines = labels.map((label) => `  ${label}:`);
  if (body) lines.push("    " + body.replaceAll("\n", "\n    "));
  if (!fallsThrough) lines.push("    break;");
  return lines.join("\n");
};

export const readAvm1Switch = (
  reader: BinaryReader,
  start: number,
  end: number,
  { literal, branch, fail }: SwitchReaders,
) => {
  const targets = new Map<number, string[]>();
  const keys = new Set<string>();
  let at = start;
  while (at < end && reader.u8(at) === 0x4c) {
    const test = at++;
    if (at >= end || reader.u8(at) !== 0x96) return fail("unsupported", test);
    if (at + 3 > end) return fail("malformed", at);
    const size = reader.u16(at + 1);
    if (at + 3 + size > end) return fail("malformed", at);
    const key = literal(at, reader.range(at + 3, size, "case label"));
    const canonical = key === "-0" ? "0" : key;
    if (keys.has(canonical)) return fail("unsupported", at);
    keys.add(canonical);
    at += 3 + size;
    if (at + 2 > end || reader.u8(at) !== 0x66 || reader.u8(at + 1) !== 0x9d)
      return fail("unsupported", at);
    if (at + 6 > end || reader.u16(at + 2) !== 2)
      return fail("malformed", at + 1);
    const offset = at + 6 + reader.i16(at + 4);
    if (offset < 0 || offset >= end) return fail("malformed", at + 1);
    if (offset <= at + 6) return fail("unsupported", at + 1);
    const labels = targets.get(offset);
    if (labels) labels.push("case " + key);
    else targets.set(offset, ["case " + key]);
    at += 6;
  }
  const offsets = [...targets.keys()].sort((left, right) => left - right);
  const first = offsets[0]!;
  if (at >= first || reader.u8(at) !== 0x17) return fail("unsupported", start);
  const fallback = branch(at + 1, first);
  const join = fallback.jump;
  if (join === undefined || join <= offsets.at(-1)!)
    return fail("unsupported", start);
  if (join > end) return fail("malformed", start);
  const arms: string[] = [];
  for (const [i, target] of offsets.entries()) {
    const next: number = offsets[i + 1] ?? join;
    if (reader.u8(target) !== 0x17) return fail("unsupported", target);
    const block = branch(target + 1, next);
    const fallsThrough = next + 1 < join && block.jump === next + 1;
    if (
      !fallsThrough &&
      block.jump !== join &&
      !(block.jump === undefined && next === join)
    )
      return fail("unsupported", target);
    arms.push(formatArm(targets.get(target)!, block.source, fallsThrough));
  }
  if (fallback.source) arms.push(formatArm(["default"], fallback.source));
  return { body: arms.join("\n"), join };
};
