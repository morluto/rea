import { BinaryFormatFailure, BinaryReader } from "./binaryContainer.js";
import { AbcCursor } from "./swfAbcCursor.js";
import type { Avm2Locals } from "./swfAvm2Locals.js";
import type { AbcPools } from "./swfAbc.js";
import {
  doubleLiteral,
  integerOperations,
  integerLiteral,
  isIntegerPush,
  numberOperations,
  operationCall,
} from "./swfAvm2Values.js";
import { scriptIdentifier, ScriptStop } from "./swfScriptExpressions.js";

export interface ActivationSlot {
  name: string;
  type: string | null;
  typeIndex?: number;
}

interface Initializer {
  value: string;
  type: string | null;
  coercedTo?: number;
}

const numeric = (type: string | null) =>
  type === "Number" || type === "int" || type === "uint";

const compatible = (slot: ActivationSlot, init: Initializer) => {
  if (init.coercedTo !== undefined)
    return slot.type === init.type && slot.typeIndex === init.coercedTo;
  return (
    slot.type === null ||
    slot.type === init.type ||
    (slot.type === "Number" && numeric(init.type))
  );
};

export interface Captures {
  owner: number;
  start: number;
  slots: ReadonlyMap<number, ActivationSlot>;
  parameters: readonly { declared_type: string | null }[];
}

const activation = [0xd0, 0x30, 0x57, 0x30];
export const activationStart = (body: Buffer, strings: readonly string[]) => {
  const input = new AbcCursor(new BinaryReader(body, true, "swf"));
  try {
    input.skipDebug(strings);
  } catch (error) {
    if (error instanceof ScriptStop || error instanceof BinaryFormatFailure)
      return;
    throw error;
  }
  return activation.every((op, i) => body[input.offset + i] === op)
    ? input.offset
    : undefined;
};

const reserved = new Set(["AVM2", "undefined", "NaN", "Infinity", "arguments"]);

export const capturedFunction = (
  input: AbcCursor,
  locals: Avm2Locals,
  { owner, start, slots, parameters }: Captures,
  limits: { maxStack: number; scopeLimit: number; methodCount?: number },
  pools: AbcPools,
) => {
  const { strings } = pools;
  const { source } = locals;
  const expectByte = (value: number) => {
    if (input.byte() !== value)
      throw new ScriptStop("unsupported", input.offset - 1);
  };
  input.offset = start;
  for (const op of activation) expectByte(op);
  if (limits.maxStack === 0) throw new ScriptStop("malformed", start);
  if (limits.scopeLimit === 0) throw new ScriptStop("malformed", start + 1);
  if (limits.scopeLimit < 2) throw new ScriptStop("malformed", start + 3);
  const readOperand = (op: number) => {
    if (op === 0x28) return { value: "NaN", type: "Number" };
    if (op === 0x2f)
      return { value: doubleLiteral(input, pools), type: "Number" };
    if (op === 0x2c)
      return {
        value: source.string(input.index(strings, false)).text,
        type: "String",
      };
    if (isIntegerPush(op)) return integerLiteral(op, input, pools);
    const index = op === 0x62 ? input.uint() : op - 0xd0;
    if (op !== 0x62 && (index < 1 || index > 3))
      throw new ScriptStop("unsupported", source.offset);
    const value = locals.read(index);
    const parameter = parameters[index - 1];
    if (!parameter) throw new ScriptStop("unsupported", source.offset);
    return { value, type: parameter.declared_type };
  };
  const readNull = (): Initializer => {
    input.skipDebug(strings);
    const op = input.reader.bytes[input.offset];
    if (op === 0x80) {
      input.byte();
      const id = input.uint();
      const type = pools.names[id];
      if (!id || type === undefined)
        throw new ScriptStop("malformed", input.offset);
      if (type !== "String" && type !== "Object" && type !== "Array")
        throw new ScriptStop("unsupported", source.offset);
      return { value: "null", type, coercedTo: id };
    }
    if (op === 0x85 || op === 0x89) {
      input.byte();
      return { value: "null", type: op === 0x85 ? "String" : "Object" };
    }
    if (op === 0x82) input.byte();
    return { value: "null", type: null };
  };
  const readInitializer = (): Initializer => {
    const op = input.byte();
    if (op === 0x20) return readNull();
    if (op === 0x55 || op === 0x56) {
      if (input.uint() !== 0)
        throw new ScriptStop("unsupported", source.offset);
      return op === 0x55
        ? { value: "{}", type: "Object" }
        : { value: "[]", type: "Array" };
    }
    if (op === 0x26 || op === 0x27)
      return { value: String(op === 0x26), type: "Boolean" };
    const left = readOperand(op);
    input.skipDebug(strings);
    const next = input.reader.bytes[input.offset];
    if (
      next === 0x28 ||
      next === 0x2c ||
      next === 0x2f ||
      isIntegerPush(next) ||
      next === 0x62 ||
      (next !== undefined && next >= 0xd1 && next <= 0xd3)
    ) {
      if (limits.maxStack < 3) throw new ScriptStop("malformed", input.offset);
      const right = readOperand(input.byte());
      input.skipDebug(strings);
      const code = input.byte();
      const operator = numberOperations.get(code);
      const combine = (operation: string, type: string) => {
        source.push(left.value);
        source.push(right.value);
        source.binary(operation);
        return { value: source.pop().text, type };
      };
      if (operator && numeric(left.type) && numeric(right.type))
        return combine(operator, "Number");
      if (operator === "+" && left.type === "String" && right.type === "String")
        return combine(operator, "String");
      const operation = integerOperations.get(code);
      if (!operation) throw new ScriptStop("unsupported", input.offset - 1);
      return {
        value: operationCall(operation, left.value, right.value, (name) =>
          locals.lexical(name),
        ),
        type: "int",
      };
    }
    return left;
  };
  const assigned = new Set<string>();
  for (let i = 0; i < slots.size; i++) {
    input.skipDebug(strings);
    source.offset = input.offset;
    expectByte(0x65);
    expectByte(1);
    input.skipDebug(strings);
    if (limits.maxStack < 2) throw new ScriptStop("malformed", input.offset);
    const init = readInitializer();
    input.skipDebug(strings);
    expectByte(0x6d);
    const slot = slots.get(input.uint());
    if (!slot || !compatible(slot, init))
      throw new ScriptStop("unsupported", source.offset);
    const name = scriptIdentifier(slot.name, source.offset);
    if (reserved.has(name) || assigned.has(name))
      throw new ScriptStop("unsupported", source.offset);
    assigned.add(name);
    source.emit(`var ${locals.lexical(name)} = ${init.value};`);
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
