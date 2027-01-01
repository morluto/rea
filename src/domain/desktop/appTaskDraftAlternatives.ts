import {
  escapeJsonPointerToken,
  unescapeJsonPointerToken,
} from "../jsonPointer.js";
import type { JsonValue } from "../jsonValue.js";
import { isStamp } from "./appTaskDraftNoise.js";
import {
  attributeTier,
  isIdentifyingAttribute,
  isPlaceholder,
  isSaveNumberedId,
} from "./attributeRank.js";
import { isXmlElement, resolvePointer } from "./viewPointer.js";
import { selectorOf, spellCondition } from "./viewSelector.js";

const MAX_ALTERNATIVES = 3;

export const alternativePointers = (
  view: JsonValue | null,
  pointer: string,
): string[] => {
  const segments = pointer.split("/");
  for (let index = segments.length - 1; index >= 2; index -= 1) {
    const conditions =
      segments[index - 1] === "children"
        ? selectorOf(unescapeJsonPointerToken(segments[index] ?? ""))
        : undefined;
    if (conditions === undefined) continue;
    const tagOnly = conditions.every(({ prefix }) => prefix === "");
    const list = resolvePointer(
      view,
      segments.slice(0, index).join("/"),
      "xml",
    );
    const element = resolvePointer(
      view,
      segments.slice(0, index + 1).join("/"),
      "xml",
    );
    if (!Array.isArray(list) || !isXmlElement(element)) {
      if (tagOnly) continue;
      return [];
    }
    const used = new Set(
      conditions.flatMap(({ prefix, key }) => (prefix === "@" ? [key] : [])),
    );
    const reads =
      segments[index + 1] === "attributes" && index + 3 === segments.length
        ? unescapeJsonPointerToken(segments[index + 2] ?? "")
        : undefined;
    const alone = (key: string, value: string) =>
      list.filter(
        (item) =>
          isXmlElement(item) &&
          item.name === element.name &&
          item.attributes[key] === value,
      ).length === 1;
    const found = Object.entries(element.attributes)
      .flatMap(([key, value]) =>
        typeof value === "string" &&
        (isIdentifyingAttribute(key) || attributeTier(key, value) === 0) &&
        !used.has(key) &&
        key !== reads &&
        !/[=[\]]/u.test(key) &&
        !value.includes("][") &&
        value.trim() !== "" &&
        !isStamp(value) &&
        !isPlaceholder(value) &&
        !isSaveNumberedId(key, value) &&
        alone(key, value)
          ? [
              [
                ...segments.slice(0, index),
                escapeJsonPointerToken(
                  `[name=${element.name}]${spellCondition({ prefix: "@", key, value })}`,
                ),
                ...segments.slice(index + 1),
              ].join("/"),
            ]
          : [],
      )
      // generation-cap: alternative selectors offered for a check
      .slice(0, MAX_ALTERNATIVES);
    if (found.length > 0 || !tagOnly) return found;
  }
  return [];
};
