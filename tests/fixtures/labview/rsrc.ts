import { deflateSync } from "node:zlib";
import { uint32BE } from "../../../src/native/BinaryInteger.fixture.js";

export interface BlockFixture {
  readonly ident: string;
  readonly sections: readonly Buffer[];
}

export const buildLabviewRsrc = (
  blocks: readonly BlockFixture[],
  names: readonly string[] = [],
): Buffer => {
  const dataParts: Buffer[] = [];
  const sectionArrays: Buffer[] = [];
  let dataLength = 0;
  for (const block of blocks) {
    const starts: Buffer[] = [];
    for (const section of block.sections) {
      const at = dataLength;
      dataParts.push(uint32BE(section.length), section);
      dataLength += 4 + section.length;
      const pad = (4 - (dataLength % 4)) % 4;
      if (pad > 0) {
        dataParts.push(Buffer.alloc(pad));
        dataLength += pad;
      }
      const start = Buffer.alloc(20);
      start.writeInt32BE(0, 0);
      start.writeUInt32BE(names.length > 0 ? 0 : 0xffffffff, 4);
      start.writeUInt32BE(0, 8);
      start.writeUInt32BE(at, 12);
      start.writeUInt32BE(0, 16);
      starts.push(start);
    }
    sectionArrays.push(Buffer.concat(starts));
  }
  const data = Buffer.concat(dataParts);
  const dataOffset = 32;
  const infoOffset = dataOffset + data.length;
  const headersLength = 12 * blocks.length;
  const blockHeaders: Buffer[] = [];
  let cursor = 4 + headersLength;
  for (let index = 0; index < blocks.length; index += 1) {
    const header = Buffer.alloc(12);
    header.write(blocks[index]?.ident ?? "????", 0, 4, "latin1");
    header.writeUInt32BE((blocks[index]?.sections.length ?? 1) - 1, 4);
    header.writeUInt32BE(cursor, 8);
    blockHeaders.push(header);
    cursor += sectionArrays[index]?.length ?? 0;
  }
  const nameBytes = Buffer.concat(
    names.map((name) => {
      const bytes = Buffer.from(name, "latin1");
      return Buffer.concat([Buffer.from([bytes.length]), bytes]);
    }),
  );
  const blockInfo = Buffer.concat([
    uint32BE(blocks.length - 1),
    ...blockHeaders,
    ...sectionArrays,
    nameBytes,
  ]);
  const listHeader = Buffer.alloc(20);
  listHeader.writeUInt32BE(0, 0);
  listHeader.writeUInt32BE(0, 4);
  listHeader.writeUInt32BE(32, 8);
  const blockInfoFromInfo = 32 + listHeader.length;
  listHeader.writeUInt32BE(blockInfoFromInfo, 12);
  listHeader.writeUInt32BE(
    blockInfoFromInfo + blockInfo.length - nameBytes.length,
    16,
  );
  const infoLength = 32 + listHeader.length + blockInfo.length;
  const header = (): Buffer => {
    const bytes = Buffer.alloc(32);
    bytes.write("RSRC\r\n", 0, 6, "latin1");
    bytes.writeUInt16BE(3, 6);
    bytes.write("LVAR", 8, 4, "latin1");
    bytes.write("LBVW", 12, 4, "latin1");
    bytes.writeUInt32BE(infoOffset, 16);
    bytes.writeUInt32BE(infoLength, 20);
    bytes.writeUInt32BE(dataOffset, 24);
    bytes.writeUInt32BE(data.length, 28);
    return bytes;
  };
  return Buffer.concat([header(), data, header(), listHeader, blockInfo]);
};

export const labviewZlibSection = (content: string | Buffer): Buffer => {
  const bytes =
    typeof content === "string" ? Buffer.from(content, "latin1") : content;
  const encoded = deflateSync(bytes);
  return Buffer.concat([uint32BE(bytes.length), encoded]);
};

export const labviewVersionSection = (version = "11.0"): Buffer => {
  const [majorText = "0", minorText = "0"] = version.split(".");
  const major = Number(majorText);
  const minor = Number(minorText);
  const word =
    (((major / 10) & 0x0f) << 28) |
    ((major % 10) << 24) |
    ((minor & 0x0f) << 20);
  const bytes = Buffer.alloc(8);
  bytes.writeUInt32BE(word >>> 0, 0);
  return bytes;
};

export const labviewContainer = (): Buffer =>
  buildLabviewRsrc([
    { ident: "vers", sections: [labviewVersionSection()] },
    {
      ident: "DFDS",
      sections: [labviewZlibSection("hello"), Buffer.from("raw!")],
    },
  ]);
