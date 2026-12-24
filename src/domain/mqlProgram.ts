import type {
  MqlProgramEntryMetadata,
  MqlProgramMetadata,
} from "./formatMetadata/mqlProgramMetadata.js";
import { BinaryReader } from "./binaryContainer.js";
import {
  malformedInput,
  ParseFailureError,
  truncatedInput,
  unrecognizedInput,
} from "./parseFailure.js";

/**
 * MetaTrader compiled MQL programs: MetaTrader 4 `.ex4` (magic `EX-`) and
 * MetaTrader 5 `.ex5` (magic `EX5`). Both share one header and resource table
 * layout. Only the plaintext header and resource table are read. The layout
 * was established from 28 `.ex4` programs (build value 2421) and 170 `.ex5`
 * programs (builds 3802, 3808 and 6275) with matching sources; MetaQuotes
 * does not publish it. All integers are little-endian.
 *
 * - `0x00` the three-byte magic, then the program type byte.
 * - `0x06` u16 build value.
 * - `0x14` u32 resource count, `0x18` u32 resource table offset, `0x1C` u32
 *   resource section size (table plus payloads, ending at end of file).
 * - `0xA8` and `0x1A8`: 256-byte UTF-16LE `copyright` and `link` slots;
 *   `0x2A8`: 64-byte UTF-16LE `version` slot.
 * - `0x2E8` onward: an opaque body. `0x20..0x2F` and `0x78..0xA7` are opaque
 *   too and are not reported.
 */
export const MQL_PROGRAM_FORMAT = "mql-program";
export const MQL_PROGRAM_HEADER_BYTES = 0x2e8;
export const MQL_PROGRAM_RESOURCE_RECORD_BYTES = 0x9c;
export const MQL_PROGRAM_MAX_RESOURCES = 65_536;
export const MQL_PROGRAM_RESOURCES_LIMIT = "mql_program_resources";

type Container = MqlProgramMetadata["container"];
type ProgramType = Exclude<MqlProgramMetadata["program_type"], "unknown">;

const MAGICS: Readonly<Record<Container, readonly number[]>> = {
  ex4: [0x45, 0x58, 0x2d],
  ex5: [0x45, 0x58, 0x35],
};
const PROGRAM_TYPES: Readonly<
  Record<Container, Readonly<Record<number, ProgramType>>>
> = {
  ex4: { 1: "script", 2: "expert", 3: "library", 4: "indicator" },
  ex5: { 1: "script", 2: "expert", 4: "indicator" },
};
const PROPERTY_SLOTS = {
  copyright: { offset: 0xa8, bytes: 0x100 },
  link: { offset: 0x1a8, bytes: 0x100 },
  version: { offset: 0x2a8, bytes: 0x40 },
} as const;
const RECORD_NAME_OFFSET = 0x1c;
const RECORD_NAME_BYTES =
  MQL_PROGRAM_RESOURCE_RECORD_BYTES - RECORD_NAME_OFFSET;
const UNKNOWN_FIELDS: readonly (readonly [offset: number, width: 2 | 4])[] = [
  [0x04, 2],
  [0x08, 4],
  [0x0c, 2],
  [0x0e, 2],
  [0x10, 4],
  ...Array.from(
    { length: (0x78 - 0x30) / 4 },
    (_, index) => [0x30 + index * 4, 4] as const,
  ),
];

export const mqlProgramContainer = (
  prefix: Uint8Array,
): Container | undefined =>
  (Object.keys(MAGICS) as Container[]).find((container) =>
    MAGICS[container].every((byte, index) => prefix[index] === byte),
  );

const MQL_PROGRAM_MAGIC_BYTES = Math.min(
  ...Object.values(MAGICS).map((magic) => magic.length),
);

export const endsInsideMqlProgramMagic = (
  bytes: Uint8Array,
  fileSize: number,
): boolean =>
  bytes.length > 0 &&
  bytes.length === fileSize &&
  bytes.length < MQL_PROGRAM_MAGIC_BYTES &&
  (Object.keys(MAGICS) as Container[]).some((container) =>
    MAGICS[container].every(
      (byte, index) => index >= bytes.length || bytes[index] === byte,
    ),
  );

export const hasMqlProgramMagic = (
  prefix: Uint8Array,
  fileSize: number,
): boolean =>
  mqlProgramContainer(prefix) !== undefined ||
  endsInsideMqlProgramMagic(prefix, fileSize);

export interface MqlProgramHeader {
  readonly container: Container;
  readonly programTypeCode: number;
  readonly build: number;
  readonly properties: MqlProgramMetadata["properties"];
  readonly resourceCount: number;
  readonly resourceTableOffset: number;
  readonly resourceSectionBytes: number;
  readonly unknownFields: MqlProgramMetadata["unknown_header_fields"];
}

const reader = (bytes: Uint8Array): BinaryReader =>
  BinaryReader.fromView(bytes, true, MQL_PROGRAM_FORMAT);

const STRICT_UTF16LE = new TextDecoder("utf-16le", {
  fatal: true,
  ignoreBOM: true,
});

const utf16Text = (bytes: Uint8Array): string | null => {
  const data = reader(bytes);
  let units = 0;
  while (units * 2 + 1 < bytes.length && data.u16(units * 2) !== 0) units += 1;
  if (units === 0) return "";
  try {
    return STRICT_UTF16LE.decode(bytes.subarray(0, units * 2));
  } catch {
    return null;
  }
};

const propertySlot = (
  header: Uint8Array,
  { offset, bytes }: { readonly offset: number; readonly bytes: number },
): MqlProgramMetadata["properties"]["copyright"] => {
  const text = utf16Text(header.subarray(offset, offset + bytes));
  if (text === "") return { offset, state: "empty", text: null };
  return text === null
    ? { offset, state: "malformed", text: null }
    : { offset, state: "declared", text };
};

/**
 * Decode the fixed header from the file's first
 * {@link MQL_PROGRAM_HEADER_BYTES}.
 * @throws ParseFailureError when the bytes are not EX4 or EX5 or end early.
 */
export const parseMqlProgramHeader = (
  bytes: Uint8Array,
  fileSize: number,
): MqlProgramHeader => {
  const container = mqlProgramContainer(bytes);
  if (container === undefined) {
    if (endsInsideMqlProgramMagic(bytes, fileSize))
      throw truncatedInput(
        MQL_PROGRAM_FORMAT,
        `EX4 or EX5 header needs ${String(MQL_PROGRAM_HEADER_BYTES)} bytes; the file has ${String(fileSize)}.`,
        {
          offset: 0,
          field: "header",
          extent: {
            availableBytes: fileSize,
            requiredBytes: MQL_PROGRAM_HEADER_BYTES,
          },
        },
      );
    throw unrecognizedInput(MQL_PROGRAM_FORMAT, "EX4 or EX5 magic is absent.", {
      offset: 0,
      field: "magic",
    });
  }
  if (
    fileSize < MQL_PROGRAM_HEADER_BYTES ||
    bytes.length < MQL_PROGRAM_HEADER_BYTES
  )
    throw truncatedInput(
      MQL_PROGRAM_FORMAT,
      `${container.toUpperCase()} header needs ${String(MQL_PROGRAM_HEADER_BYTES)} bytes; the file has ${String(fileSize)}.`,
      {
        offset: 0,
        field: "header",
        extent: {
          availableBytes: fileSize,
          requiredBytes: MQL_PROGRAM_HEADER_BYTES,
        },
      },
    );
  const data = reader(bytes);
  const unknownFields = UNKNOWN_FIELDS.flatMap(([offset, width]) => {
    const value = width === 2 ? data.u16(offset) : data.u32(offset);
    return value === 0 ? [] : [{ offset, width, value }];
  });
  return {
    container,
    programTypeCode: data.u8(3),
    build: data.u16(0x06),
    properties: {
      copyright: propertySlot(bytes, PROPERTY_SLOTS.copyright),
      link: propertySlot(bytes, PROPERTY_SLOTS.link),
      version: propertySlot(bytes, PROPERTY_SLOTS.version),
    },
    resourceCount: data.u32(0x14),
    resourceTableOffset: data.u32(0x18),
    resourceSectionBytes: data.u32(0x1c),
    unknownFields,
  };
};

/**
 * The resource table's file range, or undefined when the program declares no
 * resources.
 * @throws ParseFailureError when the declared table does not fit the file or
 * exceeds {@link MQL_PROGRAM_MAX_RESOURCES}.
 */
export const mqlProgramResourceTableRange = (
  header: MqlProgramHeader,
  fileSize: number,
): { readonly offset: number; readonly length: number } | undefined => {
  const { resourceCount: count, resourceTableOffset: offset } = header;
  const label = header.container.toUpperCase();
  if (count === 0) return undefined;
  if (count > MQL_PROGRAM_MAX_RESOURCES)
    throw new ParseFailureError({
      kind: "limit",
      format: MQL_PROGRAM_FORMAT,
      detail: `${label} declares ${String(count)} resources, above the ${String(MQL_PROGRAM_MAX_RESOURCES)}-record allowance. This release has no runtime override.`,
      offset: 0x14,
      field: "resource_count",
      limit: {
        name: MQL_PROGRAM_RESOURCES_LIMIT,
        maximum: MQL_PROGRAM_MAX_RESOURCES,
        required: count,
      },
    });
  const length = count * MQL_PROGRAM_RESOURCE_RECORD_BYTES;
  if (offset < MQL_PROGRAM_HEADER_BYTES)
    throw malformedInput(
      MQL_PROGRAM_FORMAT,
      `${label} resource table offset 0x${offset.toString(16)} is inside the ${String(MQL_PROGRAM_HEADER_BYTES)}-byte header.`,
      { offset: 0x18, field: "resource_table_offset" },
    );
  if (offset + length > fileSize)
    throw truncatedInput(
      MQL_PROGRAM_FORMAT,
      `${label} resource table of ${String(count)} records at 0x${offset.toString(16)} ends past the ${String(fileSize)}-byte file.`,
      {
        offset,
        field: "resource_table",
        extent: { availableBytes: fileSize, requiredBytes: offset + length },
      },
    );
  const sectionEnd = offset + header.resourceSectionBytes;
  if (sectionEnd > fileSize)
    throw truncatedInput(
      MQL_PROGRAM_FORMAT,
      `${label} resource section of ${String(header.resourceSectionBytes)} bytes at 0x${offset.toString(16)} ends past the ${String(fileSize)}-byte file.`,
      {
        offset: 0x1c,
        field: "resource_section",
        extent: { availableBytes: fileSize, requiredBytes: sectionEnd },
      },
    );
  if (sectionEnd !== fileSize)
    throw malformedInput(
      MQL_PROGRAM_FORMAT,
      `${label} resource section of ${String(header.resourceSectionBytes)} bytes at 0x${offset.toString(16)} does not end at the ${String(fileSize)}-byte file end.`,
      { offset: 0x1c, field: "resource_section_bytes" },
    );
  return { offset, length };
};

export interface MqlProgramRegion {
  readonly path: string;
  readonly offset: number;
  readonly length: number;
  readonly metadata: MqlProgramEntryMetadata;
}

export interface MqlProgramLayout {
  readonly metadata: MqlProgramMetadata;
  readonly regions: readonly MqlProgramRegion[];
  readonly limitations: readonly string[];
  readonly unclaimedRanges: readonly {
    readonly offset: number;
    readonly length: number;
  }[];
  readonly slotPaddingRanges: readonly {
    readonly offset: number;
    readonly length: number;
  }[];
}

interface Span {
  readonly offset: number;
  readonly end: number;
}

const mergeSpans = (spans: readonly Span[]): Span[] => {
  const merged: Span[] = [];
  for (const span of [...spans].sort((a, b) => a.offset - b.offset)) {
    const last = merged.at(-1);
    if (last !== undefined && span.offset <= last.end)
      merged[merged.length - 1] = {
        offset: last.offset,
        end: Math.max(last.end, span.end),
      };
    else merged.push(span);
  }
  return merged;
};

const subtractSpans = (spans: readonly Span[], blockers: readonly Span[]) => {
  const kept: Span[] = [];
  let index = 0;
  for (const span of spans) {
    let cursor = span.offset;
    while (index < blockers.length && (blockers[index]?.end ?? 0) <= cursor)
      index += 1;
    for (
      let scan = index;
      scan < blockers.length && (blockers[scan]?.offset ?? 0) < span.end;
      scan += 1
    ) {
      const blocker = blockers[scan];
      if (blocker === undefined) break;
      if (blocker.offset > cursor)
        kept.push({ offset: cursor, end: Math.min(blocker.offset, span.end) });
      cursor = Math.max(cursor, blocker.end);
      if (cursor >= span.end) break;
    }
    if (cursor < span.end) kept.push({ offset: cursor, end: span.end });
  }
  return kept;
};

const resourcePath = (index: number): string =>
  `resources/${String(index).padStart(4, "0")}.stored`;

export const parseMqlProgramLayout = (
  header: MqlProgramHeader,
  table: Uint8Array | undefined,
  fileSize: number,
): MqlProgramLayout => {
  const label = header.container.toUpperCase();
  const limitations: string[] = [];
  const regions: MqlProgramRegion[] = [];
  const tableOffset =
    table === undefined ? undefined : header.resourceTableOffset;
  if (
    table === undefined &&
    (header.resourceTableOffset !== 0 || header.resourceSectionBytes !== 0)
  )
    limitations.push(
      `${label} declares no resources but a resource table offset of 0x${header.resourceTableOffset.toString(16)} and a section of ${String(header.resourceSectionBytes)} bytes; the body is reported to the end of the file.`,
    );
  const bodyEnd = tableOffset ?? fileSize;
  const body = {
    offset: MQL_PROGRAM_HEADER_BYTES,
    length: bodyEnd - MQL_PROGRAM_HEADER_BYTES,
  };
  if (body.length > 0)
    regions.push({
      path: "body.stored",
      ...body,
      metadata: {
        kind: "mql-program-entry",
        role: "body",
        table_index: null,
        name: null,
        resource_kind: null,
        record_index: null,
        unpacked_size: null,
      },
    });
  if (table !== undefined && tableOffset !== undefined) {
    const data = reader(table);
    const payloadStart = tableOffset + table.length;
    const payloadBytes = fileSize - payloadStart;
    for (let index = 0; index < header.resourceCount; index += 1) {
      const record = index * MQL_PROGRAM_RESOURCE_RECORD_BYTES;
      const payloadOffset = data.u32(record);
      const unpackedSize = data.u32(record + 0x04);
      const storedSize = data.u32(record + 0x08);
      const name = utf16Text(
        table.subarray(
          record + RECORD_NAME_OFFSET,
          record + RECORD_NAME_OFFSET + RECORD_NAME_BYTES,
        ),
      );
      if (name === null)
        limitations.push(
          `${label} resource record ${String(index)} name is not well-formed UTF-16LE.`,
        );
      if (payloadOffset + storedSize > payloadBytes) {
        limitations.push(
          `${label} resource record ${String(index)} payload of ${String(storedSize)} bytes at payload offset ${String(payloadOffset)} ends past the ${String(payloadBytes)}-byte payload area; it is omitted.`,
        );
        continue;
      }
      regions.push({
        path: resourcePath(index),
        offset: payloadStart + payloadOffset,
        length: storedSize,
        metadata: {
          kind: "mql-program-entry",
          role: "resource",
          table_index: index,
          name,
          resource_kind: data.u32(record + 0x0c),
          record_index: data.u32(record + 0x10),
          unpacked_size: unpackedSize,
        },
      });
    }
  }
  const resources = regions.filter(
    (region) => region.metadata.role === "resource" && region.length > 0,
  );
  const resourceSlots = resources.map((region) => ({
    region,
    end: Math.min(fileSize, region.offset + Math.ceil(region.length / 16) * 16),
  }));
  const slots = resourceSlots
    .map(({ region, end }) => ({ offset: region.offset, end }))
    .sort((left, right) => left.offset - right.offset);
  const slotPaddingRanges = subtractSpans(
    mergeSpans(
      resourceSlots.flatMap(({ region, end }) => {
        const offset = region.offset + region.length;
        return end > offset ? [{ offset, end }] : [];
      }),
    ),
    mergeSpans(
      resources.map((region) => ({
        offset: region.offset,
        end: region.offset + region.length,
      })),
    ),
  ).map((span) => ({ offset: span.offset, length: span.end - span.offset }));
  const unclaimedRanges: { offset: number; length: number }[] = [];
  let reached =
    tableOffset === undefined || table === undefined
      ? fileSize
      : tableOffset + table.length;
  for (const slot of slots) {
    if (slot.offset > reached)
      unclaimedRanges.push({ offset: reached, length: slot.offset - reached });
    reached = Math.max(reached, slot.end);
  }
  if (reached < fileSize)
    unclaimedRanges.push({ offset: reached, length: fileSize - reached });
  return {
    metadata: {
      kind: "mql-program",
      container: header.container,
      program_type:
        PROGRAM_TYPES[header.container][header.programTypeCode] ?? "unknown",
      program_type_code: header.programTypeCode,
      build: header.build,
      properties: header.properties,
      body,
      resource_count: header.resourceCount,
      resource_section:
        tableOffset === undefined
          ? null
          : { offset: tableOffset, length: header.resourceSectionBytes },
      unknown_header_fields: header.unknownFields,
    },
    regions,
    limitations,
    unclaimedRanges,
    slotPaddingRanges,
  };
};
