export interface KallsymsFixtureSymbol {
  readonly type: string;
  readonly name: string;
}

export interface KallsymsFixtureOptions {
  readonly symbols?: readonly KallsymsFixtureSymbol[];
  readonly order?: "little" | "big";
  readonly alignment?: 4 | 8;
  readonly leading?: number;
  readonly trailing?: number;
  readonly numSyms?: number;
  readonly markerShift?: number;
  readonly indexShift?: number;
  readonly omitDigits?: boolean;
}

export const FIXTURE_TOKENS: readonly [number, string][] = [
  [1, "sys_"],
  [2, "_ops"],
  [3, "do_"],
];

export const defaultSymbols = (count = 3): KallsymsFixtureSymbol[] =>
  Array.from({ length: count }, (_, at) => ({
    type: at % 2 === 0 ? "T" : "t",
    name: at === 0 ? "sys_read" : at === 1 ? "do_work_ops" : `fn_${String(at)}`,
  }));

const tokenStrings = (): Buffer[] =>
  Array.from({ length: 256 }, (_, id) => {
    const token = FIXTURE_TOKENS.find(([key]) => key === id);
    if (token !== undefined) return Buffer.from(token[1], "latin1");
    return id === 0 ? Buffer.alloc(0) : Buffer.from([id]);
  });

const compress = (text: string): Buffer => {
  const out: number[] = [];
  for (let at = 0; at < text.length;) {
    const token = FIXTURE_TOKENS.find(([, value]) =>
      text.startsWith(value, at),
    );
    if (token === undefined) {
      out.push(text.charCodeAt(at));
      at += 1;
    } else {
      out.push(token[0]);
      at += token[1].length;
    }
  }
  return Buffer.from(out);
};

const entry = (compressed: Buffer): Buffer => {
  const { length } = compressed;
  return length < 0x80
    ? Buffer.concat([Buffer.from([length]), compressed])
    : Buffer.concat([
        Buffer.from([(length & 0x7f) | 0x80, length >> 7]),
        compressed,
      ]);
};

export const kallsymsImage = ({
  symbols = defaultSymbols(),
  order = "little",
  alignment = 8,
  leading = 64,
  trailing = 64,
  numSyms,
  markerShift = 0,
  indexShift = 0,
  omitDigits = false,
}: KallsymsFixtureOptions = {}): Buffer => {
  const u32 = (value: number): Buffer => {
    const bytes = Buffer.alloc(4);
    if (order === "little") bytes.writeUInt32LE(value >>> 0);
    else bytes.writeUInt32BE(value >>> 0);
    return bytes;
  };
  const u16 = (value: number): Buffer => {
    const bytes = Buffer.alloc(2);
    if (order === "little") bytes.writeUInt16LE(value);
    else bytes.writeUInt16BE(value);
    return bytes;
  };
  const parts: Buffer[] = [Buffer.alloc(leading, 0xcc)];
  let size = leading;
  const place = (bytes: Buffer, align = false): number => {
    if (align) {
      const pad = (alignment - (size % alignment)) % alignment;
      parts.push(Buffer.alloc(pad));
      size += pad;
    }
    const at = size;
    parts.push(bytes);
    size += bytes.length;
    return at;
  };
  place(u32(numSyms ?? symbols.length), true);
  const names: Buffer[] = [];
  const markers: number[] = [];
  let offset = 0;
  symbols.forEach((symbol, index) => {
    if (index % 256 === 0) markers.push(offset + markerShift);
    const bytes = entry(compress(symbol.type + symbol.name));
    names.push(bytes);
    offset += bytes.length;
  });
  place(Buffer.concat(names), true);
  place(Buffer.concat(markers.map(u32)), true);
  const tokens = tokenStrings();
  if (omitDigits) tokens[FIRST_DIGIT] = Buffer.from("x");
  const offsets: number[] = [];
  let tokenOffset = 0;
  for (const token of tokens) {
    offsets.push(tokenOffset);
    tokenOffset += token.length + 1;
  }
  place(
    Buffer.concat(
      tokens.map((token) => Buffer.concat([token, Buffer.alloc(1)])),
    ),
    true,
  );
  place(
    Buffer.concat(
      offsets.map((value, id) => u16(id === 5 ? value + indexShift : value)),
    ),
    true,
  );
  parts.push(Buffer.alloc(trailing, 0xdd));
  return Buffer.concat(parts);
};

const FIRST_DIGIT = 48;
