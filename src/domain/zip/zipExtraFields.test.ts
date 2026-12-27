import { expect, it } from "vitest";
import { BinaryReader } from "../binaryContainer.js";
import { ZIP_EXTRA_FIELD, lastZipExtraField } from "./zipExtraFields.js";

const field = (id: number, data: Buffer) => {
  const header = Buffer.alloc(ZIP_EXTRA_FIELD.headerBytes);
  header.writeUInt16LE(id, ZIP_EXTRA_FIELD.idOffset);
  header.writeUInt16LE(data.length, ZIP_EXTRA_FIELD.sizeOffset);
  return Buffer.concat([header, data]);
};

const read = (bytes: Buffer) =>
  lastZipExtraField(
    new BinaryReader(bytes, true, "zip"),
    0,
    bytes.length,
    ZIP_EXTRA_FIELD.unicodePath,
  );

it("rejects a trailing partial extra-field header", () => {
  const bytes = Buffer.concat([field(0x7075, Buffer.of(1)), Buffer.of(0, 0)]);
  expect(read(bytes)).toEqual({ ok: false, error: "overrun" });
});

it("selects the last complete field when the extra data ends on a boundary", () => {
  const bytes = Buffer.concat([
    field(0x7075, Buffer.of(1)),
    field(0x7075, Buffer.of(2, 3)),
  ]);
  expect(read(bytes)).toEqual({
    ok: true,
    value: { start: 9, end: 11 },
  });
});
