import { jsonPointerTokens } from "../jsonPointer.js";
import type { JsonValue } from "../jsonValue.js";
import { isRecord } from "../../kernel/isRecord.js";

type JsonObject = { [key: string]: JsonValue };

export const counterPath = (counter: string): string[] =>
  counter.startsWith("/") ? jsonPointerTokens(counter) : [counter];

export const counterAt = (
  body: JsonValue,
  counter: string,
): JsonValue | undefined =>
  counterPath(counter).reduce<JsonValue | undefined>(
    (value, name) =>
      isRecord(value) && Object.hasOwn(value, name) ? value[name] : undefined,
    body,
  );

export const withCounter = (
  body: JsonValue,
  counter: string,
  value: JsonValue,
): JsonValue => {
  const set = (node: JsonValue, path: readonly string[]): JsonValue => {
    const [name, ...rest] = path;
    if (name === undefined) return value;
    if (!isRecord(node) || !Object.hasOwn(node, name)) return node;
    return { ...node, [name]: set(node[name]!, rest) };
  };
  return set(body, counterPath(counter));
};
