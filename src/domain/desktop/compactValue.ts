import { ellipsisExcerpt } from "../excerpt.js";
import type { JsonValue } from "../jsonValue.js";
import { isXmlElement } from "./viewPointer.js";
import { isRecord } from "../../kernel/isRecord.js";

export const attributesOf = (element: Record<string, JsonValue>) => {
  const { attributes } = element;
  return isRecord(attributes) ? attributes : {};
};

const xmlCharacter = (char: string, attribute: boolean): string => {
  if (char === "&") return "&amp;";
  if (char === "<") return "&lt;";
  if (char === "\r") return "&#13;";
  if (!attribute) return char === ">" ? "&gt;" : char;
  if (char === '"') return "&quot;";
  if (char === "\n") return "&#10;";
  if (char === "\t") return "&#9;";
  return char;
};

export const previewWriter = (max: number) => {
  const parts: string[] = [];
  let length = 0;
  const push = (text: string): boolean => {
    const kept = text.slice(0, Math.max(0, max + 1 - length));
    parts.push(kept);
    length += kept.length;
    return length <= max;
  };
  const escaped = (text: string, attribute = false): boolean => {
    for (const char of text)
      if (!push(xmlCharacter(char, attribute))) return false;
    return true;
  };
  const jsonString = (text: string): boolean => {
    if (!push('"')) return false;
    for (const character of text)
      if (!push(JSON.stringify(character).slice(1, -1))) return false;
    return push('"');
  };
  const startTag = (
    element: Record<string, JsonValue> & { name: string },
  ): boolean => {
    if (!push("<") || !push(element.name)) return false;
    const attributes = attributesOf(element);
    for (const key in attributes) {
      if (!Object.hasOwn(attributes, key)) continue;
      if (
        !push(" ") ||
        !push(key) ||
        !push('="') ||
        !escaped(String(attributes[key]), true) ||
        !push('"')
      )
        return false;
    }
    return true;
  };
  return {
    push,
    escaped,
    jsonString,
    startTag,
    result: () => ellipsisExcerpt(parts.join(""), max),
  };
};

const isArchiveEntry = (value: JsonValue): value is Record<string, JsonValue> =>
  isRecord(value) && "sha256" in value && "view" in value && "name" in value;

export const compactValue = (
  value: JsonValue | undefined,
  max: number,
  format: "json" | "xml" | "archive",
): JsonValue => {
  if (value === undefined) return null;
  if (typeof value === "string") return ellipsisExcerpt(value, max);
  if (value === null || typeof value !== "object") return value;
  const { push, escaped, jsonString, startTag, result } = previewWriter(max);
  const write = (node: JsonValue): boolean => {
    if (format === "xml" && isXmlElement(node)) {
      if (!startTag(node)) return false;
      if (node.children.length === 0) return push("/>");
      return (
        push(">") &&
        node.children.every((child) =>
          typeof child === "string" ? escaped(child) : write(child),
        ) &&
        push("</") &&
        push(node.name) &&
        push(">")
      );
    }
    if (format === "archive" && isArchiveEntry(node))
      return write({
        ...(node.name === undefined ? {} : { name: node.name }),
        format: node.format ?? null,
        size: node.size ?? null,
      });
    if (Array.isArray(node))
      return (
        push("[") &&
        node.every(
          (item, index) => (index === 0 || push(",")) && write(item),
        ) &&
        push("]")
      );
    if (isRecord(node)) {
      if (!push("{")) return false;
      let first = true;
      for (const key in node) {
        if (!Object.hasOwn(node, key)) continue;
        if (
          (!first && !push(",")) ||
          !jsonString(key) ||
          !push(":") ||
          !write(node[key] ?? null)
        )
          return false;
        first = false;
      }
      return push("}");
    }
    return typeof node === "string"
      ? jsonString(node)
      : push(JSON.stringify(node));
  };
  write(value);
  return result();
};
