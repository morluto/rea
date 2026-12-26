import type { BinaryReader } from "./binaryContainer.js";

interface Arm {
  source: string;
  jump?: number;
  terminal?: boolean;
}
export interface SwitchReaders {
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

export const readRegisterSwitch = (
  reader: BinaryReader,
  start: number,
  end: number,
  { literal, branch, fail }: SwitchReaders,
) => {
  const tests: { at: number; key: Buffer; target: number }[] = [];
  let at = start;
  while (at + 9 <= end && reader.u8(at) === 0x96) {
    const size = reader.u16(at + 1);
    const op = at + 3 + size;
    if (op + 6 > end || reader.u8(op) !== 0x66 || reader.u8(op + 1) !== 0x9d)
      return undefined;
    if (reader.u16(op + 2) !== 2) return fail("malformed", op + 1);
    const data = reader.range(at + 3, size, "case test");
    if (tests.length && (data[0] !== 4 || data[1] !== 0)) return undefined;
    const key = tests.length ? data.subarray(2) : data;
    if (!key.length || key[0] === 4) return undefined;
    tests.push({ at, key, target: op + 6 + reader.i16(op + 4) });
    at = op + 6;
  }
  if (!tests.length || at >= end || reader.u8(at) !== 0x99) return undefined;
  if (at + 5 > end || reader.u16(at + 1) !== 2) return fail("malformed", at);
  const first = at + 5;
  const fallback = first + reader.i16(at + 3);
  if (fallback < first || fallback > end) return fail("unsupported", at);

  const labels = new Map<number, string[]>();
  const keys = new Set<string>();
  for (const test of tests) {
    if (test.target < first || test.target >= end)
      return fail("unsupported", test.at);
    const key = literal(test.at, test.key);
    const canonical = key === "-0" ? "0" : key;
    if (keys.has(canonical)) return fail("unsupported", test.at);
    keys.add(canonical);
    const name = "case " + key;
    const group = labels.get(test.target);
    if (group) group.push(name);
    else labels.set(test.target, [name]);
  }
  if (labels.has(fallback)) return fail("unsupported", at);
  labels.set(fallback, ["default"]);
  const offsets = [...labels.keys()].sort((a, b) => a - b);
  if (offsets[0] !== first) return fail("unsupported", start);
  const last = offsets.at(-1)!;
  const arms: string[] = [];
  let join: number | undefined;
  for (const [i, target] of offsets.entries()) {
    if (target === last && (join === undefined || join === last)) {
      if (target !== fallback) return fail("unsupported", at);
      return { body: arms.join("\n"), join: target };
    }
    const next = offsets[i + 1] ?? join!;
    const arm = branch(target, next);
    if (arm.jump !== undefined) {
      if (
        arm.jump < last ||
        arm.jump > end ||
        (join !== undefined && join !== arm.jump)
      )
        return fail("unsupported", target);
      join = arm.jump;
    }
    const fallsThrough = arm.jump === undefined && target !== last;
    arms.push(
      formatArm(labels.get(target)!, arm.source, fallsThrough || arm.terminal),
    );
  }
  return { body: arms.join("\n"), join: join! };
};
