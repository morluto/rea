import type { AbcPools, LookupKey } from "./swfAbc.js";
import type { AbcCursor } from "./swfAbcCursor.js";
import { type ScriptExpressions, ScriptStop } from "./swfScriptExpressions.js";

export const attributeLabel = (
  source: ScriptExpressions,
  id: number,
  name: string,
) => `AVM2.attribute(${id}, ${source.string(name).text})`;

export const lookupLabel = (
  source: ScriptExpressions,
  notation: string,
  id: number,
  key: LookupKey,
) => {
  if (typeof key === "string") return `${id}, ${source.string(key).text}`;
  if ("privateIndex" in key)
    return `${notation}.privateName(${id}, ${key.privateIndex}, ${source.string(key.name).text})`;
  return `${notation}.qname(${id}, ${source.string(key.namespace).text}, ${source.string(key.name).text})`;
};

export const namedDescendants = (
  source: ScriptExpressions,
  pools: AbcPools,
  notation: string,
  id: number,
) => {
  let key = pools.lookupKeys?.get(id);
  if (key === undefined) {
    const name = pools.names[id];
    if (!name || name.includes(".") || pools.builtinNames?.has(id))
      throw new ScriptStop("unsupported", source.offset);
    key = name;
  }
  const receiver = source.pop().text;
  const label = lookupLabel(source, notation, id, key);
  return `${notation}.getdescendants(${receiver}, ${label})`;
};

type IntegerPush = 0x24 | 0x25 | 0x2d | 0x2e;
export const isIntegerPush = (op: number | undefined): op is IntegerPush =>
  op === 0x24 || op === 0x25 || op === 0x2d || op === 0x2e;

export const integerValue = (
  op: IntegerPush,
  input: AbcCursor,
  pools: AbcPools,
) => {
  switch (op) {
    case 0x24:
      return (input.byte() << 24) >> 24;
    case 0x25:
      return input.signedShort();
    case 0x2d:
      return input.index(pools.integers, false);
    case 0x2e:
      return input.index(pools.unsigned, false);
  }
};

export const integerLiteral = (
  op: IntegerPush,
  input: AbcCursor,
  pools: AbcPools,
) => ({
  value: String(integerValue(op, input, pools)),
  type: op === 0x2e ? "uint" : "int",
});

export const numberLiteral = (n: number) =>
  Object.is(n, -0) ? "-0" : String(n);

export const doubleLiteral = (input: AbcCursor, pools: AbcPools) =>
  numberLiteral(input.index(pools.doubles, false));

export const numberOperations = new Map<number, string>([
  [0xa0, "+"],
  [0xa1, "-"],
  [0xa2, "*"],
  [0xa3, "/"],
  [0xa4, "%"],
]);

export const integerOperations = new Map<number, string>([
  [0xc5, "add_i"],
  [0xc6, "subtract_i"],
  [0xc7, "multiply_i"],
]);

export const operationCall = (
  name: string,
  left: string,
  right: string,
  lexical: (text: string) => string,
) => `${lexical("AVM2")}.${name}(${left}, ${right})`;

export const coerce = (
  source: ScriptExpressions,
  type: string,
  lexical: (text: string) => string,
) => {
  const operand = source.pop();
  if (type !== "String" && type !== "Object") {
    source.push(`${lexical("AVM2")}.coerce(${operand.text}, ${lexical(type)})`);
  } else if (operand.known === "null" || operand.known === "undefined") {
    source.push("null", "null");
  } else if (operand.known === "string") {
    source.stack.push(operand);
  } else {
    const operation = type === "String" ? "coerce_s" : "coerce_o";
    source.push(`${lexical("AVM2")}.${operation}(${operand.text})`);
  }
};
