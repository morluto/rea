import type { JsonValue } from "../jsonValue.js";
import { err, ok, type Result } from "../result.js";
import {
  detectStateFormat,
  isTextualFormat,
  textualView,
  type DesktopStateFormat,
} from "./stateFormats.js";
import { lastSelectorOf, locatePointer } from "./viewPointer.js";

import {
  DESKTOP_VIEW_DEFAULTS,
  desktopViewByteDisplay,
  type DesktopViewPolicy,
} from "./desktopViewPolicy.js";
import { isRecord } from "../../kernel/isRecord.js";
import { sha256Hex } from "../../kernel/sha256Hex.js";

export const UNREADABLE_ZIP = "not a readable zip archive";
export const DAMAGED_ZIP_ENTRY = "its compressed data is damaged";

export interface ZipEntryHeader {
  readonly name: string;
  readonly size: number;
  readonly compressedSize: number;
  readonly method: number;
  readonly encrypted: boolean;
}

export const zipEntryRefusal = (
  header: ZipEntryHeader,
  spent: number,
  policy: DesktopViewPolicy = DESKTOP_VIEW_DEFAULTS,
): string | undefined => {
  if (header.encrypted) return "encrypted, so it is not read";
  if (header.method !== 0 && header.method !== 8)
    return `compressed with method ${String(header.method)}, which the view does not read`;
  if (header.size > policy.zip_entry_bytes)
    return `larger than the ${desktopViewByteDisplay(policy.zip_entry_bytes)} an entry's view reads`;
  if (header.size > policy.zip_ratio * header.compressedSize)
    return `expands more than ${String(policy.zip_ratio)} times, so it is not read`;
  if (spent + header.size > policy.zip_bytes)
    return `past the ${desktopViewByteDisplay(policy.zip_bytes)} read from one archive`;
  return undefined;
};

export const unreadZipEntry = (
  header: ZipEntryHeader,
  error: string,
): JsonValue => ({
  name: header.name,
  size: header.size,
  sha256: null,
  format: null,
  view: null,
  view_error: error,
});

const entryView = (
  format: DesktopStateFormat,
  bytes: Uint8Array,
  policy: DesktopViewPolicy,
): Result<JsonValue, string> => {
  if (isTextualFormat(format)) return textualView(format, bytes, policy);
  switch (format) {
    case "sqlite":
      return err("a SQLite database inside an archive is not read");
    case "dconf":
      return err("a dconf database inside an archive is not read");
    case "zip":
      return err("an archive inside an archive is not read");
    case "binary":
      return ok(null);
  }
};

export const zipEntry = (
  header: ZipEntryHeader,
  bytes: Uint8Array,
  policy: DesktopViewPolicy = DESKTOP_VIEW_DEFAULTS,
): JsonValue => {
  const format = detectStateFormat(header.name, bytes, policy);
  const read = entryView(format, bytes, policy);
  return {
    name: header.name,
    size: header.size,
    sha256: sha256Hex(bytes),
    format,
    view: read.ok ? read.value : null,
    view_error: read.ok ? null : read.error,
  };
};

export const zipView = (
  entries: readonly JsonValue[],
  count: number,
): JsonValue => ({
  entries: [...entries],
  entry_count: count,
  truncated: count > entries.length,
});

const viewIsCut = (view: JsonValue | undefined): boolean =>
  isRecord(view) && view.truncated === true;

const entryLeavesOut = (entry: JsonValue): boolean =>
  isRecord(entry) &&
  (typeof entry.view_error === "string" ||
    ((entry.format === "text" || entry.format === "xml") &&
      viewIsCut(entry.view)));

export const zipLeavesOut = (view: JsonValue | null): boolean =>
  isRecord(view) &&
  (view.truncated === true ||
    (Array.isArray(view.entries) && view.entries.some(entryLeavesOut)));

export const zipEntryAt = (
  view: JsonValue | null,
  pointer: string,
): Record<string, JsonValue> | "none" | undefined => {
  const [first, second] = pointer.slice(1).split("/");
  if (first !== "entries" || second === undefined) return undefined;
  const entry = locatePointer(view, `/entries/${second}`, "zip");
  if (entry.kind !== "value") return "none";
  return isRecord(entry.value) ? entry.value : undefined;
};

export const zipEntryFormatAt = (
  view: JsonValue | null,
  pointer: string,
): string | undefined => {
  const entry = zipEntryAt(view, pointer);
  return typeof entry === "object" && typeof entry.format === "string"
    ? entry.format
    : undefined;
};

export const entryWithoutView = (
  entry: Record<string, JsonValue>,
): string | undefined => {
  if (typeof entry.view_error === "string")
    return `has no view: ${entry.view_error}`;
  if (entry.format === "binary") return "is binary and has no view";
  return typeof entry.format === "string" && isTextualFormat(entry.format)
    ? undefined
    : "has no view";
};

const byNameAndFormat = (segment: string) => {
  const conditions = lastSelectorOf(segment);
  return (
    conditions.length === 2 &&
    conditions.some(({ prefix, key }) => prefix === "" && key === "name") &&
    conditions.some(({ prefix, key }) => prefix === "" && key === "format")
  );
};

export const viewlessEntryAt = (
  view: JsonValue | null,
  pointer: string,
):
  | { readonly name: string; readonly reason: string; readonly unread: boolean }
  | undefined => {
  const entry = zipEntryAt(view, pointer);
  const [, , segment, field] = pointer.split("/", 4);
  if (typeof entry !== "object" || field !== "view") return undefined;
  const ambiguous =
    byNameAndFormat(segment ?? "") &&
    isRecord(view) &&
    Array.isArray(view.entries) &&
    view.entries.some(
      (other) =>
        other !== entry && isRecord(other) && other.name === entry.name,
    );
  const reason = ambiguous
    ? "has a duplicate name in the archive"
    : entryWithoutView(entry);
  return reason === undefined
    ? undefined
    : {
        name: typeof entry.name === "string" ? entry.name : "",
        reason,
        unread: typeof entry.view_error === "string",
      };
};

export const zipLeavesOutAt = (
  view: JsonValue | null,
  pointer: string,
): boolean => {
  const entry = zipEntryAt(view, pointer);
  if (entry === undefined) return zipLeavesOut(view);
  return entry === "none" ? viewIsCut(view) : entryLeavesOut(entry);
};

export const zipArrayLeavesOut = (
  view: JsonValue | null,
  array: string,
): boolean =>
  array === "/entries" ? viewIsCut(view) : zipLeavesOutAt(view, array);
