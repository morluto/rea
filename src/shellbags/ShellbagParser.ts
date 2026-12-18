import {
  SHELLBAGS_INTERPRETATION_LIMITS,
  SHELLBAGS_LIMITS,
  type ShellbagRecord,
  type ShellbagsResult,
} from "../domain/shellbags/shellbags.js";

export interface ShellItemParseOptions {
  readonly maxDecodedStringChars?: number;
  readonly maxRawValueBytes?: number;
  readonly maxItemsPerValue?: number;
}

export interface ShellItemParseResult {
  readonly records: ShellbagRecord[];
  readonly warnings: string[];
  readonly unknownItems: number;
  readonly truncatedItems: number;
  readonly mruOrder?: number[];
}

const hexBytes = (
  bytes: Uint8Array,
  offset: number,
  length: number,
  cap: number,
): string => {
  const bounded = Math.max(0, Math.min(length, bytes.length - offset, cap));
  let hex = "";
  for (let index = 0; index < bounded; index += 1)
    hex += bytes[offset + index]!.toString(16).padStart(2, "0");
  return hex;
};

const readUtf16Le = (
  bytes: Uint8Array,
  offset: number,
  maxChars: number,
): { value: string; consumed: number; truncated: boolean } => {
  const codeUnits: number[] = [];
  let index = offset;
  let truncated = false;
  while (index + 1 < bytes.length) {
    const unit = bytes[index]! | (bytes[index + 1]! << 8);
    index += 2;
    if (unit === 0) break;
    if (codeUnits.length < maxChars) codeUnits.push(unit);
    else truncated = true;
  }
  let value = "";
  try {
    value = new TextDecoder("utf-16le", { fatal: false }).decode(
      Uint16Array.from(codeUnits).buffer,
    );
  } catch {
    value = "";
  }
  return { value, consumed: index - offset, truncated };
};

const readAnsi = (
  bytes: Uint8Array,
  offset: number,
  maxChars: number,
): { value: string; consumed: number; truncated: boolean } => {
  const start = offset;
  while (offset < bytes.length && bytes[offset] !== 0) offset += 1;
  const rawLength = offset - start;
  const capped = bytes.slice(start, start + Math.min(rawLength, maxChars));
  let value = "";
  try {
    value = new TextDecoder("windows-1252", { fatal: false }).decode(capped);
  } catch {
    value = new TextDecoder("ascii", { fatal: false }).decode(capped);
  }
  return {
    value,
    consumed: offset - start + (offset < bytes.length ? 1 : 0),
    truncated: rawLength > maxChars,
  };
};

export const decodeFatDateTime = (
  dateWord: number,
  timeWord: number,
  sourceOffset: number,
  field: "modified" | "created" | "accessed",
): {
  kind: "fat-datetime";
  field: "modified" | "created" | "accessed";
  value: string;
  sourceOffset: number;
  confidence: "high";
  note: string;
} | null => {
  if (dateWord === 0 && timeWord === 0) return null;
  const year = (dateWord >> 9) + 1980;
  const month = (dateWord >> 5) & 0xf;
  const day = dateWord & 0x1f;
  const hour = timeWord >> 11;
  const minute = (timeWord >> 5) & 0x3f;
  const second = 2 * (timeWord & 0x1f);
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  if (hour > 23 || minute > 59 || second > 59) return null;
  const value = new Date(
    Date.UTC(year, month - 1, day, hour, minute, second),
  ).toISOString();
  return {
    kind: "fat-datetime",
    field,
    value,
    sourceOffset,
    confidence: "high",
    note:
      "FAT timestamp with 2-second resolution and local-time semantics; stored by the Shell, not a filesystem access log.",
  };
};

const guidFromBytes = (bytes: Uint8Array, offset: number): string | null => {
  if (offset + 16 > bytes.length) return null;
  const hex = (start: number, end: number) =>
    Array.from(bytes.slice(start, end))
      .reverse()
      .map((byte) => byte.toString(16).padStart(2, "0"))
      .join("");
  const data1 = hex(offset, offset + 4);
  const data2 = hex(offset + 4, offset + 6);
  const data3 = hex(offset + 6, offset + 8);
  const data4 = Array.from(bytes.slice(offset + 8, offset + 10))
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
  const data5 = Array.from(bytes.slice(offset + 10, offset + 16))
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
  return `\u007b${data1}-${data2}-${data3}-${data4}-${data5}\u007d`.toUpperCase();
};

const KNOWN_ROOT_GUIDS: Readonly<Record<string, string>> = {
  "{20D04FE0-3AEA-1069-A2D8-08002B30309D}": "My Computer",
};

export const parseShellItemList = (
  value: Uint8Array,
  provenance: Omit<
    ShellbagRecord,
    "itemType" | "warnings"
  >,
  options: ShellItemParseOptions = {},
): ShellItemParseResult => {
  const maxChars =
    options.maxDecodedStringChars ?? SHELLBAGS_LIMITS.maxDecodedStringChars;
  const maxRaw =
    options.maxRawValueBytes ?? SHELLBAGS_LIMITS.maxRawValueBytes;
  const maxItems =
    options.maxItemsPerValue ?? SHELLBAGS_LIMITS.maxItemsPerValue;
  const records: ShellbagRecord[] = [];
  const warnings: string[] = [];
  let unknownItems = 0;
  let truncatedItems = 0;
  let cursor = 0;
  let parsedItems = 0;

  while (cursor + 2 <= value.length) {
    if (parsedItems >= maxItems) {
      warnings.push(`LIMIT_REACHED:maxItemsPerValue=${String(maxItems)}`);
      break;
    }
    const itemSize = value[cursor]! | (value[cursor + 1]! << 8);
    if (itemSize === 0) break;
    if (itemSize < 3) {
      warnings.push("TRUNCATED_SHELL_ITEM");
      truncatedItems += 1;
      records.push({
        ...provenance,
        itemType: "shell-item",
        shellItemKind: "unknown",
        rawBytes: hexBytes(value, cursor, value.length - cursor, maxRaw),
        warnings: ["TRUNCATED_SHELL_ITEM"],
      });
      break;
    }
    if (cursor + itemSize > value.length) {
      warnings.push("TRUNCATED_SHELL_ITEM");
      truncatedItems += 1;
      records.push({
        ...provenance,
        itemType: "shell-item",
        shellItemKind: "unknown",
        rawBytes: hexBytes(value, cursor, value.length - cursor, maxRaw),
        warnings: ["TRUNCATED_SHELL_ITEM"],
      });
      break;
    }

    const item = value.slice(cursor, cursor + itemSize);
    const typeByte = item[2]!;
    const itemWarnings: string[] = [];
    let kind:
      | "root-folder"
      | "volume"
      | "filesystem-ansi"
      | "filesystem-unicode"
      | "network"
      | "control-panel"
      | "history"
      | "property-view"
      | "other"
      | "unknown" = "unknown";
    let decodedName: string | undefined;
    const timestamps: NonNullable<ShellbagRecord["embeddedTimestamps"]> = [];

    if (typeByte === 0x1f || typeByte === 0x2f) {
      kind = typeByte === 0x1f ? "root-folder" : "volume";
      const guid = guidFromBytes(item, 4);
      if (guid === null) {
        itemWarnings.push("TRUNCATED_SHELL_ITEM");
      } else if (KNOWN_ROOT_GUIDS[guid] !== undefined) {
        decodedName = KNOWN_ROOT_GUIDS[guid];
      } else {
        decodedName = guid;
        itemWarnings.push("UNMAPPED_SHELL_FOLDER_GUID");
      }
    } else if (typeByte >= 0x30 && typeByte <= 0x3f) {
      const unicode = typeByte >= 0x34;
      kind = unicode ? "filesystem-unicode" : "filesystem-ansi";
      if (item.length >= 12) {
        const modifiedDate = item.length >= 10
          ? item[8]! | (item[9]! << 8)
          : 0;
        const modifiedTime = item.length >= 12
          ? item[10]! | (item[11]! << 8)
          : 0;
        const timestamp = decodeFatDateTime(
          modifiedDate,
          modifiedTime,
          cursor + 8,
          "modified",
        );
        if (timestamp !== null) timestamps.push(timestamp);
        const inline = unicode
          ? readUtf16Le(item, 12, maxChars)
          : readAnsi(item, 12, maxChars);
        decodedName = inline.value;
        if (inline.truncated)
          itemWarnings.push("DECODED_STRING_TRUNCATED");

        const inlineEnd = 12 + inline.consumed;
        let extensionOffset = inlineEnd;
        if (extensionOffset + 8 <= item.length) {
          const blockSize = item[extensionOffset]! | (item[extensionOffset + 1]! << 8);
          const version =
            item[extensionOffset + 2]! |
            (item[extensionOffset + 3]! << 8) |
            (item[extensionOffset + 4]! << 16) |
            (item[extensionOffset + 5]! << 24);
          const signature =
            item[extensionOffset + 6]! |
            (item[extensionOffset + 7]! << 8);
          if (signature !== 0xbeef) {
            itemWarnings.push("EXTENSION_BLOCK_SIGNATURE_MISMATCH");
          } else if (version === 0xbeef0003 || version === 0xbeef0004) {
            if (blockSize < 8 || extensionOffset + blockSize > item.length) {
              itemWarnings.push("TRUNCATED_SHELL_ITEM");
            } else {
              const createdOffset = extensionOffset + 10;
              const accessedOffset = extensionOffset + 14;
              if (createdOffset + 4 <= item.length) {
                const createdDate =
                  item[createdOffset]! | (item[createdOffset + 1]! << 8);
                const createdTime =
                  item[createdOffset + 2]! |
                  (item[createdOffset + 3]! << 8);
                const created = decodeFatDateTime(
                  createdDate,
                  createdTime,
                  cursor + createdOffset,
                  "created",
                );
                if (created !== null) timestamps.push(created);
              }
              if (accessedOffset + 4 <= item.length) {
                const accessedDate =
                  item[accessedOffset]! |
                  (item[accessedOffset + 1]! << 8);
                const accessedTime =
                  item[accessedOffset + 2]! |
                  (item[accessedOffset + 3]! << 8);
                const accessed = decodeFatDateTime(
                  accessedDate,
                  accessedTime,
                  cursor + accessedOffset,
                  "accessed",
                );
                if (accessed !== null) timestamps.push(accessed);
              }
              const longNameOffset =
                extensionOffset + (version === 0xbeef0003 ? 20 : 20);
              if (longNameOffset < item.length) {
                const longName =
                  version === 0xbeef0003
                    ? readAnsi(item, longNameOffset, maxChars)
                    : readUtf16Le(item, longNameOffset, maxChars);
                if (longName.value.length > 0) decodedName = longName.value;
                if (longName.truncated)
                  itemWarnings.push("DECODED_STRING_TRUNCATED");
              }
            }
          }
        }
      }
    } else if (typeByte >= 0x40 && typeByte <= 0x4f) {
      kind = "network";
      const decoded = readAnsi(item, 3, maxChars);
      decodedName = decoded.value;
      if (decoded.truncated)
        itemWarnings.push("DECODED_STRING_TRUNCATED");
    } else if (typeByte >= 0x50 && typeByte <= 0x5f) {
      kind = "control-panel";
      const guid = guidFromBytes(item, 4);
      if (guid !== null) decodedName = guid;
      else itemWarnings.push("TRUNCATED_SHELL_ITEM");
    } else if (typeByte >= 0x60 && typeByte <= 0x9f) {
      if (typeByte <= 0x6f) kind = "history";
      else if (typeByte <= 0x7f) kind = "property-view";
      else kind = "other";
      itemWarnings.push("FORMAT_DEPENDENT_SHELL_ITEM");
    } else {
      kind = "unknown";
      unknownItems += 1;
      itemWarnings.push("UNKNOWN_SHELL_ITEM_TYPE");
    }

    if (timestamps.length === 0 && modifiedTimestampNotSet(item)) {
      itemWarnings.push("FAT_TIMESTAMP_NOT_SET");
    }

    records.push({
      ...provenance,
      itemType: "shell-item",
      shellItemKind: kind,
      shellItemTypeByte: typeByte,
      ...(decodedName === undefined ? {} : { decodedName }),
      ...(timestamps.length === 0 ? {} : { embeddedTimestamps: timestamps }),
      rawBytes: hexBytes(item, 0, item.length, maxRaw),
      warnings: itemWarnings,
    });
    cursor += itemSize;
    parsedItems += 1;
  }

  return {
    records,
    warnings,
    unknownItems,
    truncatedItems,
  };
};

const modifiedTimestampNotSet = (item: Uint8Array): boolean =>
  item.length >= 12 &&
  (item[8]! | (item[9]! << 8)) === 0 &&
  (item[10]! | (item[11]! << 8)) === 0;

export const parseMruListEx = (
  value: Uint8Array,
): { mruOrder: number[]; warnings: string[] } => {
  const order: number[] = [];
  const warnings: string[] = [];
  if (value.length === 0) {
    warnings.push("MRU_LIST_EMPTY");
    return { mruOrder: order, warnings };
  }
  for (let offset = 0; offset + 4 <= value.length; offset += 4) {
    const slot =
      value[offset]! |
      (value[offset + 1]! << 8) |
      (value[offset + 2]! << 16) |
      (value[offset + 3]! << 24);
    if (slot === 0xffffffff) break;
    if (slot >>> 31 !== 0) {
      warnings.push("MALFORMED_MRU_SLOT");
      break;
    }
    order.push(slot);
  }
  if (value.length % 4 !== 0)
    warnings.push("TRUNCATED_MRU_LIST");
  return { mruOrder: order, warnings };
};

export const shellbagInterpretationLimits = (): readonly string[] =>
  SHELLBAGS_INTERPRETATION_LIMITS;
