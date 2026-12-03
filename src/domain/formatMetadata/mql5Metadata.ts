import { z } from "zod";
import { byteRange, offset, uint16, uint32, uint8 } from "./primitives.js";

/**
 * One fixed 256-byte UTF-16LE `#property` slot. `empty` means the program
 * did not declare it; `malformed` means the slot is not well-formed UTF-16.
 */
const mql5PropertySlotSchema = z.strictObject({
  offset,
  state: z.enum(["declared", "empty", "malformed"]),
  text: z.string().max(128).nullable(),
});

/** A header field whose meaning is not established, preserved as stored. */
const mql5UnknownHeaderFieldSchema = z.strictObject({
  offset,
  width: z.union([z.literal(2), z.literal(4)]),
  value: uint32,
});

/**
 * MetaTrader 5 compiled program (`.ex5`) header facts. The code body after
 * the header and the resource payloads are opaque and are never decoded.
 */
export const mql5Ex5MetadataSchema = z.strictObject({
  kind: z.literal("mql5-ex5"),
  /** Byte 3: 1 script, 2 expert, 4 indicator; anything else is `unknown`. */
  program_type: z.enum(["script", "expert", "indicator", "unknown"]),
  program_type_code: uint8,
  /** The MetaEditor compiler build at offset 0x06. */
  compiler_build: uint16,
  properties: z.strictObject({
    copyright: mql5PropertySlotSchema,
    link: mql5PropertySlotSchema,
    version: mql5PropertySlotSchema,
  }),
  /** The opaque span between the header and the resource table or end of file. */
  body: byteRange,
  resource_count: uint32,
  /** The resource table and payloads; null when the program has no resources. */
  resource_section: byteRange.nullable(),
  /** Nonzero header fields of unknown meaning; omitted fields are zero. */
  unknown_header_fields: z.array(mql5UnknownHeaderFieldSchema),
});
export type Mql5Ex5Metadata = z.infer<typeof mql5Ex5MetadataSchema>;

/** One stored region: the opaque code body or one resource payload. */
export const mql5Ex5EntryMetadataSchema = z.strictObject({
  kind: z.literal("mql5-ex5-entry"),
  role: z.enum(["body", "resource"]),
  /** Resource table position; null for the body. */
  table_index: uint32.nullable(),
  /** The resource name as declared, such as `res\\Close.bmp`; null for the body. */
  name: z.string().max(64).nullable(),
  /** Record field 0x0C; 2 for every bitmap observed. Null for the body. */
  resource_kind: uint32.nullable(),
  /** Record field 0x10; its ordering is unknown. Null for the body. */
  record_index: uint32.nullable(),
  /** Declared size before the unknown stored encoding. Null for the body. */
  unpacked_size: uint32.nullable(),
});
export type Mql5Ex5EntryMetadata = z.infer<typeof mql5Ex5EntryMetadataSchema>;
