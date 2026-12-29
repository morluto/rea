import { createPeImage, type PeFixtureMachine } from "./peImage.js";

export interface RttiFixtureBase {
  readonly type: string;
  readonly contained?: number;
  readonly offset?: number;
  readonly virtual?: readonly [pointerOffset: number, tableOffset: number];
  readonly attributes?: number;
}

export type RttiFixtureSlot =
  | "code"
  | "jump"
  | "adjust"
  | "import"
  | { readonly rva: number };

export interface RttiFixtureClass {
  readonly type: string;
  readonly bases?: readonly RttiFixtureBase[];
  readonly attributes?: number;
  readonly vftables?: readonly {
    readonly objectOffset?: number;
    readonly displacement?: number;
    readonly slots: readonly RttiFixtureSlot[];
  }[];
}

export interface RttiFixtureOptions {
  readonly machine?: PeFixtureMachine;
  readonly relocations?: boolean;
}

const DESCRIBES_BASES = 0x40;

export const buildRttiImage = (
  classes: readonly RttiFixtureClass[],
  { machine = "x64", relocations = true }: RttiFixtureOptions = {},
) => {
  const image = createPeImage({ machine });
  const { at, bytes, pointer, take, width } = image;
  const reference = (rva: number, target: number): void => {
    if (width === 8) bytes.writeUInt32LE(target, at(rva));
    else pointer(rva, target);
  };
  const typeInfoVftable = take("rdata", width);
  const descriptors = new Map(
    classes.map(({ type }) => {
      const rva = take("data", 2 * width + type.length + 1);
      pointer(rva, typeInfoVftable);
      bytes.write(`${type}\0`, at(rva + 2 * width), "latin1");
      return [type, rva];
    }),
  );
  const hierarchies = new Map(
    classes.map(({ type }) => [type, take("rdata", 16)]),
  );
  const baseDescriptors = new Map<string, number[]>();
  for (const { type, bases = [], attributes = DESCRIBES_BASES } of classes) {
    const hierarchy = hierarchies.get(type)!;
    const rows = [{ type, contained: bases.length, attributes }, ...bases];
    const list = take("rdata", rows.length * 4);
    bytes.writeUInt32LE(rows.length, at(hierarchy + 8));
    reference(hierarchy + 12, list);
    baseDescriptors.set(
      type,
      rows.map((row: RttiFixtureBase, index) => {
        const rva = take("rdata", 28);
        const [pointerOffset, tableOffset] = row.virtual ?? [-1, 0];
        const flags = row.attributes ?? DESCRIBES_BASES;
        reference(list + index * 4, rva);
        reference(rva, descriptors.get(row.type)!);
        bytes.writeUInt32LE(row.contained ?? 0, at(rva + 4));
        bytes.writeInt32LE(row.offset ?? 0, at(rva + 8));
        bytes.writeInt32LE(pointerOffset, at(rva + 12));
        bytes.writeInt32LE(tableOffset, at(rva + 16));
        bytes.writeUInt32LE(flags, at(rva + 20));
        if ((flags & DESCRIBES_BASES) !== 0)
          reference(rva + 24, hierarchies.get(row.type)!);
        return rva;
      }),
    );
  }
  const vftables = classes.flatMap(({ type, vftables: tables = [] }) =>
    tables.map(({ objectOffset = 0, displacement = 0, slots }) => {
      const locator = take("rdata", 24);
      bytes.writeUInt32LE(width === 8 ? 1 : 0, at(locator));
      bytes.writeUInt32LE(objectOffset, at(locator + 4));
      bytes.writeUInt32LE(displacement, at(locator + 8));
      reference(locator + 12, descriptors.get(type)!);
      reference(locator + 16, hierarchies.get(type)!);
      if (width === 8) bytes.writeUInt32LE(locator, at(locator + 20));
      const rva = take("rdata", (slots.length + 2) * width) + width;
      pointer(rva - width, locator);
      const entries = slots.map((slot, index) => {
        const body =
          typeof slot === "object"
            ? slot.rva
            : slot === "import"
              ? image.importing(image.importSlot(1))
              : image.plain();
        const entry =
          slot === "jump"
            ? image.jumping(body)
            : slot === "adjust"
              ? image.jumping(body, true)
              : body;
        pointer(rva + index * width, entry);
        return { entry, body };
      });
      return { type, rva, locator, slots: entries };
    }),
  );
  const writeRelocations = (): readonly [number, number] => {
    const pages = new Map<number, number[]>();
    for (const rva of image.pointers) {
      const page = Math.floor(rva / 0x1000) * 0x1000;
      pages.set(page, [...(pages.get(page) ?? []), rva]);
    }
    const words = [...pages].flatMap(([page, rvas]) => {
      const entries = rvas.map(
        (rva) => ((width === 8 ? 10 : 3) << 12) | (rva - page),
      );
      if (entries.length % 2 !== 0) entries.push(0);
      const size = 8 + entries.length * 2;
      return [page & 0xffff, page >>> 16, size, 0, ...entries];
    });
    const rva = take("data", words.length * 2);
    words.forEach((word, index) =>
      bytes.writeUInt16LE(word, at(rva + index * 2)),
    );
    return [rva, words.length * 2];
  };
  const relocationDirectory = relocations ? writeRelocations() : null;
  image.seal(relocationDirectory === null ? {} : { 5: relocationDirectory });
  return {
    baseDescriptors,
    bytes,
    descriptors,
    fileOffset: at,
    hierarchies,
    relocationDirectory,
    vftables,
    width,
  };
};
