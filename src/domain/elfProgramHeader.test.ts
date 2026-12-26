import { expect, it } from "vitest";
import {
  admitElfLoadSegment,
  readElfProgramHeader,
} from "./elfProgramHeader.js";

import {
  elfHeaderRecordFixture,
  elfRecordFormats,
} from "./elfRecords.fixture.js";

it.each(elfRecordFormats)(
  "preserves exact ELF$bits raw program fields (littleEndian=$littleEndian)",
  ({ bits, littleEndian }) => {
    const wide = bits === 64;
    const length = wide ? 56 : 32;
    const { backing, bytes, view, values } = elfHeaderRecordFixture(
      length,
      wide,
    );
    view.setUint32(0, 0xfedcba98, littleEndian);
    view.setUint32(wide ? 4 : 24, 0x89abcdef, littleEndian);
    const offsets = wide ? [8, 16, 24, 32, 40, 48] : [4, 8, 12, 16, 20, 28];
    values.forEach((value, index) => {
      if (wide) view.setBigUint64(offsets[index]!, value, littleEndian);
      else view.setUint32(offsets[index]!, Number(value), littleEndian);
    });
    const before = Buffer.from(backing);
    const parsed = readElfProgramHeader(
      new Uint8Array(backing.buffer, bytes.byteOffset, length + 5),
      bits,
      littleEndian,
    );
    expect(backing.equals(before)).toBe(true);
    backing.fill(0);
    expect(parsed).toEqual({
      ok: true,
      value: {
        type: 0xfedcba98,
        flags: 0x89abcdef,
        offset: values[0],
        virtualAddress: values[1],
        physicalAddress: values[2],
        fileSize: values[3],
        memorySize: values[4],
        alignment: values[5],
      },
    });
  },
);

it.each(elfRecordFormats)(
  "refuses each incomplete ELF$bits program record (littleEndian=$littleEndian)",
  ({ bits, littleEndian }) => {
    const length = bits === 64 ? 56 : 32;
    const backing = Buffer.alloc(length + 7);
    for (let observed = 0; observed < length; observed++)
      expect(
        readElfProgramHeader(
          backing.subarray(7, 7 + observed),
          bits,
          littleEndian,
        ),
      ).toEqual({
        ok: false,
        error: {
          kind: "truncated",
          message: expect.stringContaining("truncated"),
          extent: { availableBytes: observed, requiredBytes: length },
        },
      });
  },
);

it("admits load sizes only within the file-backed and address limits", () => {
  const segment = { virtualAddress: 0x1000n, memorySize: 16n, fileSize: 16n };
  expect(admitElfLoadSegment(segment, 64).ok).toBe(true);
  expect(admitElfLoadSegment({ ...segment, fileSize: 17n }, 64).ok).toBe(false);
  expect(
    admitElfLoadSegment({ ...segment, virtualAddress: 0xfffffff8n }, 32).ok,
  ).toBe(false);
});
