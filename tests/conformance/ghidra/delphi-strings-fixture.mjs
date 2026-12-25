const IMAGE_BASE = 0x400000;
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
  pointed: { length: 8, text: Buffer.from("clMaroon") },
  unused: { length: 6, text: Buffer.from("unused") },
  misfit: { length: 3, text: Buffer.from("misfit") },
};

const placeLiterals = (text, start) => {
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
    addresses[name] = IMAGE_BASE + TEXT_RVA + at + header.length;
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

const headers = (stub, sections) => {
  const bytes = Buffer.alloc(SECTION_BYTES);
  bytes.write("MZ");
  bytes.write(stub, 0x50, "ascii");
  const pe = 0x100;
  bytes.writeUInt32LE(pe, 0x3c);
  bytes.write("PE\0\0", pe);
  bytes.writeUInt16LE(0x14c, pe + 4);
  bytes.writeUInt16LE(sections.length, pe + 6);
  bytes.writeUInt16LE(0xe0, pe + 20);
  bytes.writeUInt16LE(0x102, pe + 22);
  const optional = pe + 24;
  bytes.writeUInt16LE(0x10b, optional);
  bytes.writeUInt32LE(TEXT_RVA, optional + 16);
  bytes.writeUInt32LE(IMAGE_BASE, optional + 28);
  bytes.writeUInt32LE(PAGE, optional + 32);
  bytes.writeUInt32LE(0x200, optional + 36);
  bytes.writeUInt16LE(4, optional + 40);
  bytes.writeUInt16LE(4, optional + 48);
  bytes.writeUInt32LE(PAGE * 4, optional + 56);
  bytes.writeUInt32LE(SECTION_BYTES, optional + 60);
  bytes.writeUInt16LE(3, optional + 68);
  bytes.writeUInt32LE(16, optional + 92);
  sections.forEach(([name, rva, flags], index) => {
    const at = optional + 0xe0 + index * 40;
    bytes.write(name, at, "ascii");
    bytes.writeUInt32LE(SECTION_BYTES, at + 8);
    bytes.writeUInt32LE(rva, at + 12);
    bytes.writeUInt32LE(SECTION_BYTES, at + 16);
    bytes.writeUInt32LE(SECTION_BYTES * (index + 1), at + 20);
    bytes.writeUInt32LE(flags, at + 36);
  });
  return bytes;
};

export function buildDelphiStringsFixture({ borland = true } = {}) {
  const text = Buffer.alloc(SECTION_BYTES);
  const addresses = placeLiterals(text, 0x100);
  pushes([
    addresses.digit,
    addresses.cyrillic,
    addresses.declared,
    addresses.unicode,
    addresses.misfit,
  ]).copy(text);
  const data = Buffer.alloc(SECTION_BYTES);
  data.writeUInt32LE(addresses.pointed, 0x21);
  const resources = Buffer.alloc(SECTION_BYTES);
  resources.write("Translation\0", 0x20, "utf16le");
  resources.writeUInt16LE(0x0419, 0x38);
  resources.writeUInt16LE(1251, 0x3a);
  resources.writeUInt32LE(addresses.unused, 0x40);
  return {
    addresses,
    entry: IMAGE_BASE + TEXT_RVA,
    bytes: Buffer.concat([
      headers(borland ? BORLAND_STUB : OTHER_STUB, [
        [".text", TEXT_RVA, 0x60000020],
        [".data", DATA_RVA, 0xc0000040],
        [".rsrc", RESOURCE_RVA, 0x40000040],
      ]),
      text,
      data,
      resources,
    ]),
  };
}
