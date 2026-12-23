import type { AbcCursor } from "./swfAbcCursor.js";
import type { Avm2Locals } from "./swfAvm2Locals.js";
import { scriptIdentifier, ScriptStop } from "./swfScriptExpressions.js";

export interface ActivationSlot {
  name: string;
  type: string | null;
}

export interface Captures {
  owner: number;
  slots: ReadonlyMap<number, ActivationSlot>;
  parameters: readonly { declared_type: string | null }[];
}

const activation = [0xd0, 0x30, 0x57, 0x30];
const skipUint = (body: Buffer, at: number): number | undefined => {
  let value = 0;
  for (let shift = 0; shift < 35 && at < body.length; shift += 7) {
    const byte = body[at++]!;
    value += (byte & 0x7f) * 2 ** shift;
    if (value >= 2 ** 30) return undefined;
    if (byte < 0x80) return at;
  }
  return undefined;
};
const activationOffset = (body: Buffer): number | undefined => {
  let at = 0;
  while (body[at] === 0xef || body[at] === 0xf0 || body[at] === 0xf1) {
    const op = body[at++]!;
    if (op === 0xef) {
      at += 1;
      const next = skipUint(body, at);
      if (next === undefined) return undefined;
      at = next + 1;
    }
    const end = skipUint(body, at);
    if (end === undefined) return undefined;
    at = end;
  }
  return at;
};
export const hasActivationPrefix = (body: Buffer) => {
  const at = activationOffset(body);
  return at !== undefined && activation.every((op, i) => body[at + i] === op);
};

const reserved = new Set(["AVM2", "undefined", "NaN", "Infinity", "arguments"]);

export const capturedFunction = (
  input: AbcCursor,
  locals: Avm2Locals,
  { owner, slots, parameters }: Captures,
  limits: { maxStack: number; scopeLimit: number; methodCount?: number },
  strings: readonly string[],
) => {
  const { source } = locals;
  const expectByte = (value: number) => {
    if (input.byte() !== value)
      throw new ScriptStop("unsupported", input.offset - 1);
  };
  input.skipDebug(strings);
  for (const op of activation) expectByte(op);
  if (limits.maxStack === 0) throw new ScriptStop("malformed", 0);
  if (limits.scopeLimit === 0) throw new ScriptStop("malformed", 1);
  if (limits.scopeLimit < 2) throw new ScriptStop("malformed", 3);
  if (limits.maxStack < 2) throw new ScriptStop("malformed", 6);
  const assigned = new Set<string>();
  for (let i = 0; i < slots.size; i++) {
    input.skipDebug(strings);
    source.offset = input.offset;
    expectByte(0x65);
    expectByte(1);
    input.skipDebug(strings);
    const op = input.byte();
    const index = op === 0x62 ? input.uint() : op - 0xd0;
    if (op !== 0x62 && (index < 1 || index > 3))
      throw new ScriptStop("unsupported", source.offset);
    const value = locals.read(index);
    const parameter = parameters[index - 1];
    if (!parameter) throw new ScriptStop("unsupported", source.offset);
    input.skipDebug(strings);
    expectByte(0x6d);
    const slot = slots.get(input.uint());
    if (!slot || (slot.type !== null && slot.type !== parameter.declared_type))
      throw new ScriptStop("unsupported", source.offset);
    const name = scriptIdentifier(slot.name, source.offset);
    if (reserved.has(name) || assigned.has(name))
      throw new ScriptStop("unsupported", source.offset);
    assigned.add(name);
    source.emit(`var ${locals.lexical(name)} = ${value};`);
  }
  input.skipDebug(strings);
  source.offset = input.offset;
  expectByte(0x40);
  const target = input.uint();
  if (limits.methodCount === undefined || target === owner)
    throw new ScriptStop("unsupported", source.offset);
  if (target >= limits.methodCount)
    throw new ScriptStop("malformed", source.offset);
  input.skipDebug(strings);
  expectByte(0x48);
  if (input.offset !== input.reader.bytes.length)
    throw new ScriptStop("unsupported", input.offset);
  source.emit(`return ${locals.lexical("AVM2")}.newfunction(${target});`);
  return source.finish();
};
