import { expect, it } from "vitest";
import { hasMachoMagic, readMachoHeaderPrefixFacts } from "./machoContainer.js";
import {
  claimsExecutableHeader,
  parseExecutableHeader,
} from "../binaryTarget.js";
import {
  decodeMachoFixedWordFields,
  MachoLoadCommandCursor,
  readMachoHeaderDeclarations,
  readMachoLinkeditDataCommand,
  readMachoLoadCommandDeclarations,
  readMachoLoadCommandTableHeader,
  readMachoSymtabCommand,
} from "./machoLoadCommands.js";

it.each([
  { magic: 0xfeedface, wide: false, littleEndian: false },
  { magic: 0xcefaedfe, wide: false, littleEndian: true },
  { magic: 0xfeedfacf, wide: true, littleEndian: false },
  { magic: 0xcffaedfe, wide: true, littleEndian: true },
])(
  "separates common header observations from full header and table admission ($magic)",
  ({ magic, wide, littleEndian }) => {
    const backing = Buffer.alloc(43, 0xa5);
    const bytes = backing.subarray(7, 35);
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    view.setUint32(0, magic, false);
    view.setUint32(4, 0xfedcba98, littleEndian);
    view.setUint32(8, 0x89abcdef, littleEndian);
    view.setUint32(12, 0xffffffff, littleEndian);
    view.setUint32(16, 0x80000001, littleEndian);
    view.setUint32(20, 0xffffffff, littleEndian);
    view.setUint32(24, 0x01200085, littleEndian);
    const expected = {
      headerSize: wide ? 32 : 28,
      wide,
      littleEndian,
      commandCount: 0x80000001,
      commandBytes: 0xffffffff,
      fileType: 0xffffffff,
      flags: 0x01200085,
      identity: { cpuType: 0xfedcba98, cpuSubtype: 0x89abcdef },
    };
    const format = { wide, littleEndian, headerSize: wide ? 32 : 28 };
    for (const length of [0, 3, 4, 11, 12, 27]) {
      const prefix = bytes.subarray(0, length);
      expect(hasMachoMagic(prefix)).toBe(length >= 4);
      expect(readMachoHeaderPrefixFacts(prefix)).toEqual({
        magic: length < 4 ? null : magic,
        format: length < 4 ? null : format,
        identity: length < 12 ? null : expected.identity,
      });
      expect(readMachoHeaderDeclarations(prefix, 32)).toEqual(
        length < 4
          ? { ok: true, value: null }
          : {
              ok: false,
              error: {
                message: `truncated Mach-O header: a ${wide ? 64 : 32}-bit header needs ${format.headerSize} bytes; the file has 32`,
                extent: {
                  availableBytes: length,
                  requiredBytes: format.headerSize,
                },
              },
            },
      );
    }
    expect(claimsExecutableHeader(bytes.subarray(0, 4))).toBe(true);
    expect(parseExecutableHeader(bytes.subarray(0, 4), "arm64")).toEqual({
      ok: false,
      error: "truncated or unsupported binary header",
    });
    expect(readMachoHeaderDeclarations(bytes, 32)).toEqual({
      ok: true,
      value: expected,
    });
    expect(readMachoLoadCommandDeclarations(bytes, 32)).toEqual(
      wide
        ? {
            ok: false,
            error: {
              message:
                "truncated Mach-O header: a 64-bit header needs 32 bytes; the file has 32",
              extent: { availableBytes: 28, requiredBytes: 32 },
            },
          }
        : { ok: true, value: expected },
    );
    const complete = backing.subarray(7, wide ? 39 : 35);
    expect(readMachoLoadCommandDeclarations(complete, 32)).toEqual({
      ok: true,
      value: expected,
    });
    expect(readMachoLoadCommandTableHeader(complete, 32)).toMatchObject({
      ok: false,
    });
  },
);

it.each([
  0xcafebabe, 0xcafebabf, 0xbebafeca, 0xbfbafeca, 0x7f454c46, 0xffffffff,
])(
  "retains raw non-thin magic %s without thin format or CPU claims",
  (magic) => {
    const bytes = Buffer.alloc(12, 0xff);
    bytes.writeUInt32BE(magic, 0);
    expect(hasMachoMagic(bytes.subarray(0, 4))).toBe(
      magic !== 0x7f454c46 && magic !== 0xffffffff,
    );
    expect(readMachoHeaderPrefixFacts(bytes)).toEqual({
      magic,
      format: null,
      identity: null,
    });
    expect(readMachoHeaderDeclarations(bytes, bytes.length)).toEqual({
      ok: true,
      value: null,
    });
  },
);

it.each([false, true])(
  "keeps linkedit range fields and rejects incomplete layouts (little-endian=%s)",
  (littleEndian) => {
    const body = Buffer.alloc(16);
    const fields = new DataView(body.buffer, body.byteOffset, body.byteLength);
    fields.setUint32(8, 0x1234, littleEndian);
    fields.setUint32(12, 0x56, littleEndian);
    expect(readMachoLinkeditDataCommand(0x1d, body, littleEndian)).toEqual({
      dataOffset: 0x1234,
      dataSize: 0x56,
    });
    expect(
      readMachoLinkeditDataCommand(0x1d, body.subarray(0, 15), littleEndian),
    ).toBeNull();
    expect(
      readMachoLinkeditDataCommand(0x2, Buffer.alloc(24), littleEndian),
    ).toBeNull();
  },
);

it("reads symtab fields through the shared fixed-word decoder", () => {
  const body = Buffer.alloc(24);
  body.writeUInt32BE(0x2, 0);
  body.writeUInt32BE(24, 4);
  body.writeUInt32BE(0x100, 8);
  body.writeUInt32BE(3, 12);
  body.writeUInt32BE(0x200, 16);
  body.writeUInt32BE(0x40, 20);
  const fields = { symoff: 0x100, nsyms: 3, stroff: 0x200, strsize: 0x40 };
  expect(readMachoSymtabCommand(body, false)).toEqual(fields);
  expect(decodeMachoFixedWordFields(0x2, body.subarray(8), false)).toEqual(
    fields,
  );
  expect(readMachoSymtabCommand(body.subarray(0, 23), false)).toBeNull();
  expect(decodeMachoFixedWordFields(0x19, body.subarray(8), false)).toBe(
    undefined,
  );
});

it.each([
  [12, 8, 4],
  [16, 3, 3],
] as const)(
  "bounds command headers by both the %i-byte table and %i-byte window",
  (commandBytes, window, availableBytes) => {
    const cursor = new MachoLoadCommandCursor({
      commandBytes,
      commandCount: 2,
      wide: false,
      littleEndian: true,
    });
    const first = Buffer.alloc(8);
    first.writeUInt32LE(8, 4);
    expect(cursor.read(first).ok).toBe(true);
    expect(cursor.read(Buffer.alloc(window))).toMatchObject({
      ok: false,
      error: {
        kind: "truncated",
        offset: 8,
        extent: { availableBytes, requiredBytes: 8 },
      },
    });
    expect(cursor.nextOffset).toBe(8);
  },
);
it("distinguishes an invalid cmdsize from missing command bytes", () => {
  const cursor = new MachoLoadCommandCursor({
    commandBytes: 8,
    commandCount: 1,
    wide: true,
    littleEndian: true,
  });
  expect(cursor.read(Buffer.alloc(8))).toMatchObject({
    ok: false,
    error: {
      kind: "malformed",
      offset: 0,
      message: expect.stringContaining("invalid cmdsize 0"),
    },
  });
});
