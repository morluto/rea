import {
  SHELLBAGS_INTERPRETATION_LIMITS,
  SHELLBAGS_LIMITS,
  type ShellbagRecord,
  type ShellbagsResult,
  shellbagRecordSchema,
} from "../domain/shellbags/shellbags.js";
import {
  parseMruListEx,
  parseShellItemList,
} from "./ShellbagParser.js";

interface HBin {
  readonly fileOffset: number;
  readonly relativeOffset: number;
  readonly size: number;
}

interface HiveKey {
  readonly cellOffset: number;
  readonly name: string;
  readonly subkeyOffsets: number[];
  readonly values: HiveValue[];
}

interface HiveValue {
  readonly name: string;
  readonly type: number;
  readonly dataOffset: number;
  readonly dataLength: number;
  readonly data: Uint8Array;
}

const readU16 = (bytes: Uint8Array, offset: number): number =>
  bytes.length >= offset + 2
    ? bytes[offset]! | (bytes[offset + 1]! << 8)
    : 0;

const readU32 = (bytes: Uint8Array, offset: number): number =>
  bytes.length >= offset + 4
    ? (
        bytes[offset]! |
        (bytes[offset + 1]! << 8) |
        (bytes[offset + 2]! << 16) |
        (bytes[offset + 3]! << 24)
      ) >>> 0
    : 0;

const asciiName = (
  bytes: Uint8Array,
  offset: number,
  length: number,
): string => {
  const slice = bytes.slice(offset, Math.min(bytes.length, offset + length));
  return new TextDecoder("ascii", { fatal: false }).decode(slice);
};

const utf16Name = (
  bytes: Uint8Array,
  offset: number,
  length: number,
): string => {
  const slice = bytes.slice(offset, Math.min(bytes.length, offset + length));
  return new TextDecoder("utf-16le", { fatal: false }).decode(slice);
};

const cappedHex = (bytes: Uint8Array, cap: number): string => {
  let hex = "";
  const length = Math.min(bytes.length, cap);
  for (let index = 0; index < length; index += 1)
    hex += bytes[index]!.toString(16).padStart(2, "0");
  return hex;
};

const hbinsFromBytes = (bytes: Uint8Array): HBin[] => {
  const hbins: HBin[] = [];
  let fileOffset = 0x1000;
  while (fileOffset + 0x20 <= bytes.length) {
    if (
      bytes[fileOffset] !== 0x68 ||
      bytes[fileOffset + 1] !== 0x62 ||
      bytes[fileOffset + 2] !== 0x69 ||
      bytes[fileOffset + 3] !== 0x6e
    )
      break;
    const relativeOffset = readU32(bytes, fileOffset + 4);
    const size = readU32(bytes, fileOffset + 8);
    if (size < 0x1000 || size > SHELLBAGS_LIMITS.maxHiveBytes)
      break;
    hbins.push({ fileOffset, relativeOffset, size });
    fileOffset += size;
  }
  return hbins;
};

const cellFileOffset = (
  hbins: readonly HBin[],
  relativeOffset: number,
): number | null => {
  for (const hbin of hbins) {
    if (
      relativeOffset >= hbin.relativeOffset &&
      relativeOffset < hbin.relativeOffset + hbin.size
    )
      return hbin.fileOffset + (relativeOffset - hbin.relativeOffset);
  }
  return null;
};

const isAllocatedCell = (
  bytes: Uint8Array,
  hbins: readonly HBin[],
  relativeOffset: number,
): boolean => {
  const offset = cellFileOffset(hbins, relativeOffset);
  if (offset === null || offset + 4 > bytes.length) return false;
  const size = readU32(bytes, offset) >>> 0;
  const signed = size & 0x80000000 ? 0 : 0;
  void signed;
  return (size & 0x80000000) === 0 || (size & 0x80000000) === 0x80000000;
};

const readVk = (
  bytes: Uint8Array,
  hbins: readonly HBin[],
  relativeOffset: number,
): HiveValue | null => {
  const offset = cellFileOffset(hbins, relativeOffset);
  if (offset === null || offset + 0x40 > bytes.length) return null;
  if (
    bytes[offset + 4] !== 0x76 ||
    bytes[offset + 5] !== 0x6b
  )
    return null;
  const nameLength = readU16(bytes, offset + 0x4);
  const dataLengthRaw = readU32(bytes, offset + 8);
  const inline = (dataLengthRaw & 0x80000000) !== 0;
  const dataLength = dataLengthRaw & 0x7fffffff;
  const dataOffset = readU32(bytes, offset + 12);
  const type = readU32(bytes, offset + 16);
  const name = inlineVkName(bytes, offset, nameLength);
  let data: Uint8Array;
  if (inline) {
    data = bytes.slice(offset + 12, offset + 16).slice(0, dataLength);
  } else {
    const dataCellOffset = cellFileOffset(hbins, dataOffset);
    if (dataCellOffset === null || dataCellOffset + 4 > bytes.length)
      data = new Uint8Array();
    else {
      const start = dataCellOffset + 4;
      data = bytes.slice(start, Math.min(bytes.length, start + dataLength));
    }
  }
  return {
    name,
    type,
    dataOffset,
    dataLength,
    data,
  };
};

const inlineVkName = (
  bytes: Uint8Array,
  offset: number,
  length: number,
): string => {
  if (length === 0) return "";
  const nameOffset = offset + 20;
  return readU16(bytes, offset + 20) === 0
    ? asciiName(bytes, nameOffset, length)
    : asciiName(bytes, nameOffset, length);
};

const subkeyOffsets = (
  bytes: Uint8Array,
  hbins: readonly HBin[],
  relativeOffset: number,
  countHint: number,
): number[] => {
  const offset = cellFileOffset(hbins, relativeOffset);
  if (offset === null || offset + 4 > bytes.length) return [];
  const count = readU16(bytes, offset + 2);
  const signature =
    asciiName(bytes, offset + 4, 2).toLowerCase();
  void countHint;
  if (signature === "lf" || signature === "lh") {
    const actual = Math.min(count, Math.floor((bytes.length - offset - 8) / 8));
    const result: number[] = [];
    for (let index = 0; index < actual; index += 1)
      result.push(readU32(bytes, offset + 12 + index * 8));
    return result;
  }
  if (signature === "li") {
    const actual = Math.min(count, Math.floor((bytes.length - offset - 8) / 4));
    const result: number[] = [];
    for (let index = 0; index < actual; index += 1)
      result.push(readU32(bytes, offset + 8 + index * 4));
    return result;
  }
  if (signature === "ri") {
    const actual = Math.min(count, Math.floor((bytes.length - offset - 8) / 4));
    const result: number[] = [];
    for (let index = 0; index < actual; index += 1) {
      const nested = readU32(bytes, offset + 8 + index * 4);
      result.push(...subkeyOffsets(bytes, hbins, nested, 100_000));
    }
    return result;
  }
  return [];
};

const readNk = (
  bytes: Uint8Array,
  hbins: readonly HBin[],
  relativeOffset: number,
): HiveKey | null => {
  const offset = cellFileOffset(hbins, relativeOffset);
  if (offset === null || offset + 0x50 > bytes.length) return null;
  if (
    bytes[offset + 4] !== 0x6e ||
    bytes[offset + 5] !== 0x6b
  )
    return null;
  const flags = readU16(bytes, offset + 0x2);
  const subkeyCount = readU32(bytes, offset + 0x14);
  const subkeyListOffset = readU32(bytes, offset + 0x20);
  const valueCount = readU16(bytes, offset + 0x24);
  const valueListOffset = readU32(bytes, offset + 0x28);
  const nameLength = readU16(bytes, offset + 0x48);
  const nameOffset = offset + 0x4c;
  const name =
    (flags & 0x20) !== 0
      ? asciiName(bytes, nameOffset, nameLength)
      : utf16Name(bytes, nameOffset, nameLength);

  const childOffsets = subkeyListOffset === 0xffffffff
    ? []
    : subkeyOffsets(bytes, hbins, subkeyListOffset, subkeyCount);
  const values: HiveValue[] = [];
  if (valueCount > 0 && valueListOffset !== 0xffffffff) {
    const listOffset = cellFileOffset(hbins, valueListOffset);
    if (listOffset !== null) {
      for (let index = 0; index < valueCount && index < 100_000; index += 1) {
        const vkOffset = readU32(bytes, listOffset + 8 + index * 4);
        const value = readVk(bytes, hbins, vkOffset);
        if (value !== null) values.push(value);
      }
    }
  }
  return {
    cellOffset: relativeOffset,
    name,
    subkeyOffsets: childOffsets,
    values,
  };
};

const keyRecord = (
  bytes: Uint8Array,
  hbins: readonly HBin[],
  relativeOffset: number,
  pathParts: readonly string[],
  depth: number,
  keyMap: Map<string, HiveKey>,
  valueMap: Map<string, readonly HiveValue[]>,
): void => {
  if (depth >= SHELLBAGS_LIMITS.maxBagMRUDepth) return;
  const key = readNk(bytes, hbins, relativeOffset);
  if (key === null) return;
  const parts = [...pathParts, key.name];
  const path = parts.join("\\");
  keyMap.set(path.toLowerCase(), key);
  valueMap.set(path.toLowerCase(), key.values);
  for (const childOffset of key.subkeyOffsets)
    keyRecord(bytes, hbins, childOffset, parts, depth + 1, keyMap, valueMap);
};

export const parseShellbagsHive = (
  bytes: Uint8Array,
  hivePath: string,
  hiveKind: "ntuser" | "usrclass" | "unknown",
  explicitUser?: string,
  attributedBy: "caller-supplied" | "profile-path-context" = "caller-supplied",
): ShellbagsResult => {
  const records: ShellbagRecord[] = [];
  const warningCounts = new Map<string, number>();
  const limitsHit: string[] = [];
  const missingRoots: string[] = [];
  let unknownItems = 0;
  let truncatedItems = 0;
  const userAttribution =
    explicitUser === undefined
      ? undefined
      : {
          user: explicitUser,
          attributedBy,
          note: "Attribution supplied by caller profile context; never inferred from filename.",
        };

  const addWarning = (warning: string): void => {
    warningCounts.set(warning, (warningCounts.get(warning) ?? 0) + 1);
  };

  if (bytes.length < 0x1000 ||
      bytes[0] !== 0x72 ||
      bytes[1] !== 0x65 ||
      bytes[2] !== 0x67 ||
      bytes[3] !== 0x66) {
    records.push({
      hivePath,
      rootKey:
        hiveKind === "ntuser"
          ? "Software\\Microsoft\\Windows\\Shell"
          : "Local Settings\\Software\\Microsoft\\Windows\\Shell",
      keyPath:
        hiveKind === "ntuser"
          ? "Software\\Microsoft\\Windows\\Shell"
          : "Local Settings\\Software\\Microsoft\\Windows\\Shell",
      valueName: "",
      itemType: "bagmru-node",
      warnings: ["MALFORMED_REGF_HIVE"],
    });
    addWarning("MALFORMED_REGF_HIVE");
  }

  const hbins = hbinsFromBytes(bytes);
  const keyMap = new Map<string, HiveKey>();
  const valueMap = new Map<string, readonly HiveValue[]>();
  if (bytes.length >= 0x1000 && hbins.length > 0) {
    const rootOffset = readU32(bytes, 0x24);
    keyRecord(bytes, hbins, rootOffset, [], 0, keyMap, valueMap);
  }

  const roots =
    hiveKind === "ntuser"
      ? ["Software\\Microsoft\\Windows\\Shell"]
      : hiveKind === "usrclass"
        ? ["Local Settings\\Software\\Microsoft\\Windows\\Shell"]
        : [
            "Software\\Microsoft\\Windows\\Shell",
            "Local Settings\\Software\\Microsoft\\Windows\\Shell",
          ];

  for (const root of roots) {
    const bagMruRoot = `${root}\\BagMRU`.toLowerCase();
    if (!keyMap.has(bagMruRoot)) {
      missingRoots.push(root);
      continue;
    }

    const bagMruKeys = [...keyMap.entries()].filter(
      ([path]) =>
        path === bagMruRoot ||
        path.startsWith(`${bagMruRoot}\\`),
    );
    for (const [lowerPath, key] of bagMruKeys) {
      if (records.length >= SHELLBAGS_LIMITS.maxRecords) {
        limitsHit.push("maxRecords");
        break;
      }
      const originalPath = lowerPath
        .split("\\")
        .map((part) => part)
        .join("\\");
      const parts = originalPath.split("\\");
      const keyPath = parts
        .map((part, index) =>
          index === 0 && hiveKind === "ntuser"
            ? "Software"
            : part,
        )
        .join("\\");
      const displayedKeyPath =
        lowerPath
          .replace(/^software\\/i, "Software\\")
          .replace(/\\microsoft\\/i, "\\Microsoft\\")
          .replace(/\\windows\\/i, "\\Windows\\")
          .replace(/\\shell\\/i, "\\Shell\\")
          .replace(/^local settings\\/i, "Local Settings\\");

      const mruValue = key.values.find(
        (value) => value.name.toLowerCase() === "mrulistex",
      );
      const nodeSlot = key.values.find(
        (value) => value.name.toLowerCase() === "nodeslot",
      );
      if (mruValue !== undefined) {
        const parsed = parseMruListEx(mruValue.data);
        parsed.warnings.forEach(addWarning);
        records.push({
          hivePath,
          rootKey: root,
          keyPath: displayedKeyPath,
          valueName: "MRUListEx",
          valueOffset: mruValue.dataOffset,
          ...(userAttribution === undefined ? {} : { userAttribution }),
          itemType: "mru-order",
          mruOrder: parsed.mruOrder,
          rawBytes: cappedHex(mruValue.data, SHELLBAGS_LIMITS.maxRawValueBytes),
          warnings: parsed.warnings,
        });
      } else {
        addWarning("mru-order-unavailable");
        records.push({
          hivePath,
          rootKey: root,
          keyPath: displayedKeyPath,
          valueName: "MRUListEx",
          itemType: "mru-order",
          ...(userAttribution === undefined ? {} : { userAttribution }),
          warnings: ["mru-order-unavailable"],
        });
      }
      if (nodeSlot !== undefined) {
        const slot = readU32(nodeSlot.data, 0);
        const slotRecord: ShellbagRecord = {
          hivePath,
          rootKey: root,
          keyPath: displayedKeyPath,
          valueName: "NodeSlot",
          valueOffset: nodeSlot.dataOffset,
          ...(userAttribution === undefined ? {} : { userAttribution }),
          itemType: "node-slot",
          nodeSlot: slot,
          bagsNodeSlotKey: `${root}\\Bags\\${String(slot)}`,
          rawBytes: cappedHex(nodeSlot.data, SHELLBAGS_LIMITS.maxRawValueBytes),
          warnings: [],
        };
        records.push(slotRecord);
      }

      for (const value of key.values) {
        if (!/^\d+$/.test(value.name)) continue;
        if (records.length >= SHELLBAGS_LIMITS.maxRecords) {
          limitsHit.push("maxRecords");
          break;
        }
        const provenance = {
          hivePath,
          rootKey: root,
          keyPath: displayedKeyPath,
          valueName: value.name,
          valueOffset: value.dataOffset,
          ...(explicitUser === undefined
            ? {}
            : {
                userAttribution: {
                  user: explicitUser,
                  attributedBy,
                  note: "Attribution supplied by caller profile context; never inferred from filename.",
                },
              }),
        };
        const parsed = parseShellItemList(value.data, provenance, {
          maxDecodedStringChars: SHELLBAGS_LIMITS.maxDecodedStringChars,
          maxRawValueBytes: SHELLBAGS_LIMITS.maxRawValueBytes,
          maxItemsPerValue: SHELLBAGS_LIMITS.maxItemsPerValue,
        });
        parsed.warnings.forEach(addWarning);
        unknownItems += parsed.unknownItems;
        truncatedItems += parsed.truncatedItems;
        const slotIndex = Number(value.name);
        for (const record of parsed.records) {
          const pathComponents = displayedKeyPath
            .slice(`${bagMruRoot}`.length)
            .replace(/^\\/u, "")
            .split("\\")
            .filter((part) => /^\d+$/.test(part) === false || part.length > 0);
          records.push(
            shellbagRecordSchema.parse({
              ...record,
              ...(Number.isFinite(slotIndex)
                ? {
                    mruPosition:
                      mruValue === undefined
                        ? undefined
                        : parseMruListEx(mruValue.data).mruOrder.indexOf(slotIndex) >= 0
                          ? parseMruListEx(mruValue.data).mruOrder.indexOf(slotIndex)
                          : undefined,
                  }
                : {}),
              ...(pathComponents.length === 0
                ? {}
                : { pathComponents }),
            }),
          );
        }
      }
    }

    const bagsRoot = `${root}\\Bags`.toLowerCase();
    for (const [lowerPath, key] of [...keyMap.entries()].filter(
      ([path]) => path === bagsRoot || path.startsWith(`${bagsRoot}\\`),
    )) {
      if (records.length >= SHELLBAGS_LIMITS.maxRecords) {
        limitsHit.push("maxRecords");
        break;
      }
      const displayedKeyPath = lowerPath
        .replace(/^software\\/i, "Software\\")
        .replace(/\\microsoft\\/i, "\\Microsoft\\")
        .replace(/\\windows\\/i, "\\Windows\\")
        .replace(/\\shell\\/i, "\\Shell\\")
        .replace(/^local settings\\/i, "Local Settings\\");
      for (const value of key.values) {
        records.push({
          hivePath,
          rootKey: root,
          keyPath: displayedKeyPath,
          valueName: value.name,
          valueOffset: value.dataOffset,
          ...(userAttribution === undefined ? {} : { userAttribution }),
          itemType: "bags-view-settings",
          rawBytes: cappedHex(value.data, SHELLBAGS_LIMITS.maxRawValueBytes),
          warnings:
            value.data.length > SHELLBAGS_LIMITS.maxRawValueBytes
              ? ["RAW_VALUE_TRUNCATED"]
              : [],
        });
      }
    }
  }

  for (const warning of limitsHit) addWarning(`LIMIT_REACHED:${warning}`);

  return {
    artifact: {
      path: hivePath,
      sha256: "",
      bytes: bytes.length,
    },
    hiveKind,
    interpretationLimits: [...SHELLBAGS_INTERPRETATION_LIMITS],
    limits: { ...SHELLBAGS_LIMITS },
    records,
    parseDiagnostics: {
      warningCounts: Object.fromEntries(warningCounts),
      limitsHit,
      unknownItems,
      truncatedItems,
      missingShellbagRoots: missingRoots,
    },
  };
};
