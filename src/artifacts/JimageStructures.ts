import type { FileHandle } from "node:fs/promises";
import { setImmediate } from "node:timers/promises";

import type { JimageReaderLimits } from "../domain/artifactReaderLimits.js";
import { BinaryReader } from "../domain/binaryContainer.js";
import { Budget } from "../domain/budget.js";
import { decodeJvmModifiedUtf8 } from "../domain/java/jvmModifiedUtf8.js";
import {
  isJimageTreeRecord,
  jimageByteOrder,
  JIMAGE_HEADER_BYTES,
  JIMAGE_LOCATION_ATTRIBUTES,
  JIMAGE_MAJOR_VERSION,
  JIMAGE_TREE_ROOT_NAMES,
  type JimageByteOrder,
} from "../domain/jimageFormat.js";
import {
  artifactReaderLimitFailure,
  assertArtifactReadActive,
  malformedArtifactFor,
  truncatedArtifactFor,
  unsupportedArtifact,
} from "../resources/index.js";
import { readArtifactFileBytes } from "./ArtifactFileRange.js";

const FORMAT = "jimage";
const KNOWN_ATTRIBUTES = Math.max(...Object.values(JIMAGE_LOCATION_ATTRIBUTES));

export const jimageFormatFailure = malformedArtifactFor(FORMAT, FORMAT);
const jimageTruncatedFailure = truncatedArtifactFor(FORMAT, FORMAT);

export interface JimageHeader {
  readonly byteOrder: JimageByteOrder;
  readonly majorVersion: number;
  readonly minorVersion: number;
  readonly flags: number;
  readonly resourceCount: number;
  readonly tableLength: number;
  readonly locationsBytes: number;
  readonly stringsBytes: number;
  readonly indexBytes: number;
}

interface JimageExtent {
  readonly offset: number;
  readonly size: number;
}

export interface JimageResource {
  readonly path: string;
  readonly offset: number;
  readonly storedSize: number;
  readonly size: number;
  readonly compressed: boolean;
}

export interface JimageIndex {
  readonly resources: readonly JimageResource[];
  readonly modules: readonly string[];
  readonly treeRecords: number;
  readonly unknownAttributes: number;
  readonly extents: readonly JimageExtent[];
  readonly treeRoot: readonly number[];
  readonly stringAt: (offset: number) => string;
}

export const readJimageHeader = async (
  handle: FileHandle,
  fileSize: number,
  signal?: AbortSignal,
): Promise<JimageHeader> => {
  const prefix = await readArtifactFileBytes(
    FORMAT,
    handle,
    0,
    Math.min(fileSize, JIMAGE_HEADER_BYTES),
    fileSize,
    signal,
  );
  const byteOrder = jimageByteOrder(prefix);
  if (byteOrder === undefined) throw jimageFormatFailure("no jimage magic");
  if (prefix.length < JIMAGE_HEADER_BYTES)
    throw jimageTruncatedFailure("the header is cut short", {
      offset: 0,
      field: "header",
      availableBytes: prefix.length,
      requiredBytes: JIMAGE_HEADER_BYTES,
    });
  const reader = new BinaryReader(prefix, byteOrder === "little", FORMAT);
  const version = reader.u32(4);
  const majorVersion = version >>> 16;
  const minorVersion = version & 0xffff;
  if (majorVersion !== JIMAGE_MAJOR_VERSION)
    throw unsupportedArtifact(
      FORMAT,
      `jimage version ${String(majorVersion)}.${String(minorVersion)} is not supported; REA reads major version ${String(JIMAGE_MAJOR_VERSION)}`,
    );
  const tableLength = reader.u32(16);
  const locationsBytes = reader.u32(20);
  const stringsBytes = reader.u32(24);
  const indexBytes =
    JIMAGE_HEADER_BYTES + tableLength * 8 + locationsBytes + stringsBytes;
  if (indexBytes > fileSize)
    throw jimageTruncatedFailure("the declared index exceeds the file", {
      offset: 0,
      field: "index",
      availableBytes: fileSize,
      requiredBytes: indexBytes,
    });
  return {
    byteOrder,
    majorVersion,
    minorVersion,
    flags: reader.u32(8),
    resourceCount: reader.u32(12),
    tableLength,
    locationsBytes,
    stringsBytes,
    indexBytes,
  };
};

const locationAttributes = (
  locations: Buffer,
  start: number,
): readonly number[] => {
  const attributes: number[] = [];
  for (let cursor = start; ;) {
    const lead = locations[cursor];
    if (lead === undefined)
      throw jimageFormatFailure("a location has no end marker");
    if (lead <= 7) return attributes;
    const kind = lead >>> 3;
    const end = cursor + (lead & 7) + 2;
    if (end > locations.length)
      throw jimageFormatFailure("a location attribute exceeds its table");
    if (attributes[kind] !== undefined)
      throw jimageFormatFailure("a location repeats an attribute");
    let value = 0;
    for (cursor++; cursor < end; cursor++)
      value = value * 256 + locations[cursor]!;
    if (!Number.isSafeInteger(value))
      throw jimageFormatFailure("a location attribute is too large");
    attributes[kind] = value;
  }
};

const stringTable = (
  strings: Buffer,
  charge: (bytes: number) => void,
): ((offset: number) => string) => {
  const decoded = new Map<number, string>();
  return (offset) => {
    const known = decoded.get(offset);
    if (known !== undefined) return known;
    const end = offset > strings.length ? -1 : strings.indexOf(0, offset);
    if (end < 0)
      throw jimageFormatFailure(
        `the string at ${String(offset)} is outside its table or unterminated`,
      );
    charge(64 + (end - offset) * 2);
    const text = decodeJvmModifiedUtf8(strings.subarray(offset, end));
    if (text === null)
      throw jimageFormatFailure(
        `the string at ${String(offset)} is not valid modified UTF-8`,
      );
    decoded.set(offset, text);
    return text;
  };
};

const compareText = (left: string, right: string): number =>
  left < right ? -1 : left > right ? 1 : 0;

interface JimageRecord {
  readonly module: string;
  readonly name: string;
  readonly offset: number;
  readonly storedSize: number;
  readonly size: number;
  readonly compressed: boolean;
}

const locationRecord = (
  attributes: readonly number[],
  stringAt: (offset: number) => string,
  contentStart: number,
): JimageRecord => {
  const at = JIMAGE_LOCATION_ATTRIBUTES;
  const value = (attribute: number): number => attributes[attribute] ?? 0;
  const text = (attribute: number): string => {
    const offset = attributes[attribute];
    return offset === undefined ? "" : stringAt(offset);
  };
  const parent = text(at.parent);
  const extension = text(at.extension);
  const compressed = value(at.storedSize) !== 0;
  return {
    module: text(at.module),
    name:
      (parent === "" ? "" : `${parent}/`) +
      text(at.base) +
      (extension === "" ? "" : `.${extension}`),
    offset: contentStart + value(at.offset),
    storedSize: value(compressed ? at.storedSize : at.size),
    size: value(at.size),
    compressed,
  };
};

const resourcePath = ({ module, name }: JimageRecord): string => {
  const path = (module === "" ? name : `${module}/${name}`).replace(/^\//u, "");
  if (path === "") throw jimageFormatFailure("a resource has no name");
  return path;
};

export const readJimageIndex = async (
  handle: FileHandle,
  fileSize: number,
  header: JimageHeader,
  {
    limits,
    signal,
  }: {
    readonly limits: JimageReaderLimits;
    readonly signal: AbortSignal | undefined;
  },
): Promise<JimageIndex> => {
  if (header.indexBytes > limits.index_bytes)
    throw artifactReaderLimitFailure(
      "artifact_limits.jimage.index_bytes",
      limits.index_bytes,
      "bytes",
      header.indexBytes,
    );
  const budget = new Budget(limits.directory_bytes);
  const exhausted = (): Error =>
    artifactReaderLimitFailure(
      "artifact_limits.jimage.directory_bytes",
      limits.directory_bytes,
      "bytes",
    );
  const charge = (bytes: number): void => budget.charge(bytes, exhausted);
  charge(header.indexBytes);
  const index = await readArtifactFileBytes(
    FORMAT,
    handle,
    0,
    header.indexBytes,
    fileSize,
    signal,
  );
  const reader = new BinaryReader(index, header.byteOrder === "little", FORMAT);
  const slots = JIMAGE_HEADER_BYTES + header.tableLength * 4;
  const locationsStart = slots + header.tableLength * 4;
  const stringsStart = locationsStart + header.locationsBytes;
  const locations = index.subarray(locationsStart, stringsStart);
  const stringAt = stringTable(index.subarray(stringsStart), charge);
  const resources: JimageResource[] = [];
  const modules = new Set<string>();
  const extents: JimageExtent[] = [];
  const treeRoots = new Map<string, number>();
  let treeRecords = 0;
  let unknownAttributes = 0;
  for (let slot = 0; slot < header.tableLength; slot++) {
    if (slot % 256 === 0) await setImmediate();
    assertArtifactReadActive(signal);
    const locationOffset = reader.u32(slots + slot * 4);
    const attributes = locationAttributes(locations, locationOffset);
    if (attributes.length === 0) continue;
    const record = locationRecord(attributes, stringAt, header.indexBytes);
    const { module, name, offset, storedSize } = record;
    charge(512 + (module.length + name.length) * 24);
    if (attributes.length > KNOWN_ATTRIBUTES + 1) unknownAttributes++;
    if (offset + storedSize > fileSize)
      throw jimageTruncatedFailure(
        `the content of ${JSON.stringify(name)} exceeds the file`,
        {
          offset,
          field: "resource",
          availableBytes: Math.max(0, fileSize - offset),
          requiredBytes: storedSize,
        },
      );
    extents.push({ offset, size: storedSize });
    if (isJimageTreeRecord(module, name)) {
      treeRecords++;
      if (module === "") treeRoots.set(name, locationOffset);
      continue;
    }
    if (module !== "") modules.add(module);
    resources.push({
      path: resourcePath(record),
      offset,
      storedSize,
      size: record.size,
      compressed: record.compressed,
    });
  }
  resources.sort(
    (left, right) =>
      left.offset - right.offset || compareText(left.path, right.path),
  );
  return {
    resources,
    modules: [...modules].sort(compareText),
    treeRecords,
    unknownAttributes,
    extents,
    treeRoot: JIMAGE_TREE_ROOT_NAMES.flatMap(
      (name) => treeRoots.get(name) ?? [],
    ),
    stringAt,
  };
};
