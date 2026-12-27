import { createPeImage, type PeFixtureMachine } from "./peImage.js";

export interface MfcFixtureVftable {
  readonly type?: string;
  readonly serialize?: number | "import" | "thunk";
  readonly thunkedGetter?: boolean;
}

export interface MfcFixtureClass {
  readonly name: string;
  readonly size?: number;
  readonly schema?: number;
  readonly create?: boolean;
  readonly base?:
    | string
    | { readonly ordinal: number; readonly loaded?: true }
    | { readonly returns: null }
    | { readonly rva: number };
  readonly vftables?: readonly MfcFixtureVftable[];
}

export interface MfcFixtureOptions {
  readonly machine?: PeFixtureMachine;
  readonly getters?: boolean;
  readonly machineNumber?: number;
}

export const buildMfcImage = (
  classes: readonly MfcFixtureClass[],
  { machine, getters = false, machineNumber }: MfcFixtureOptions = {},
) => {
  const {
    at,
    bytes,
    importSlot,
    importing,
    jumping,
    loading,
    plain,
    pointer,
    returning,
    returningNull,
    seal,
    take,
    text,
    width,
  } = createPeImage({
    ...(machine === undefined ? {} : { machine }),
    ...(machineNumber === undefined ? {} : { machineNumber }),
    importOrdinals: classes.flatMap(({ base }) =>
      typeof base === "object" && "ordinal" in base ? [base.ordinal] : [],
    ),
  });

  const destructor = plain();
  const defaultSerialize = plain();
  const records = new Map(
    classes.map(({ name }) => [name, take("data", 5 * width + 8)]),
  );
  const names = new Map(classes.map(({ name }) => [name, text(name)]));
  const vftables = new Map<string, number[]>();
  const serializers = new Map<string, number>();

  for (const {
    name,
    size = 64,
    schema = 0xffff,
    create,
    base,
    ...entry
  } of classes) {
    const record = records.get(name)!;
    pointer(record, names.get(name)!);
    bytes.writeUInt32LE(size, at(record + width));
    bytes.writeUInt32LE(schema, at(record + width + 4));
    if (create === true) pointer(record + width + 8, plain());
    const baseField = record + 2 * width + 8;
    if (typeof base === "string")
      pointer(
        baseField,
        getters ? returning(records.get(base)!) : records.get(base)!,
      );
    else if (base !== undefined && "ordinal" in base) {
      const slot = importSlot(base.ordinal);
      pointer(
        baseField,
        base.loaded === true ? loading(slot) : importing(slot),
      );
    } else if (base !== undefined)
      pointer(baseField, "rva" in base ? base.rva : returningNull());
    const getter = returning(record);
    for (const vftable of entry.vftables ?? []) {
      const { type, serialize, thunkedGetter } = vftable;
      const locator = take("rdata", 24 + 4 * width);
      const table = take("rdata", width * 4) + width;
      if (type !== undefined) {
        const typeDescriptor = take("data", 2 * width + type.length + 1);
        bytes.write(`${type}\0`, at(typeDescriptor + 2 * width), "latin1");
        bytes.writeUInt32LE(width === 8 ? 1 : 0, at(locator));
        [typeDescriptor, locator, ...(width === 8 ? [locator] : [])].forEach(
          (target, index) => {
            const field = locator + 12 + index * 4;
            if (width === 8) bytes.writeUInt32LE(target, at(field));
            else pointer(field, target);
          },
        );
        pointer(table - width, locator);
      }
      const own = serialize === undefined ? defaultSerialize : plain();
      if (serialize !== undefined && serialize !== "import")
        serializers.set(name, own);
      pointer(table, thunkedGetter === true ? jumping(getter) : getter);
      pointer(table + width, destructor);
      pointer(
        table + 2 * width,
        serialize === "import"
          ? importing(importSlot(1))
          : serialize === "thunk"
            ? jumping(own)
            : own,
      );
      vftables.set(name, [...(vftables.get(name) ?? []), table]);
    }
  }

  seal();
  return {
    bytes,
    defaultSerialize,
    fileOffset: at,
    names,
    records,
    serializers,
    vftables,
    width,
  };
};
