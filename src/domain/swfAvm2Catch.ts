import type { SwfScriptSource } from "./formatMetadata/swfMetadata.js";
import type { AbcCursor } from "./swfAbcCursor.js";
import { ScriptStop, type ScriptExpressions } from "./swfScriptExpressions.js";

export interface Region {
  start: number;
  end: number;
  target: number;
}

export const readExceptionTable = (
  input: AbcCursor,
  size: number,
  nameCount: number,
  activation: boolean,
): Region | null | undefined => {
  const count = input.uint();
  if (count === 0) return undefined;
  let region: Region | null = null;
  input.repeat(count, () => {
    const start = input.uint();
    const end = input.uint();
    const target = input.uint();
    if (start >= end || end > size || target >= size)
      throw new ScriptStop("malformed", input.offset);
    const type = input.uint();
    if (type >= nameCount) throw new ScriptStop("malformed", input.offset);
    const name = input.uint();
    if (name >= nameCount) throw new ScriptStop("malformed", input.offset);
    if (count === 1 && !type && !name && (start === 0 || activation))
      region = { start, end, target };
  });
  return region;
};

const requireByte = (input: AbcCursor, expected: number) => {
  if (input.byte() !== expected)
    throw new ScriptStop("unsupported", input.offset - 1);
};
const register = (input: AbcCursor, write: boolean) => {
  const op = input.byte();
  if (op === (write ? 0x63 : 0x62)) return input.uint();
  const index = op - (write ? 0xd4 : 0xd0);
  if (index < 0 || index > 3)
    throw new ScriptStop("unsupported", input.offset - 1);
  return index;
};
const activationSlots = (input: AbcCursor, start: number) => {
  for (const op of [0xd0, 0x30, 0x57, 0x2a]) requireByte(input, op);
  const frame = register(input, true);
  for (const op of [0x30, 0x20, 0x82]) requireByte(input, op);
  const caught = register(input, true);
  if (input.offset !== start) throw new ScriptStop("unsupported", 0);
  return { frame, caught };
};

const handlerStart = (input: AbcCursor, { start, end, target }: Region) => {
  const bytes = input.reader.bytes;
  if (target !== end && target !== end + 4)
    throw new ScriptStop("unsupported", start);
  const slots = start ? activationSlots(input, start) : undefined;
  let destination: number | undefined;
  if (target !== end) {
    input.offset = end;
    requireByte(input, 0x10);
    destination = target + input.signed24();
  }
  input.offset = target;
  if (slots) {
    requireByte(input, 0xd0);
    requireByte(input, 0x30);
    if (register(input, false) !== slots.frame)
      throw new ScriptStop("unsupported", target);
    requireByte(input, 0x30);
    requireByte(input, 0x82);
  }
  const caught = register(input, true);
  if (slots && (slots.caught !== caught || caught === slots.frame))
    throw new ScriptStop("unsupported", target);
  let stop = bytes.length;
  if (destination !== undefined && !(slots && destination === input.offset)) {
    if (destination !== stop - 1 || bytes.at(-1) !== 0x47)
      throw new ScriptStop("unsupported", end);
    stop--;
  }
  return { caught, frame: slots?.frame, stop };
};

export const guardedReturn = (
  input: AbcCursor,
  source: ScriptExpressions,
  region: Region,
  limits: {
    locals: number;
    maxStack: number;
    scopeLimit: number;
    parameterNames?: readonly (string | null)[];
  },
  translate: (code: Buffer, caught?: number) => SwfScriptSource,
) => {
  const arm = (start: number, end: number, binding?: number) => {
    const code = input.reader.bytes.subarray(start, end);
    if (code.at(-1) !== 0x48) throw new ScriptStop("unsupported", start);
    const result = translate(code, binding);
    if (result.status !== "inferred")
      throw new ScriptStop(result.status, start + result.offset);
    return "{\n  " + result.source.replaceAll("\n", "\n  ") + "\n}";
  };
  const main = arm(region.start, region.end);
  const { caught, frame, stop } = handlerStart(input, region);
  const parameters = limits.parameterNames?.length ?? 0;
  if (caught <= parameters || (frame !== undefined && frame <= parameters))
    throw new ScriptStop("unsupported", region.target);
  if (
    caught >= limits.locals ||
    limits.maxStack < 1 ||
    (frame !== undefined &&
      (frame >= limits.locals || limits.maxStack < 2 || limits.scopeLimit < 2))
  )
    throw new ScriptStop("malformed", region.target);
  const fallback = arm(input.offset, stop, caught);
  source.emit(`try ${main} catch (caught${caught}:*) ${fallback}`);
  return source.finish();
};
