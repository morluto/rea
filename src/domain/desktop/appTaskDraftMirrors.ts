import { appendToMapList } from "../appendToMapList.js";
import type { JsonValue } from "../jsonValue.js";
import { isNameLikeKey } from "./attributeRank.js";
import type { DesktopStateDifference } from "./stateChanges.js";
import {
  elementText,
  isXmlElement,
  lastSelectorOf,
  resolvePointer,
} from "./viewPointer.js";
import { zipEntryAt } from "./zipView.js";

interface Ends {
  readonly baseline: JsonValue | null;
  readonly final: JsonValue | null;
}

const documentAt = (view: JsonValue | null, pointer: string) => {
  const entry = zipEntryAt(view, pointer);
  return typeof entry === "object" ? entry : view;
};

const NO_SHOWN_TEXTS: ReadonlySet<string> = new Set();

const shownTextsOf = (
  record: JsonValue | undefined,
  cache: WeakMap<object, ReadonlySet<string>>,
): ReadonlySet<string> => {
  if (!isXmlElement(record)) return NO_SHOWN_TEXTS;
  let shown = cache.get(record);
  if (shown === undefined) {
    shown = new Set(
      record.children.map((field) =>
        isXmlElement(field) ? elementText(field).trim() : "",
      ),
    );
    cache.set(record, shown);
  }
  return shown;
};

export const mirrorsOf = (
  change: Pick<DesktopStateDifference, "changed">,
  ends: Ends,
) => {
  const shownByRecord = new WeakMap<object, ReadonlySet<string>>();
  const keys = new Map<
    string,
    { pointer: string; key: string; document: ReturnType<typeof documentAt> }[]
  >();
  const texts = change.changed.flatMap((pointer) => {
    const [before, after] = [ends.baseline, ends.final].map((view) =>
      resolvePointer(view, pointer, "xml"),
    );
    const element = pointer.replace(/\/children\/\d+$/u, "");
    if (
      element === pointer ||
      typeof before !== "string" ||
      typeof after !== "string"
    )
      return [];
    const document = documentAt(ends.final, pointer);
    const alike = JSON.stringify([before, after]);
    const key = lastSelectorOf(element).find(
      ({ prefix, key }) => prefix === "@" && isNameLikeKey(key),
    )?.value;
    if (key !== undefined)
      appendToMapList(keys, alike, { pointer, key, document });
    return [{ pointer, element, alike, document }];
  });
  const mirrored = new Set(
    texts.flatMap((mirror) => {
      const sources = keys
        .get(mirror.alike)
        ?.filter(({ document }) => document === mirror.document);
      const record = sources?.some(({ pointer }) => pointer !== mirror.pointer)
        ? resolvePointer(
            ends.final,
            mirror.element.replace(/\/children\/[^/]+$/u, ""),
            "xml",
          )
        : undefined;
      const shown = shownTextsOf(record, shownByRecord);
      return (sources ?? []).some(
        ({ pointer, key }) =>
          pointer !== mirror.pointer &&
          shown.has(key) &&
          sameRecord(mirror.element, pointer),
      )
        ? [mirror.pointer]
        : [];
    }),
  );
  return (pointer: string) => mirrored.has(pointer);
};

const isRecordId = (key: string) =>
  /^(?:[^:]*:)?(?:id|uid|uuid|guid|xid)$/iu.test(key);

const stepTag = (token: string) => /\[name=([^\][]+)/u.exec(token)?.[1];

const sameRecord = (left: string, right: string) => {
  const first = left.split("/");
  const second = right.split("/");
  let index = 0;
  while (
    index < first.length &&
    index < second.length &&
    first[index] === second[index]
  )
    index += 1;
  if (index >= first.length || index >= second.length) return true;
  if (first[index - 1] !== "children") return true;
  const leftTag = stepTag(first[index] ?? "");
  const rightTag = stepTag(second[index] ?? "");
  return (
    leftTag === undefined || rightTag === undefined || leftTag !== rightTag
  );
};

export const isIdReference = (element: JsonValue | undefined): boolean => {
  if (!isXmlElement(element)) return false;
  const [key, ...more] = Object.keys(element.attributes);
  return (
    key !== undefined &&
    more.length === 0 &&
    isRecordId(key) &&
    element.children.every(
      (child) => typeof child === "string" && child.trim() === "",
    )
  );
};

export const idReferencesOf = (
  change: Pick<DesktopStateDifference, "added">,
  ends: Ends,
) => {
  const added = change.added.flatMap((pointer) => {
    const element = resolvePointer(ends.final, pointer, "xml");
    return isXmlElement(element)
      ? [{ pointer, element, document: documentAt(ends.final, pointer) }]
      : [];
  });
  // Index only identifier attributes requested by references. Equal IDs in
  // different archive documents must never resolve to one another.
  const records = new Map<
    ReturnType<typeof documentAt>,
    Map<string, Set<unknown>>
  >();
  for (const { element, document } of added) {
    if (!isIdReference(element)) continue;
    const key = Object.keys(element.attributes)[0]!;
    const fields = records.get(document) ?? new Map<string, Set<unknown>>();
    if (!fields.has(key)) fields.set(key, new Set());
    records.set(document, fields);
  }
  for (const { element, document } of added) {
    const fields = records.get(document);
    if (fields === undefined || isIdReference(element)) continue;
    for (const [key, value] of Object.entries(element.attributes))
      fields.get(key)?.add(value);
  }
  const mirrors = new Set<string>();
  for (const { pointer, element, document } of added) {
    if (!isIdReference(element)) continue;
    const key = Object.keys(element.attributes)[0]!;
    if (records.get(document)?.get(key)?.has(element.attributes[key]))
      mirrors.add(pointer);
  }
  return (pointer: string) => {
    if (mirrors.has(pointer)) return true;
    for (
      let at = pointer.indexOf("/");
      at >= 0;
      at = pointer.indexOf("/", at + 1)
    )
      if (mirrors.has(pointer.slice(0, at))) return true;
    return false;
  };
};
