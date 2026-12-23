import type { ScriptExpressions } from "./swfScriptExpressions.js";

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
