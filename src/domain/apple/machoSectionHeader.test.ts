import { expect, it } from "vitest";
import {
  admitMachoSectionPayload,
  readMachoSectionHeader,
} from "./machoSectionHeader.js";

const formats = [
  { wide: false, littleEndian: false, headerSize: 68 },
  { wide: false, littleEndian: true, headerSize: 68 },
  { wide: true, littleEndian: false, headerSize: 80 },
  { wide: true, littleEndian: true, headerSize: 80 },
] as const;

it.each(formats)(
  "preserves raw section facts and bounds (wide=$wide, littleEndian=$littleEndian)",
  ({ wide, littleEndian, headerSize }) => {
    const backing = Buffer.alloc(headerSize + 19, 0xa5);
    const bytes = backing.subarray(7, 7 + headerSize);
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const names = Buffer.from([
      0x5f, 0x80, 0xff, 0, 0xe9, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11,
    ]);
    names.copy(bytes, 0);
    const segmentNames = Buffer.from("__DATA\0trailing!", "latin1");
    segmentNames.copy(bytes, 16);
    const address = wide ? 0xfedcba9876543210n : 0xfedcba98n;
    const size = wide ? 0xffffffffffffffffn : 0xffffffffn;
    if (wide) {
      view.setBigUint64(32, address, littleEndian);
      view.setBigUint64(40, size, littleEndian);
    } else {
      view.setUint32(32, Number(address), littleEndian);
      view.setUint32(36, Number(size), littleEndian);
    }
    view.setUint32(wide ? 48 : 40, 0xffffffff, littleEndian);
    view.setUint32(wide ? 52 : 44, 0x10203040, littleEndian);
    view.setUint32(wide ? 56 : 48, 0x12345678, littleEndian);
    view.setUint32(wide ? 60 : 52, 0x9abcdef0, littleEndian);
    view.setUint32(wide ? 64 : 56, 0x89abcdef, littleEndian);
    view.setUint32(wide ? 68 : 60, 0x10293847, littleEndian);
    view.setUint32(wide ? 72 : 64, 0xfedcb012, littleEndian);
    const reserved3 = littleEndian ? 0x40302010 : 0;
    if (wide) view.setUint32(76, reserved3, littleEndian);
    const expectedSegmentName = Buffer.from(bytes.subarray(16, 32));
    const before = Buffer.from(backing);
    const parsed = readMachoSectionHeader(
      backing.subarray(7),
      wide,
      littleEndian,
    );
    const exact = readMachoSectionHeader(bytes, wide, littleEndian);
    for (let length = 0; length < headerSize; length++)
      expect(
        readMachoSectionHeader(
          backing.subarray(7, 7 + length),
          wide,
          littleEndian,
        ),
      ).toEqual({
        ok: false,
        error: {
          kind: "truncated",
          message: expect.stringContaining(
            `${String(length)} bytes available, ${String(headerSize)} required`,
          ),
        },
      });
    expect(backing.equals(before)).toBe(true);
    if (!parsed.ok) throw new Error(parsed.error.message);
    backing.fill(0);
    expect(exact).toEqual(parsed);
    const { nameBytes, segmentNameBytes, ...facts } = parsed.value;
    expect(nameBytes.equals(names)).toBe(true);
    expect(segmentNameBytes.equals(expectedSegmentName)).toBe(true);
    expect(facts).toEqual({
      address,
      size,
      offset: 0xffffffff,
      alignmentExponent: 0x10203040,
      relocationOffset: 0x12345678,
      relocationCount: 0x9abcdef0,
      flags: 0x89abcdef,
      reserved1: 0x10293847,
      reserved2: 0xfedcb012,
      ...(wide ? { reserved3 } : {}),
    });
  },
);

it.each([
  ["inside", { size: 16n, offset: 8, flags: 0 }, true],
  ["ending at EOF", { size: 16n, offset: 24, flags: 0 }, true],
  ["past EOF", { size: 1n, offset: 41, flags: 0 }, false],
  ["straddling EOF", { size: 17n, offset: 24, flags: 0 }, false],
  ["huge", { size: 0xffffffffffffffffn, offset: 0, flags: 0 }, false],
  ["empty", { size: 0n, offset: 0xffffffff, flags: 0 }, true],
  ["zero-fill", { size: 99n, offset: 0xffffffff, flags: 1 }, true],
  ["GB zero-fill", { size: 99n, offset: 0xffffffff, flags: 0xc }, true],
  ["thread-local zero-fill", { size: 99n, offset: 0, flags: 0x12 }, true],
] as const)(
  "admits a %s section payload against a 40-byte image",
  (_l, section, ok) => {
    expect(admitMachoSectionPayload(section, 40).ok).toBe(ok);
  },
);
