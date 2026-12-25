import type { AbcPools, LookupKey } from "./swfAbc.js";
import type { AbcCursor } from "./swfAbcCursor.js";
import type { ScriptExpressions } from "./swfScriptExpressions.js";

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

type IntegerPush = 0x24 | 0x25 | 0x2d | 0x2e;
export const isIntegerPush = (op: number | undefined): op is IntegerPush =>
  op === 0x24 || op === 0x25 || op === 0x2d || op === 0x2e;

export const integerLiteral = (
  op: IntegerPush,
  input: AbcCursor,
  pools: AbcPools,
) => {
  switch (op) {
    case 0x24:
      return { value: String((input.byte() << 24) >> 24), type: "int" };
    case 0x25:
      return { value: String((input.uint() << 16) >> 16), type: "int" };
    case 0x2d:
      return { value: String(input.index(pools.integers, false)), type: "int" };
    case 0x2e:
      return {
        value: String(input.index(pools.unsigned, false)),
        type: "uint",
      };
  }
};

export const doubleLiteral = (input: AbcCursor, pools: AbcPools) => {
  const n = input.index(pools.doubles, false);
  return Object.is(n, -0) ? "-0" : String(n);
};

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
