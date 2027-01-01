import { deflateSync } from "node:zlib";
import { pe } from "../../domain/binaryTarget.fixture.js";
import {
  marshalInt32 as int32,
  marshalSmallTuple as smallTuple,
  pythonPycFixture,
  pythonPycHeader,
} from "../../python/PythonPyc.fixture.js";

export const CARCHIVE_COOKIE_MAGIC = Buffer.from("4d45490c0b0a0b0e", "hex");

export const PYTHON_39_MAGIC = Buffer.from("610d0d0a", "hex");

const ELF_PREFIX = (() => {
  const bytes = Buffer.alloc(64);
  bytes.writeUInt32LE(0x464c457f, 0);
  bytes[4] = 2;
  bytes[5] = 1;
  bytes[6] = 1;
  bytes.writeUInt16LE(2, 16);
  bytes.writeUInt16LE(62, 18);
  bytes.writeUInt32LE(1, 20);
  bytes.writeUInt16LE(64, 52);
  return bytes;
})();

export interface CArchiveFixtureMember {
  readonly name: string;
  readonly typeCode: string;
  readonly payload: Buffer;
  readonly compress: boolean;
  readonly compressedSuffix?: Buffer;
  readonly declaredUncompressedSize?: number;
  readonly gapBefore?: number;
}

export const cArchiveExecutable = (input: {
  readonly carrier?: "elf" | "pe";
  readonly peHeaderOffset?: number;
  readonly layout: "2.0" | "2.1";
  readonly pythonVersion: number;
  readonly pythonLibrary?: string;
  readonly members: readonly CArchiveFixtureMember[];
  readonly trailer?: Buffer;
  readonly tocBytes?: Buffer;
}): Buffer => {
  const payloads: Buffer[] = [];
  const entries: Buffer[] = [];
  let dataLength = 0;
  for (const member of input.members) {
    if ((member.gapBefore ?? 0) > 0) {
      payloads.push(Buffer.alloc(member.gapBefore ?? 0, 0x41));
      dataLength += member.gapBefore ?? 0;
    }
    const stored = member.compress
      ? Buffer.concat([
          deflateSync(member.payload),
          member.compressedSuffix ?? Buffer.alloc(0),
        ])
      : member.payload;
    entries.push(
      tocEntry({
        name: member.name,
        typeCode: member.typeCode,
        offset: dataLength,
        compressedSize: stored.length,
        uncompressedSize:
          member.declaredUncompressedSize ?? member.payload.length,
        flag: member.compress ? 1 : 0,
      }),
    );
    payloads.push(stored);
    dataLength += stored.length;
  }
  const toc = input.tocBytes ?? Buffer.concat(entries);
  const cookie = cookieBytes({
    layout: input.layout,
    pythonVersion: input.pythonVersion,
    pythonLibrary: input.pythonLibrary,
    tocOffset: dataLength,
    tocLength: toc.length,
  });
  return Buffer.concat([
    input.carrier === "pe"
      ? pe(0x8664, input.peHeaderOffset ?? 64)
      : ELF_PREFIX,
    ...payloads,
    toc,
    cookie,
    input.trailer ?? Buffer.alloc(0),
  ]);
};

export const cArchiveBytecodeExecutable = () => {
  const timestampPyc = pythonPycFixture("py38", {
    magic: 3439,
    header: { mtime: 123, sourceSize: 456 },
  });
  const hashPyc = pythonPycFixture("py38", {
    magic: 3439,
    header: { flags: 3, sourceHash: Buffer.from("0102030405060708", "hex") },
  });
  const modern = pythonPycFixture("py38", { magic: 3439, flaggedCode: true });
  const modules = [
    {
      name: "legacy-stored",
      typeCode: "m",
      payload: timestampPyc,
      compress: false,
      bytes: timestampPyc,
      derived: false,
    },
    {
      name: "legacy-compressed",
      typeCode: "m",
      payload: hashPyc,
      compress: true,
      bytes: hashPyc,
      derived: false,
    },
    {
      name: "legacy-package",
      typeCode: "M",
      payload: timestampPyc,
      compress: true,
      bytes: timestampPyc,
      derived: false,
    },
    {
      name: "modern-module",
      typeCode: "m",
      payload: modern.subarray(16),
      compress: true,
      bytes: modern,
      derived: true,
    },
    {
      name: "modern-package",
      typeCode: "M",
      payload: timestampPyc.subarray(16),
      compress: false,
      bytes: Buffer.concat([pythonPycHeader(3439), timestampPyc.subarray(16)]),
      derived: true,
    },
    {
      name: "script",
      typeCode: "s",
      payload: modern.subarray(16),
      compress: true,
      bytes: modern,
      derived: true,
    },
  ];
  return {
    modules,
    archive: cArchiveExecutable({
      layout: "2.1",
      pythonVersion: 310,
      members: [
        ...modules,
        storedPyzMember({
          magic: timestampPyc.subarray(0, 4),
          modules: [],
        }),
      ],
    }),
  };
};

export const cookieRangeOutsideFile = (): Buffer => {
  const cookie = Buffer.alloc(88);
  CARCHIVE_COOKIE_MAGIC.copy(cookie, 0);
  cookie.writeUInt32BE(200, 8);
  cookie.writeUInt32BE(80, 12);
  cookie.writeUInt32BE(32, 16);
  cookie.writeUInt32BE(314, 20);
  return Buffer.concat([ELF_PREFIX, cookie]);
};

export const PYZ_FIXTURE_HEADER_BYTES = 17;

export const pyzArchive = (input: {
  readonly magic: Buffer;
  readonly modules: readonly PyzFixtureModule[];
  readonly toc?: Buffer;
}): Buffer => {
  const blobs: Buffer[] = [];
  const entries: Buffer[] = [];
  let offset = PYZ_FIXTURE_HEADER_BYTES;
  for (const module of input.modules) {
    const compressed =
      module.typeCode === 3 && module.legacyNamespacePayload !== true
        ? Buffer.alloc(0)
        : Buffer.concat([
            deflateSync(module.body),
            module.compressedSuffix ?? Buffer.alloc(0),
          ]);
    if (module.unlisted !== true)
      entries.push(marshalPair(module, offset, compressed.length));
    if (compressed.length > 0) {
      blobs.push(compressed);
      offset += compressed.length;
    }
  }
  const toc = input.toc ?? marshalList(entries);
  const header = Buffer.alloc(PYZ_FIXTURE_HEADER_BYTES);
  Buffer.from("PYZ\0").copy(header, 0);
  input.magic.copy(header, 4, 0, 4);
  header.writeUInt32BE(offset, 8);
  return Buffer.concat([header, ...blobs, toc]);
};

export const storedMember = (
  name: string,
  typeCode: string,
  payload: Buffer = Buffer.alloc(0),
): CArchiveFixtureMember => ({ name, typeCode, payload, compress: false });

export const storedPyzMember = (
  input: Parameters<typeof pyzArchive>[0],
): CArchiveFixtureMember => storedMember("PYZ.pyz", "z", pyzArchive(input));

export const python309Archive = (
  ...members: readonly CArchiveFixtureMember[]
): Buffer => cArchiveExecutable({ layout: "2.1", pythonVersion: 309, members });

export interface PyzFixtureModule {
  readonly internedName?: boolean;
  readonly legacyNamespacePayload?: boolean;
  readonly unlisted?: boolean;
  readonly compressedSuffix?: Buffer;
  readonly name: string | Buffer;
  readonly typeCode: number;
  readonly body: Buffer;
}

const tocEntry = (input: {
  readonly name: string;
  readonly typeCode: string;
  readonly offset: number;
  readonly compressedSize: number;
  readonly uncompressedSize: number;
  readonly flag: number;
}): Buffer => {
  const name = Buffer.from(input.name, "utf8");
  const length = Math.ceil((18 + name.length + 1) / 16) * 16;
  const bytes = Buffer.alloc(length);
  bytes.writeUInt32BE(length, 0);
  bytes.writeUInt32BE(input.offset, 4);
  bytes.writeUInt32BE(input.compressedSize, 8);
  bytes.writeUInt32BE(input.uncompressedSize, 12);
  bytes[16] = input.flag;
  bytes[17] = input.typeCode.charCodeAt(0);
  name.copy(bytes, 18);
  return bytes;
};

const cookieBytes = (input: {
  readonly layout: "2.0" | "2.1";
  readonly pythonVersion: number;
  readonly pythonLibrary: string | undefined;
  readonly tocOffset: number;
  readonly tocLength: number;
}): Buffer => {
  const size = input.layout === "2.1" ? 88 : 24;
  const bytes = Buffer.alloc(size);
  CARCHIVE_COOKIE_MAGIC.copy(bytes, 0);
  bytes.writeUInt32BE(input.tocOffset + input.tocLength + size, 8);
  bytes.writeUInt32BE(input.tocOffset, 12);
  bytes.writeUInt32BE(input.tocLength, 16);
  bytes.writeUInt32BE(input.pythonVersion, 20);
  if (input.pythonLibrary !== undefined)
    Buffer.from(input.pythonLibrary, "utf8").copy(bytes, 24);
  return bytes;
};

const marshalList = (items: readonly Buffer[]): Buffer => {
  const count = Buffer.alloc(4);
  count.writeInt32LE(items.length, 0);
  return Buffer.concat([Buffer.from([0x5b]), count, ...items]);
};

const marshalPair = (
  module: PyzFixtureModule,
  offset: number,
  length: number,
): Buffer =>
  smallTuple([
    marshalString(module.name, module.internedName === true),
    smallTuple([int32(module.typeCode), int32(offset), int32(length)]),
  ]);

const marshalString = (text: string | Buffer, interned: boolean): Buffer => {
  const body = Buffer.isBuffer(text) ? text : Buffer.from(text, "utf8");
  if (!interned && body.length <= 255 && body.every((byte) => byte < 0x80))
    return Buffer.concat([Buffer.from([0x7a, body.length]), body]);
  const length = Buffer.alloc(4);
  length.writeUInt32LE(body.length);
  return Buffer.concat([Buffer.from([interned ? 0xf4 : 0x75]), length, body]);
};
