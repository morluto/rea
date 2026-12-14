import { z } from "zod";
import { decodeUtf8PreservingBomOrNull } from "../strictUtf8.js";
import { BinaryReader } from "../binaryContainer.js";

const le = (bytes: Buffer) => new BinaryReader(bytes, true, "dfm");

/** The signature of a binary form stream (`TFiler` version 0). */
export const DFM_SIGNATURE = Buffer.from("TPF0", "latin1");
/**
 * Value nesting a stream may use (lists and collections inside collection
 * items). Decoding recurses per level, so deeper streams stop rather than
 * exhaust the stack; VCL forms nest a few levels.
 */
export const DFM_MAX_VALUE_DEPTH = 32;

/** `TValueType` from System.Classes, in stream order. */
const VA = {
  null: 0,
  list: 1,
  int8: 2,
  int16: 3,
  int32: 4,
  extended: 5,
  string: 6,
  ident: 7,
  false: 8,
  true: 9,
  binary: 10,
  set: 11,
  lstring: 12,
  nil: 13,
  collection: 14,
  single: 15,
  currency: 16,
  date: 17,
  wstring: 18,
  int64: 19,
  utf8string: 20,
  double: 21,
} as const;

/** `TFilerFlags` in an object prefix byte `0xF0 | flags`. */
const FF_INHERITED = 1;
const FF_CHILD_POS = 2;
const FF_INLINE = 4;
const INTEGER_VALUE_TYPES: ReadonlySet<number> = new Set([
  VA.int8,
  VA.int16,
  VA.int32,
]);

const uint = z.number().int().min(0).max(0xffffffff);
const index = z.int().nonnegative();

const scalarValueSchema = z.discriminatedUnion("type", [
  z.strictObject({
    type: z.literal("integer"),
    width: z.union([z.literal(8), z.literal(16), z.literal(32)]),
    value: z.int(),
  }),
  /** vaInt64, as a decimal string to keep every bit. */
  z.strictObject({
    type: z.literal("int64"),
    value: z.string().regex(/^-?[0-9]+$/),
  }),
  z.strictObject({
    type: z.literal("float"),
    encoding: z.enum(["extended", "double", "single", "currency", "date"]),
    /** The value as a double; null when it is not finite. Currency is scaled by 1/10000. */
    value: z.number().nullable(),
    /** The stored little-endian bytes. */
    hex: z.string().regex(/^[0-9a-f]+$/),
  }),
  z.strictObject({
    type: z.literal("string"),
    /** `ansi` (vaString, vaLString), `utf-8` (vaUTF8String) or `utf-16le` (vaWString). */
    encoding: z.enum(["ansi", "utf-8", "utf-16le"]),
    /** The text; null for ANSI bytes outside ASCII, whose code page is not recorded, or invalid UTF-8. */
    text: z.string().nullable(),
    /** The stored bytes when `text` is null. */
    hex: z
      .string()
      .regex(/^[0-9a-f]*$/)
      .nullable(),
  }),
  z.strictObject({ type: z.literal("ident"), value: z.string() }),
  z.strictObject({ type: z.literal("boolean"), value: z.boolean() }),
  z.strictObject({ type: z.literal("nil") }),
  z.strictObject({ type: z.literal("set"), values: z.array(z.string()) }),
  /** vaBinary payload, such as a picture: its file range. */
  z.strictObject({ type: z.literal("binary"), offset: uint, bytes: uint }),
]);
export type DfmScalarValue = z.infer<typeof scalarValueSchema>;

const propertyValueSchema = z.discriminatedUnion("type", [
  ...scalarValueSchema.options,
  z.strictObject({
    type: z.literal("list"),
    items: z.array(scalarValueSchema),
  }),
  /** Indices into the form's `collection_items`. */
  z.strictObject({ type: z.literal("collection"), items: z.array(index) }),
]);
export type DfmPropertyValue = z.infer<typeof propertyValueSchema>;

const propertySchema = z.strictObject({
  /** The streamed name, dotted for nested persistent properties (`Font.Name`). */
  name: z.string(),
  value: propertyValueSchema,
});
export type DfmProperty = z.infer<typeof propertySchema>;

const ownerSchema = z.strictObject({
  kind: z.enum(["object", "collection-item"]),
  index,
});

const dfmObjectSchema = z.strictObject({
  index,
  /** The containing object; null for the root. */
  parent: index.nullable(),
  class_name: z.string(),
  /** The component name; empty when the object is unnamed. */
  name: z.string(),
  /** ffInherited: the object is declared by an ancestor form. */
  inherited: z.boolean(),
  /** ffInline: a frame. */
  inline: z.boolean(),
  /** ffChildPos: the stored creation order. */
  child_pos: z.int().nullable(),
  /** File offset of the object record. */
  offset: uint,
  properties: z.array(propertySchema),
});
export type DfmObject = z.infer<typeof dfmObjectSchema>;

const collectionItemSchema = z.strictObject({
  index,
  /** The object or collection item whose property holds the collection. */
  owner: ownerSchema,
  property: z.string(),
  /** The stored item order, when the stream records one. */
  order: z.int().nullable(),
  properties: z.array(propertySchema),
});
export type DfmCollectionItem = z.infer<typeof collectionItemSchema>;

export const DFM_STOP_REASONS = [
  "max_form_objects",
  "max_form_properties",
  "nesting_depth",
  "unknown_dialect",
] as const;
export type DfmStopReason = (typeof DFM_STOP_REASONS)[number];
/** Forms left unread when a later read of the inspection failed. */
export const DFM_INSPECTION_FAILED = "inspection_failed";

/** An RT_RCDATA entry's name or ID, conventionally the form class name in capitals. */
export const dfmResourceKeySchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("name"), name: z.string() }),
  z.strictObject({ kind: z.literal("id"), id: uint }),
]);
export type DfmResourceKey = z.infer<typeof dfmResourceKeySchema>;

export const dfmFormSchema = z.strictObject({
  /**
   * Index of the form's RT_RCDATA entry in `forms.resources`. Each language
   * of an entry is its own form, so the entry's name is stored once there
   * rather than repeated per language.
   */
  resource_index: uint,
  language: z.discriminatedUnion("kind", [
    z.strictObject({ kind: z.literal("name"), name: z.string() }),
    z.strictObject({ kind: z.literal("id"), id: uint }),
  ]),
  offset: uint,
  bytes: uint,
  /**
   * `decoded`: the whole stream; `malformed`: decoding failed at `error`;
   * `stopped`: a budget or unresolved dialect in `stop_reason` ended decoding; `not_decoded`: a
   * budget was spent by earlier forms, or (`inspection_failed`) the
   * inspection failed before this form was read and the report is the
   * failure's partial observation. Objects read before a stop or failure are
   * kept.
   */
  status: z.enum(["decoded", "malformed", "stopped", "not_decoded"]),
  error: z
    .strictObject({ offset: uint, message: z.string().min(1) })
    .nullable(),
  stop_reason: z.enum([...DFM_STOP_REASONS, DFM_INSPECTION_FAILED]).nullable(),
  root_class: z.string().nullable(),
  root_name: z.string().nullable(),
  /** The root class's validated VMT; null when none or several share its name. */
  root_class_vmt_rva: uint.nullable(),
  objects: z.array(dfmObjectSchema),
  collection_items: z.array(collectionItemSchema),
  /**
   * Ident property values that name a published method of the root class or
   * one of its resolved ancestors: the form's event handlers.
   */
  event_handlers: z.array(
    z.strictObject({
      owner: ownerSchema,
      property: z.string(),
      method: z.string(),
      method_rva: uint,
    }),
  ),
  /** Bytes after the root object's end marker. */
  trailing_bytes: z.int().nonnegative(),
});
export type DfmForm = z.infer<typeof dfmFormSchema>;
export type DecodedDfm = Pick<
  DfmForm,
  | "status"
  | "error"
  | "stop_reason"
  | "root_class"
  | "root_name"
  | "objects"
  | "collection_items"
  | "trailing_bytes"
>;

/** Remaining decode allowance, shared by every form of one inspection. */
export interface DfmBudget {
  objects: number;
  properties: number;
}

class DfmMalformed extends Error {
  constructor(
    readonly at: number,
    message: string,
  ) {
    super(message);
  }
}
class DfmStop extends Error {
  constructor(
    readonly reason: DfmStopReason,
    readonly at = 0,
  ) {
    super(reason);
  }
}

const finiteOrNull = (value: number): number | null =>
  Number.isFinite(value) ? value : null;

/** An 80-bit x87 extended value as the nearest double. */
const extendedValue = (bytes: Buffer): number | null => {
  const reader = le(bytes);
  const mantissa = reader.word(0, 64);
  const top = reader.u16(8);
  const exponent = top & 0x7fff;
  if (exponent === 0x7fff) return null;
  const sign = (top & 0x8000) === 0 ? 1 : -1;
  if (mantissa === 0n) return sign * 0;
  // Scale the mantissa to [0, 2) first: applying 2^-63 together with a small
  // exponent would underflow to zero before the mantissa could lift it.
  return finiteOrNull(
    sign *
      (Number(mantissa) / 2 ** 63) *
      2 ** ((exponent === 0 ? 1 : exponent) - 16383),
  );
};

const asciiOnly = (bytes: Buffer): boolean =>
  bytes.every((byte) => byte < 0x80);

/**
 * Decode a binary `TPF0` form stream into a flat object tree. A structural
 * failure keeps the objects read so far; a spent budget stops decoding.
 */
export const decodeDfm = (
  bytes: Buffer,
  fileOffset: number,
  budget: DfmBudget,
  dialect: "delphi" | "unknown" = "unknown",
): DecodedDfm => {
  const objects: DfmObject[] = [];
  const items: DfmCollectionItem[] = [];
  let at = DFM_SIGNATURE.length;

  const need = (length: number, what: string): void => {
    if (at + length > bytes.length)
      throw new DfmMalformed(at, `${what} runs past the end of the stream.`);
  };
  const u8 = (what: string): number => {
    need(1, what);
    const value = bytes[at] ?? 0;
    at += 1;
    return value;
  };
  const take = (length: number, what: string): Buffer => {
    need(length, what);
    const value = bytes.subarray(at, at + length);
    at += length;
    return value;
  };
  const u32 = (what: string): number => le(take(4, what)).u32(0);
  /** A ShortString name; Unicode Delphi writes UTF-8, older Delphi ASCII. */
  const shortString = (what: string): string => {
    const start = at;
    const text = decodeUtf8PreservingBomOrNull(take(u8(what), what));
    if (text === null) throw new DfmMalformed(start, `${what} is not UTF-8.`);
    return text;
  };
  const integer = (type: number, what: string): number => {
    if (type === VA.int8) return le(take(1, what)).i8(0);
    if (type === VA.int16) return le(take(2, what)).i16(0);
    if (type === VA.int32) return le(take(4, what)).i32(0);
    throw new DfmMalformed(
      at - 1,
      `${what} has value type ${String(type)}, not an integer.`,
    );
  };
  const ansi = (raw: Buffer): DfmScalarValue => {
    const ascii = asciiOnly(raw);
    return {
      type: "string",
      encoding: "ansi",
      text: ascii ? raw.toString("latin1") : null,
      hex: ascii ? null : raw.toString("hex"),
    };
  };
  const float = (
    encoding: "extended" | "double" | "single" | "currency" | "date",
    length: number,
  ): DfmScalarValue => {
    const raw = take(length, `${encoding} value`);
    const value =
      encoding === "extended"
        ? extendedValue(raw)
        : encoding === "single"
          ? finiteOrNull(le(raw).f32(0))
          : encoding === "currency"
            ? Number(le(raw).i64(0)) / 10000
            : finiteOrNull(le(raw).f64(0));
    return { type: "float", encoding, value, hex: raw.toString("hex") };
  };

  /**
   * Charge one property, list or set element, or collection item before it
   * is allocated, so a stream of one-byte values cannot outgrow the budget.
   */
  const spendProperty = (): void => {
    if (budget.properties === 0) throw new DfmStop("max_form_properties");
    budget.properties -= 1;
  };

  const scalar = (type: number, start: number): DfmScalarValue => {
    switch (type) {
      case VA.int8:
        return { type: "integer", width: 8, value: integer(type, "Int8") };
      case VA.int16:
        return { type: "integer", width: 16, value: integer(type, "Int16") };
      case VA.int32:
        return { type: "integer", width: 32, value: integer(type, "Int32") };
      case VA.int64:
        return {
          type: "int64",
          value: le(take(8, "Int64")).i64(0).toString(),
        };
      case VA.extended:
        return float("extended", 10);
      case VA.double:
        // Lazarus uses this tag for a length-prefixed Unicode string.
        if (dialect === "unknown") throw new DfmStop("unknown_dialect", start);
        return float("double", 8);
      case VA.single:
        return float("single", 4);
      case VA.currency:
        return float("currency", 8);
      case VA.date:
        return float("date", 8);
      case VA.string:
        return ansi(take(u8("String length"), "String"));
      case VA.lstring:
        return ansi(take(u32("String length"), "String"));
      case VA.utf8string: {
        const raw = take(u32("UTF-8 string length"), "UTF-8 string");
        const text = decodeUtf8PreservingBomOrNull(raw);
        return {
          type: "string",
          encoding: "utf-8",
          text,
          hex: text === null ? raw.toString("hex") : null,
        };
      }
      case VA.wstring: {
        const units = u32("Wide string length");
        if (units > (bytes.length - at) / 2)
          throw new DfmMalformed(
            at,
            "Wide string runs past the end of the stream.",
          );
        return {
          type: "string",
          encoding: "utf-16le",
          text: take(units * 2, "Wide string").toString("utf16le"),
          hex: null,
        };
      }
      case VA.ident:
        return { type: "ident", value: shortString("Identifier") };
      case VA.false:
        return { type: "boolean", value: false };
      case VA.true:
        return { type: "boolean", value: true };
      case VA.nil:
        return { type: "nil" };
      case VA.set: {
        const values: string[] = [];
        for (;;) {
          const element = shortString("Set element");
          if (element.length === 0) return { type: "set", values };
          spendProperty();
          values.push(element);
        }
      }
      case VA.binary: {
        const length = u32("Binary length");
        const offset = fileOffset + at;
        take(length, "Binary value");
        return { type: "binary", offset, bytes: length };
      }
      default:
        throw new DfmMalformed(start, `Unknown value type ${String(type)}.`);
    }
  };

  const properties = (
    owner: DfmCollectionItem["owner"],
    target: DfmProperty[],
    depth: number,
  ): void => {
    for (;;) {
      need(1, "Property list");
      if (bytes[at] === VA.null) {
        at += 1;
        return;
      }
      spendProperty();
      const name = shortString("Property name");
      target.push({ name, value: value(owner, name, depth) });
    }
  };

  const value = (
    owner: DfmCollectionItem["owner"],
    property: string,
    depth: number,
  ): DfmPropertyValue => {
    const start = at;
    const type = u8("Value type");
    if (type === VA.list) {
      const listItems: DfmScalarValue[] = [];
      for (;;) {
        const itemAt = at;
        const itemType = u8("List item");
        if (itemType === VA.null) return { type: "list", items: listItems };
        if (itemType === VA.list || itemType === VA.collection)
          throw new DfmMalformed(
            itemAt,
            "A list nested in a list is not supported.",
          );
        spendProperty();
        listItems.push(scalar(itemType, itemAt));
      }
    }
    if (type !== VA.collection) return scalar(type, start);
    if (depth >= DFM_MAX_VALUE_DEPTH) throw new DfmStop("nesting_depth");
    const indices: number[] = [];
    for (;;) {
      need(1, "Collection");
      const next = bytes[at] ?? VA.null;
      if (next === VA.null) {
        at += 1;
        return { type: "collection", items: indices };
      }
      spendProperty();
      let order: number | null = null;
      if (INTEGER_VALUE_TYPES.has(next)) {
        at += 1;
        order = integer(next, "Collection item order");
      }
      const listAt = at;
      if (u8("Collection item") !== VA.list)
        throw new DfmMalformed(
          listAt,
          "Collection item does not start a list.",
        );
      const item: DfmCollectionItem = {
        index: items.length,
        owner,
        property,
        order,
        properties: [],
      };
      items.push(item);
      indices.push(item.index);
      properties(
        { kind: "collection-item", index: item.index },
        item.properties,
        depth + 1,
      );
    }
  };

  const object = (parent: number | null): number => {
    const start = at;
    if (budget.objects === 0) throw new DfmStop("max_form_objects");
    const prefix = bytes[at] ?? 0;
    let flags = 0;
    let childPos: number | null = null;
    if ((prefix & 0xf0) === 0xf0) {
      flags = prefix & 0x0f;
      at += 1;
      if ((flags & FF_CHILD_POS) !== 0)
        childPos = integer(u8("Child position"), "Child position");
    }
    const entry: DfmObject = {
      index: objects.length,
      parent,
      class_name: shortString("Class name"),
      name: shortString("Component name"),
      inherited: (flags & FF_INHERITED) !== 0,
      inline: (flags & FF_INLINE) !== 0,
      child_pos: childPos,
      offset: fileOffset + start,
      properties: [],
    };
    budget.objects -= 1;
    objects.push(entry);
    properties({ kind: "object", index: entry.index }, entry.properties, 0);
    return entry.index;
  };

  const result = (
    status: DecodedDfm["status"],
    extra: Partial<DecodedDfm> = {},
  ): DecodedDfm => ({
    status,
    error: null,
    stop_reason: null,
    root_class: objects[0]?.class_name ?? null,
    root_name: objects[0]?.name ?? null,
    objects,
    collection_items: items,
    trailing_bytes: 0,
    ...extra,
  });

  try {
    if (!bytes.subarray(0, DFM_SIGNATURE.length).equals(DFM_SIGNATURE))
      throw new DfmMalformed(0, "The stream does not start with TPF0.");
    // Children follow their parent's property list; an explicit stack keeps
    // deep component trees off the call stack.
    const open = [object(null)];
    while (open.length > 0) {
      need(1, "Child list");
      if (bytes[at] === VA.null) {
        at += 1;
        open.pop();
      } else open.push(object(open.at(-1) ?? null));
    }
    return result("decoded", { trailing_bytes: bytes.length - at });
  } catch (cause) {
    if (cause instanceof DfmMalformed)
      return result("malformed", {
        error: { offset: fileOffset + cause.at, message: cause.message },
      });
    if (cause instanceof DfmStop)
      return result("stopped", {
        stop_reason: cause.reason,
        ...(cause.reason === "unknown_dialect"
          ? {
              error: {
                offset: fileOffset + cause.at,
                message:
                  "Value type 21 is ambiguous without Delphi/C++Builder structural evidence.",
              },
            }
          : {}),
      });
    throw cause;
  }
};

/**
 * Bind ident values to the published methods of the form class and its
 * ancestors. A Delphi form stores each event as the handler's method name,
 * which the class publishes; other idents (enumerations, component
 * references) name no published method.
 */
/** Lowercase ident property values of a form: the names its handlers may bind. */
export const dfmHandlerNames = (
  form: Pick<DfmForm, "objects" | "collection_items">,
): Set<string> => {
  const names = new Set<string>();
  for (const list of [
    ...form.objects.map((entry) => entry.properties),
    ...form.collection_items.map((item) => item.properties),
  ])
    for (const property of list)
      if (property.value.type === "ident")
        names.add(property.value.value.toLowerCase());
  return names;
};

export const dfmEventHandlers = (
  form: Pick<DfmForm, "objects" | "collection_items">,
  methods: { get(name: string): number | undefined },
): DfmForm["event_handlers"] => {
  const handlers: DfmForm["event_handlers"] = [];
  const visit = (
    owner: DfmForm["event_handlers"][number]["owner"],
    list: readonly DfmProperty[],
  ) => {
    for (const property of list) {
      if (property.value.type !== "ident") continue;
      const rva = methods.get(property.value.value.toLowerCase());
      if (rva !== undefined)
        handlers.push({
          owner,
          property: property.name,
          method: property.value.value,
          method_rva: rva,
        });
    }
  };
  for (const entry of form.objects)
    visit({ kind: "object", index: entry.index }, entry.properties);
  for (const item of form.collection_items)
    visit({ kind: "collection-item", index: item.index }, item.properties);
  return handlers;
};
