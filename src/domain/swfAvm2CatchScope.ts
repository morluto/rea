import type { AbcCursor } from "./swfAbcCursor.js";
import type { Region } from "./swfAvm2Catch.js";
import { ScriptStop } from "./swfScriptExpressions.js";

export const requireByte = (input: AbcCursor, expected: number) => {
  if (input.byte() !== expected)
    throw new ScriptStop("unsupported", input.offset - 1);
};
export const register = (
  input: AbcCursor,
  write: boolean,
  op = input.byte(),
) => {
  if (op === (write ? 0x63 : 0x62)) return input.uint();
  const index = op - (write ? 0xd4 : 0xd0);
  if (index < 0 || index > 3)
    throw new ScriptStop("unsupported", input.offset - 1);
  return index;
};
export const activationFrame = (input: AbcCursor) => {
  for (const op of [0xd0, 0x30, 0x57, 0x2a]) requireByte(input, op);
  const frame = register(input, true);
  requireByte(input, 0x30);
  return frame;
};

export const catchScope = (
  input: AbcCursor,
  region: Region,
  frame: number,
  strings: readonly string[],
  parameterSlots = 0,
) => {
  const { start, end, target } = region;
  for (let slot = 1; slot <= parameterSlots; slot++) {
    input.skipDebug(strings, start);
    requireByte(input, 0x65);
    requireByte(input, 1);
    if (register(input, false) !== slot)
      throw new ScriptStop("unsupported", input.offset);
    requireByte(input, 0x6d);
    if (input.uint() !== slot)
      throw new ScriptStop("unsupported", input.offset);
  }
  input.skipDebug(strings, start);
  if (input.offset !== start || target < end + 4)
    throw new ScriptStop("unsupported", start);
  input.offset = end;
  input.skipDebug(strings, target - 4);
  if (input.offset !== target - 4) throw new ScriptStop("unsupported", end);
  requireByte(input, 0x10);
  const done = target + input.signed24();
  if (done >= input.reader.bytes.length)
    throw new ScriptStop("unsupported", end);
  requireByte(input, 0xd0);
  requireByte(input, 0x30);
  if (register(input, false) !== frame)
    throw new ScriptStop("unsupported", target);
  requireByte(input, 0x30);
  requireByte(input, 0x5a);
  if (input.uint() !== 0) throw new ScriptStop("unsupported", target);
  requireByte(input, 0x2a);
  const caught = register(input, true);
  if (caught === frame) throw new ScriptStop("unsupported", target);
  for (const op of [0x2a, 0x30, 0x2b, 0x6d]) requireByte(input, op);
  if (input.uint() !== 1) throw new ScriptStop("unsupported", target);
  const from = input.offset;
  let operand = done - 1;
  while (
    operand > from + 2 &&
    done - operand < 5 &&
    input.reader.bytes[operand - 1]! >= 0x80
  )
    operand--;
  const to = operand - 2;
  if (to <= from) throw new ScriptStop("unsupported", from);
  input.offset = to;
  requireByte(input, 0x1d);
  requireByte(input, 0x08);
  if (input.uint() !== caught || input.offset !== done)
    throw new ScriptStop("unsupported", to);
  input.skipDebug(strings);
  requireByte(input, 0x47);
  if (input.offset !== input.reader.bytes.length)
    throw new ScriptStop("unsupported", input.offset);
  return { caught, from, to };
};
