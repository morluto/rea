const IMAGE_BASE = 0x400000;
const WIDE_IMAGE_BASE = 0x140000000;
const PAGE = 0x1000;
const SECTION_BYTES = 0x400;
const TEXT_RVA = PAGE;
const DATA_RVA = PAGE * 2;
const RESOURCE_RVA = PAGE * 3;
const BORLAND_STUB = "This program must be run under Win32";
const OTHER_STUB = "This program must not be run in DOS.";

const dword = (value) => {
  const bytes = Buffer.alloc(4);
  bytes.writeInt32LE(value | 0);
  return bytes;
};
const typed = (codePage, elementSize) =>
  Buffer.from([codePage & 255, codePage >> 8, elementSize, 0]);

const LITERALS = {
  digit: { length: 1, text: Buffer.from("6") },
  cyrillic: { length: 3, text: Buffer.from([0xcd, 0xe5, 0xf2]) },
  declared: { length: 2, text: Buffer.from([0x6e, 0xe9]), type: [1252, 1] },
  unicode: {
    length: 5,
    text: Buffer.from("Hello", "utf16le"),
    type: [1200, 2],
  },
  oem: { length: 3, text: Buffer.from([0x8d, 0xa5, 0xe2]), type: [866, 1] },
  latin: { length: 2, text: Buffer.from([0x6e, 0xe9]), type: [28591, 1] },
  unsupported: { length: 2, text: Buffer.from([0x6e, 0xe9]), type: [57002, 1] },
  pointed: { length: 8, text: Buffer.from("clMaroon") },
  unused: { length: 6, text: Buffer.from("unused") },
  misfit: { length: 3, text: Buffer.from("misfit") },
};

const placeLiterals = (text, start, imageBase) => {
  const addresses = {};
  let at = start;
  for (const [name, { length, text: value, type }] of Object.entries(
    LITERALS,
  )) {
    const header = Buffer.concat([
      typed(...(type ?? [0, 0])),
      dword(-1),
      dword(length),
    ]);
    header.copy(text, at);
    value.copy(text, at + header.length);
    addresses[name] = imageBase + TEXT_RVA + at + header.length;
    at = (at + header.length + value.length + 2 + 3) & ~3;
  }
  return addresses;
};

const pushes = (addresses) =>
  Buffer.concat([
    Buffer.from([0x55, 0x8b, 0xec]),
    ...addresses.map((address) =>
      Buffer.concat([Buffer.from([0x68]), dword(address)]),
    ),
    Buffer.from([0x83, 0xc4, addresses.length * 4, 0x5d, 0xc3]),
  ]);

const word = (value) => {
  const bytes = Buffer.alloc(2);
  bytes.writeUInt16LE(value);
  return bytes;
};
const padded = (bytes) =>
  Buffer.concat([bytes, Buffer.alloc((4 - (bytes.length % 4)) % 4)]);
const versionBlock = (key, value, type, children = Buffer.alloc(0)) => {
  const header = padded(
    Buffer.concat([
      word(0),
      word(value.length),
      word(type),
      Buffer.from(`${key}\0`, "utf16le"),
    ]),
  );
  const block = Buffer.concat([header, value, children]);
  block.writeUInt16LE(block.length);
  return block;
};
const translation = (language, codePage) =>
  versionBlock(
    "VarFileInfo",
    Buffer.alloc(0),
    1,
    versionBlock(
      "Translation",
      Buffer.concat([word(language), word(codePage)]),
      0,
    ),
  );
const versionInfo = (language, codePage) => {
  const fixed = Buffer.alloc(52);
  fixed.writeUInt32LE(0xfeef04bd, 0);
  fixed.writeUInt32LE(0x10000, 4);
  return versionBlock(
    "VS_VERSION_INFO",
    fixed,
    0,
    translation(language, codePage),
  );
};

const resourceSection = (resources) => {
  const directory = (entries) => {
    const bytes = Buffer.alloc(16 + entries.length * 8);
    bytes.writeUInt16LE(entries.length, 14);
    entries.forEach(([id, target], index) => {
      bytes.writeUInt32LE(id, 16 + index * 8);
      bytes.writeUInt32LE(target >>> 0, 20 + index * 8);
    });
    return bytes;
  };
  const nested = 0x80000000;
  const count = resources.length;
  const names = 16 + count * 8;
  const languages = names + count * 24;
  const entries = languages + count * 24;
  let at = entries + count * 16;
  const placed = resources.map(({ bytes }) => {
    const start = at;
    at = (at + bytes.length + 3) & ~3;
    return start;
  });
  return Buffer.concat([
    directory(
      resources.map(({ type }, index) => [type, nested + names + index * 24]),
    ),
    ...resources.map((_, index) =>
      directory([[1, nested + languages + index * 24]]),
    ),
    ...resources.map((_, index) => directory([[0x409, entries + index * 16]])),
    ...resources.map(({ bytes }, index) =>
      Buffer.concat([
        dword(RESOURCE_RVA + placed[index]),
        dword(bytes.length),
        dword(0),
        dword(0),
      ]),
    ),
    ...resources.map(({ bytes }) => padded(bytes)),
  ]);
};

const headers = (stub, sections, wide) => {
  const bytes = Buffer.alloc(SECTION_BYTES);
  bytes.write("MZ");
  bytes.write(stub, 0x50, "ascii");
  const pe = 0x100;
  bytes.writeUInt32LE(pe, 0x3c);
  bytes.write("PE\0\0", pe);
  bytes.writeUInt16LE(wide ? 0x8664 : 0x14c, pe + 4);
  bytes.writeUInt16LE(sections.length, pe + 6);
  const optionalBytes = wide ? 0xf0 : 0xe0;
  bytes.writeUInt16LE(optionalBytes, pe + 20);
  bytes.writeUInt16LE(0x102, pe + 22);
  const optional = pe + 24;
  bytes.writeUInt16LE(wide ? 0x20b : 0x10b, optional);
  bytes.writeUInt32LE(TEXT_RVA, optional + 16);
  if (wide) bytes.writeBigUInt64LE(BigInt(WIDE_IMAGE_BASE), optional + 24);
  else bytes.writeUInt32LE(IMAGE_BASE, optional + 28);
  bytes.writeUInt32LE(PAGE, optional + 32);
  bytes.writeUInt32LE(0x200, optional + 36);
  bytes.writeUInt16LE(4, optional + 40);
  bytes.writeUInt16LE(4, optional + 48);
  bytes.writeUInt32LE(PAGE * 4, optional + 56);
  bytes.writeUInt32LE(SECTION_BYTES, optional + 60);
  bytes.writeUInt16LE(3, optional + 68);
  const directories = optional + optionalBytes - 16 * 8;
  bytes.writeUInt32LE(16, directories - 4);
  bytes.writeUInt32LE(RESOURCE_RVA, directories + 16);
  bytes.writeUInt32LE(SECTION_BYTES, directories + 20);
  sections.forEach(([name, rva, flags], index) => {
    const at = optional + optionalBytes + index * 40;
    bytes.write(name, at, "ascii");
    bytes.writeUInt32LE(SECTION_BYTES, at + 8);
    bytes.writeUInt32LE(rva, at + 12);
    bytes.writeUInt32LE(SECTION_BYTES, at + 16);
    bytes.writeUInt32LE(SECTION_BYTES * (index + 1), at + 20);
    bytes.writeUInt32LE(flags, at + 36);
  });
  return bytes;
};

export function buildDelphiStringsFixture({
  borland = true,
  wide = false,
} = {}) {
  const imageBase = wide ? WIDE_IMAGE_BASE : IMAGE_BASE;
  const text = Buffer.alloc(SECTION_BYTES);
  const addresses = placeLiterals(text, 0x100, imageBase);
  const data = Buffer.alloc(SECTION_BYTES);
  if (wide) {
    text[0] = 0xc3;
    data.writeBigUInt64LE(BigInt(addresses.pointed), 0x21);
    data.writeBigUInt64LE(BigInt(addresses.unused) + 0x100000000n, 0x40);
    data.writeUInt32LE(addresses.digit % 0x100000000, 0x60);
  } else {
    pushes([
      addresses.digit,
      addresses.cyrillic,
      addresses.declared,
      addresses.unicode,
      addresses.oem,
      addresses.latin,
      addresses.unsupported,
      addresses.misfit,
    ]).copy(text);
    data.writeUInt32LE(addresses.pointed, 0x21);
    const outer = 0x80;
    dword(-1).copy(data, outer);
    dword(0x20).copy(data, outer + 4);
    dword(-1).copy(data, outer + 0x18);
    dword(8).copy(data, outer + 0x1c);
    data.write("innermst", outer + 0x20, "ascii");
    addresses.outer = imageBase + DATA_RVA + outer + 8;
    addresses.inner = imageBase + DATA_RVA + outer + 0x20;
    data.writeUInt32LE(addresses.outer, 0x100);
    data.writeUInt32LE(addresses.inner, 0x104);
  }
  const resources = Buffer.alloc(SECTION_BYTES);
  resourceSection([
    { type: 10, bytes: versionInfo(0x0409, 1253) },
    { type: 16, bytes: versionInfo(0x0419, 1251) },
  ]).copy(resources);
  resources.writeUInt32LE(addresses.unused % 0x100000000, 0x3f0);
  return {
    addresses,
    entry: imageBase + TEXT_RVA,
    bytes: Buffer.concat([
      headers(
        borland ? BORLAND_STUB : OTHER_STUB,
        [
          [".text", TEXT_RVA, 0x60000020],
          [".data", DATA_RVA, 0xc0000040],
          [".rsrc", RESOURCE_RVA, 0x40000040],
        ],
        wide,
      ),
      text,
      data,
      resources,
    ]),
  };
}
