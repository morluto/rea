import type { JsonValue } from "../jsonValue.js";
import type { DesktopTaskCheckInput } from "./appTask.js";
import type { AddedContext } from "./appTaskDraftAdded.js";
import { changeNoise } from "./appTaskDraftNoise.js";
import { draftValues, oneEnd, type DraftValue } from "./appTaskDraftValues.js";
import { diffNamedMembers } from "./stateChanges.js";
import {
  entryWithoutView,
  zipArrayLeavesOut,
  zipEntryAt,
  zipLeavesOutAt,
  zipView,
} from "./zipView.js";
import { isRecord } from "../../kernel/isRecord.js";

const readableEntry = (view: JsonValue | null, pointer: string) => {
  const entry = zipEntryAt(view, pointer);
  return typeof entry === "object" &&
    entryWithoutView(entry) === undefined &&
    (entry.format === "json" ||
      entry.format === "keyfile" ||
      entry.format === "xml")
    ? entry
    : undefined;
};

export const completeJsonEntry = (view: JsonValue, list: string) =>
  readableEntry(view, list)?.format === "json" &&
  !zipArrayLeavesOut(view, list);

export const checkEntryFormat = (
  view: JsonValue | null,
  check: DesktopTaskCheckInput,
): DesktopTaskCheckInput => {
  if (!("pointer" in check)) return check;
  const entry = readableEntry(view, check.pointer);
  if (
    entry === undefined ||
    (check.kind !== "value_absent" && entry.format !== "json")
  )
    return check;
  const pointer = check.pointer.replace(
    /^\/entries\/\[[^/]+\](?=\/view(?:\/|$))/u,
    (selector) => `${selector}[format=${String(entry.format)}]`,
  );
  return { ...check, pointer };
};

const checkRoot = (
  view: JsonValue | null,
  pointer: string,
): string | undefined => {
  const entry = readableEntry(view, pointer);
  const [entryPointer] = /^\/entries\/[^/]+/u.exec(pointer) ?? [];
  if (entry === undefined || entryPointer === undefined) return undefined;
  const inner = pointer.slice(entryPointer.length).split("/").slice(1);
  const root = entry.format === "xml" ? ["view", "root"] : ["view"];
  const prefix = (short: readonly string[], long: readonly string[]) =>
    short.length <= long.length &&
    short.every((part, index) => long[index] === part);
  if (prefix(inner, root)) return `${entryPointer}/${root.join("/")}`;
  return prefix(root, inner) ? pointer : undefined;
};

export interface CheckTree {
  readonly root: (
    view: JsonValue | null,
    pointer: string,
  ) => string | undefined;
  readonly xml: (view: JsonValue | null, pointer: string) => boolean;
  readonly leavesOut: (view: JsonValue | null, pointer: string) => boolean;
  readonly arrayLeavesOut: (view: JsonValue | null, array: string) => boolean;
  readonly listed: (view: JsonValue | null, pointer: string) => boolean;
  readonly empty: JsonValue | null;
}

export const ARCHIVE: CheckTree = {
  root: checkRoot,
  xml: (view, pointer) => readableEntry(view, pointer)?.format === "xml",
  leavesOut: zipLeavesOutAt,
  arrayLeavesOut: zipArrayLeavesOut,
  listed: (view, pointer) =>
    /^\/entries\/[^/]+$/u.test(pointer) ||
    checkRoot(view, pointer) !== undefined,
  empty: zipView([], 0),
};

const truncatedXml = (view: JsonValue | null) =>
  isRecord(view) && view.truncated === true;

const inXmlRoot = (pointer: string) =>
  pointer === "/root" || pointer.startsWith("/root/");

export const XML_FILE: CheckTree = {
  root: (_view, pointer) => (inXmlRoot(pointer) ? pointer : undefined),
  xml: () => true,
  leavesOut: truncatedXml,
  arrayLeavesOut: truncatedXml,
  listed: (_view, pointer) => inXmlRoot(pointer),
  empty: null,
};

export const valueFormat = (
  tree: CheckTree,
  view: JsonValue | null,
  pointer: string,
) =>
  tree === ARCHIVE && /^\/entries\/[^/]+$/u.test(pointer)
    ? ("archive" as const)
    : tree.xml(view, pointer)
      ? ("xml" as const)
      : ("json" as const);

export const referenceRoots = (
  tree: CheckTree,
  view: JsonValue | null,
): JsonValue[] => {
  if (tree !== ARCHIVE) return view === null ? [] : [view];
  if (!isRecord(view) || !Array.isArray(view.entries)) return [];
  return view.entries.flatMap((entry) =>
    isRecord(entry) &&
    entry.format === "xml" &&
    entry.view !== undefined &&
    entry.view !== null
      ? [entry.view]
      : [],
  );
};

export const presenceValues = (
  ends: AddedContext["ends"],
  tree: CheckTree,
  created: boolean,
): { readonly values: DraftValue[]; readonly cut: boolean } => {
  const from = created
    ? { baseline: tree.empty, final: ends.final }
    : { baseline: ends.baseline, final: tree.empty };
  const change = oneEnd(
    diffNamedMembers(
      from.baseline,
      from.final,
      tree === ARCHIVE ? "zip" : "xml",
    ),
    created,
  );
  return draftValues(change, {
    ends: from,
    listed: tree.listed,
    noise: changeNoise(change, from, (view, pointer) =>
      valueFormat(tree, view, pointer),
    ),
    format: (view, pointer) => valueFormat(tree, view, pointer),
    referenceRoots: (view) => referenceRoots(tree, view),
  });
};
