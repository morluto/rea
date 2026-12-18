import { groupByNonNullKey } from "../appendToMapList.js";
import { slashPrefixes } from "../../kernel/slashPrefixes.js";
import { escapeJsonPointerToken } from "../jsonPointer.js";
import type { JsonValue } from "../jsonValue.js";
import type { DesktopTaskCheckInput } from "./appTask.js";
import {
  attributeKeyOf,
  isStamp,
  type NoiseReason,
} from "./appTaskDraftNoise.js";
import { isIdentifyingAttribute, isNameLikeKey } from "./attributeRank.js";
import type { DesktopStateDifference } from "./stateChanges.js";
import {
  elementText,
  isXmlElement,
  lastSelectorOf,
  resolvePointer,
  xmlParentPointer,
} from "./viewPointer.js";

const MAX_CLIMB = 3;
const isFormattingAttribute = (key: string) =>
  /(?:font(?:name|size|family)?|face|features|colou?r|weight|size|family|style)$/iu.test(
    key.split(":").at(-1) ?? key,
  );

const isNamedRecord = (node: JsonValue, key: string) =>
  isXmlElement(node) &&
  Object.keys(node.attributes).some(
    (other) =>
      other !== key && (isIdentifyingAttribute(other) || isNameLikeKey(other)),
  );

const runsOf = (element: JsonValue, key: string) => {
  let runs = 0;
  const pending: { node: JsonValue; inside: boolean }[] = [
    { node: element, inside: false },
  ];
  for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
    const { node, inside } = next;
    if (!isXmlElement(node)) continue;
    const holds = typeof node.attributes[key] === "string";
    if (holds && (inside || node === element || isNamedRecord(node, key)))
      return undefined;
    runs += holds ? 1 : 0;
    for (const child of node.children)
      pending.push({ node: child, inside: inside || holds });
  }
  return runs;
};

export interface AttributeTextContext {
  readonly file: string;
  readonly ends: {
    readonly baseline: JsonValue | null;
    readonly final: JsonValue | null;
  };
  readonly named: (pointer: string) => boolean;
  readonly chars: number;
}

export const attributeTextCheck = (
  context: AttributeTextContext,
  owner: string,
  key: string,
):
  | { readonly element: string; readonly check: DesktopTaskCheckInput }
  | undefined => {
  const { ends } = context;
  const element = [ends.final, ends.baseline]
    .map((view) => resolvePointer(view, owner, "xml"))
    .find(isXmlElement);
  const value = element?.attributes[key];
  if (
    isIdentifyingAttribute(key) ||
    isFormattingAttribute(key) ||
    typeof value !== "string" ||
    !/\p{L}/u.test(value) ||
    isStamp(value)
  )
    return undefined;
  let ancestor = xmlParentPointer(owner);
  for (let climbed = 1; ancestor !== undefined; climbed += 1) {
    if (lastSelectorOf(ancestor).some(({ prefix }) => prefix === "@")) break;
    if (climbed === MAX_CLIMB) return undefined;
    ancestor = xmlParentPointer(ancestor);
  }
  if (ancestor === undefined || xmlParentPointer(ancestor) === undefined)
    return undefined;
  const beforeElement = resolvePointer(ends.baseline, ancestor, "xml");
  const afterElement = resolvePointer(ends.final, ancestor, "xml");
  if (!isXmlElement(beforeElement) || !isXmlElement(afterElement))
    return undefined;
  const after = elementText(afterElement, key);
  const beforeRuns = runsOf(beforeElement, key);
  const afterRuns = runsOf(afterElement, key);
  return beforeRuns !== undefined &&
    afterRuns !== undefined &&
    (beforeRuns > 1 || afterRuns > 1 || /\s/u.test(after)) &&
    elementText(beforeElement).trim() === "" &&
    elementText(afterElement).trim() === "" &&
    context.named(ancestor) &&
    after !== elementText(beforeElement, key) &&
    after.length <= context.chars
    ? {
        element: ancestor,
        check: {
          kind: "text_equals",
          file: context.file,
          pointer: ancestor,
          value: after,
          text_attribute: key,
        },
      }
    : undefined;
};

export const textAttributes = (
  change: Pick<DesktopStateDifference, "added" | "changed" | "removed">,
  ends: AttributeTextContext["ends"],
  noise: (pointer: string) => NoiseReason | undefined,
) => {
  const own = (view: JsonValue | null, pointer: string) => {
    const element = resolvePointer(view, pointer, "xml");
    return isXmlElement(element)
      ? Object.keys(element.attributes).map((key) => ({ owner: pointer, key }))
      : [];
  };
  return [
    ...change.changed.flatMap((pointer) => {
      const key = attributeKeyOf(pointer);
      return key === undefined
        ? []
        : [{ owner: pointer.split("/").slice(0, -2).join("/"), key }];
    }),
    ...change.added.flatMap((pointer) => own(ends.final, pointer)),
    ...change.removed.flatMap((pointer) => own(ends.baseline, pointer)),
  ].filter(
    ({ owner, key }) =>
      noise(`${owner}/attributes/${escapeJsonPointerToken(key)}`) === undefined,
  );
};

export const readsText = (
  checked: readonly { readonly element: string; readonly key: string }[],
) => {
  if (checked.length === 0)
    return (_pointer: string, _view: JsonValue | null) => false;
  const byElement = groupByNonNullKey(checked, (entry) => entry.element);
  return (pointer: string, view: JsonValue | null): boolean => {
    let attribute: string | null | undefined;
    let runAttributes: Readonly<Record<string, JsonValue>> | null | undefined;
    for (const prefix of slashPrefixes(pointer)) {
      const entries = byElement.get(prefix);
      if (entries === undefined) continue;
      if (attribute === undefined) attribute = attributeKeyOf(pointer) ?? null;
      for (const { key } of entries) {
        if (attribute === key) return true;
        if (runAttributes === undefined) {
          const run = resolvePointer(view, pointer, "xml");
          runAttributes = isXmlElement(run) ? run.attributes : null;
        }
        if (typeof runAttributes?.[key] === "string") return true;
      }
    }
    return false;
  };
};
