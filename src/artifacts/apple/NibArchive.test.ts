import { describe, expect, it } from "vitest";

import { decodeNibArchive } from "./NibArchive.js";
import { InterfaceBuilderDecodeBudget } from "./InterfaceBuilderDecodeBudget.js";
import { encodeNibArchiveFixture as encodeArchive } from "./NibArchive.fixture.js";
import { ParseFailureError } from "../../domain/parseFailure.js";

const singleObjectArchive = (
  className: string,
  values: Parameters<typeof encodeArchive>[0]["objects"][number]["values"],
): Buffer =>
  encodeArchive({ classes: [className], objects: [{ classIndex: 0, values }] });

const archiveWithOverlappingObjectRanges = (objectCount: number): Buffer => {
  const objectRecords = Buffer.alloc(objectCount * 3);
  for (let index = 0; index < objectCount; index += 1)
    objectRecords.set([0x80, 0x80, 0x81], index * 3);
  const keys = Buffer.from([0x81, 0x78]);
  const values = Buffer.from([0x80, 10, 0, 0, 0, 0]);
  const className = Buffer.from("NSObject");
  const classes = Buffer.concat([
    Buffer.from([className.length]),
    Buffer.from([0x80]),
    className,
  ]);
  const objectsOffset = 50;
  const keysOffset = objectsOffset + objectRecords.length;
  const valuesOffset = keysOffset + keys.length;
  const classesOffset = valuesOffset + values.length;
  const header = Buffer.alloc(50);
  header.write("NIBArchive", 0, "ascii");
  header.writeUInt32LE(1, 10);
  header.writeUInt32LE(10, 14);
  header.writeUInt32LE(objectCount, 18);
  header.writeUInt32LE(objectsOffset, 22);
  header.writeUInt32LE(1, 26);
  header.writeUInt32LE(keysOffset, 30);
  header.writeUInt32LE(1, 34);
  header.writeUInt32LE(valuesOffset, 38);
  header.writeUInt32LE(1, 42);
  header.writeUInt32LE(classesOffset, 46);
  return Buffer.concat([header, objectRecords, keys, values, classes]);
};

describe("NIBArchive decoder", () => {
  it("preserves non-finite and negative-zero real values for typed projection", () => {
    const values = decodeNibArchive(
      singleObjectArchive("NSObject", {
        nan: { float32: Number.NaN },
        positive: { float32: Number.POSITIVE_INFINITY },
        negative: { float64: Number.NEGATIVE_INFINITY },
        negativeZero32: { float32: -0 },
        negativeZero64: { float64: -0 },
        nil: null,
      }),
    ).objects[0]?.values;
    expect(Number.isNaN(values?.nan)).toBe(true);
    expect(values?.positive).toBe(Number.POSITIVE_INFINITY);
    expect(values?.negative).toBe(Number.NEGATIVE_INFINITY);
    expect(Object.is(values?.negativeZero32, -0)).toBe(true);
    expect(Object.is(values?.negativeZero64, -0)).toBe(true);
    expect(values?.nil).toBeNull();
  });

  it("keeps leading U+FEFF in length-prefixed keys and class names", () => {
    const archive = singleObjectArchive("\uFEFFWidget", {
      count: 1,
      "\uFEFFcount": 2,
    });
    expect(decodeNibArchive(archive).objects).toEqual([
      {
        id: 0,
        class_name: "\uFEFFWidget",
        values: { count: 1, "\uFEFFcount": 2 },
      },
    ]);
    const invalid = Buffer.from(archive);
    invalid[invalid.indexOf(Buffer.from("\uFEFFcount"))] = 0xff;
    expect(() => decodeNibArchive(invalid)).toThrow(/not valid UTF-8/u);
  });
  it("decodes bounded object, key, class, and reference tables", () => {
    const archive = encodeArchive({
      classes: ["NSView\0", "NSString\0"],
      objects: [
        { classIndex: 0, values: { child: { ref: 1 }, enabled: true } },
        { classIndex: 1, values: { text: "Button" } },
      ],
    });
    const decoded = decodeNibArchive(archive);

    expect(decoded.objects).toEqual([
      {
        id: 0,
        class_name: "NSView",
        values: { child: { $nib_object_ref: 1 }, enabled: true },
      },
      {
        id: 1,
        class_name: "NSString",
        values: { text: { $nib_data_base64: "QnV0dG9u" } },
      },
    ]);
    expect(decoded.coder_version).toBe(10);
  });

  it("reads boolean value tags with AppKit's polarity", () => {
    const archive = singleObjectArchive("NSButton", {
      NSControlContinuous: null,
      NSControlRefusesFirstResponder: null,
      NSEnabled: 0,
    });
    const values = archive.readUInt32LE(38);
    expect([...archive.subarray(values, values + 4)]).toEqual([
      0x80, 9, 0x81, 9,
    ]);
    const tagged = Buffer.from(archive);
    tagged[values + 1] = 4;
    tagged[values + 3] = 5;
    expect(decodeNibArchive(tagged).objects[0]?.values).toEqual({
      NSControlContinuous: false,
      NSControlRefusesFirstResponder: true,
      NSEnabled: 0,
    });
  });

  it("counts AppKit outlet, action, and binding connector objects", () => {
    const archive = encodeArchive({
      classes: [
        "NSNibOutletConnector",
        "NSNibControlConnector",
        "NSNibBindingConnector",
      ],
      objects: [
        { classIndex: 0, values: {} },
        { classIndex: 1, values: {} },
        { classIndex: 2, values: {} },
      ],
    });

    expect(decodeNibArchive(archive).connection_object_count).toBe(3);
  });

  it("rejects malformed references and unsupported format versions", () => {
    const valid = singleObjectArchive("NSObject", {});
    const invalidVersion = Buffer.from(valid);
    invalidVersion.writeUInt32LE(2, 10);
    expect(() => decodeNibArchive(invalidVersion)).toThrow(/Unsupported/u);
    const invalidReference = singleObjectArchive("NSObject", {
      child: { ref: 4 },
    });
    expect(() => decodeNibArchive(invalidReference)).toThrow(
      /object reference/u,
    );
  });

  it("budgets overlapping object value ranges before materializing their fields", () => {
    const archive = archiveWithOverlappingObjectRanges(700_000);
    let thrown: unknown;
    try {
      decodeNibArchive(archive);
    } catch (cause: unknown) {
      thrown = cause;
    }
    expect(thrown).toBeInstanceOf(ParseFailureError);
    expect(thrown).toHaveProperty(
      "failure",
      expect.objectContaining({
        kind: "limit",
        format: "nib-archive",
        detail: expect.stringMatching(/projected field ranges/u),
        limit: { name: "aggregate-decode-bytes", maximum: expect.any(Number) },
      }),
    );
  });
});

it.each([
  { table: "object", countOffset: 18, offsetFieldOffset: 22, minRow: 3 },
  { table: "key", countOffset: 26, offsetFieldOffset: 30, minRow: 1 },
  { table: "value", countOffset: 34, offsetFieldOffset: 38, minRow: 2 },
  { table: "class", countOffset: 42, offsetFieldOffset: 46, minRow: 2 },
])(
  "refuses an impossible $table table before charging the decode budget",
  ({ table, countOffset, offsetFieldOffset, minRow }) => {
    const budget = new InterfaceBuilderDecodeBudget(95);
    const valid = singleObjectArchive("NSObject", { x: true });
    const truncated = Buffer.from(valid);
    const tableOffset = valid.readUInt32LE(offsetFieldOffset);
    const nextOffset =
      table === "class"
        ? valid.length
        : valid.readUInt32LE(offsetFieldOffset + 8);
    truncated.writeUInt32LE(32, countOffset);
    expect(() => decodeNibArchive(truncated, budget)).toThrow(
      expect.objectContaining({
        kind: "truncated",
        failure: expect.objectContaining({
          format: "nib-archive",
          offset: tableOffset,
          field: `${table} table`,
          extent: {
            availableBytes: nextOffset - tableOffset,
            requiredBytes: 32 * minRow,
          },
        }),
      }),
    );
    expect(budget.usedBytes).toBe(0);
    expect(() => decodeNibArchive(valid, budget)).toThrow(
      expect.objectContaining({
        kind: "limit",
        failure: expect.objectContaining({ format: "nib-archive" }),
      }),
    );
  },
);

it.each([
  { label: "fixed width", value: null, editAt: 1, byte: 2 },
  { label: "data length", value: "x", editAt: 2, byte: 0xff },
  { label: "type tag", value: null, editAt: 1, byte: 0xfe },
])(
  "classifies an invalid NIBArchive $label before charging for the value",
  ({ label, value, editAt, byte }) => {
    const valid = singleObjectArchive("NSObject", { x: value });
    const invalid = Buffer.from(valid);
    invalid[invalid.readUInt32LE(38) + editAt] = byte;
    expect(() =>
      decodeNibArchive(valid, new InterfaceBuilderDecodeBudget(300)),
    ).toThrow(expect.objectContaining({ kind: "limit" }));
    expect(() =>
      decodeNibArchive(invalid, new InterfaceBuilderDecodeBudget(300)),
    ).toThrow(
      expect.objectContaining({
        kind: label === "type tag" ? "unsupported" : "truncated",
      }),
    );
  },
);

it.each([
  { table: "key", tableOffset: 30, length: 0x83, maximum: 310 },
  { table: "class", tableOffset: 46, length: 0x84, maximum: 378 },
])(
  "checks that a NIBArchive $table leaves room for the next row",
  ({ tableOffset, length, maximum }) => {
    const valid = encodeArchive({
      classes: ["A", "B"],
      objects: [{ classIndex: 0, values: { x: null, y: null } }],
    });
    const invalid = Buffer.from(valid);
    invalid[invalid.readUInt32LE(tableOffset)] = length;
    expect(() =>
      decodeNibArchive(valid, new InterfaceBuilderDecodeBudget(maximum)),
    ).toThrow(expect.objectContaining({ kind: "limit" }));
    expect(() =>
      decodeNibArchive(invalid, new InterfaceBuilderDecodeBudget(maximum)),
    ).toThrow(expect.objectContaining({ kind: "truncated" }));
  },
);

it("reports a header-only NIBArchive cut before its tables as truncated", () => {
  const valid = singleObjectArchive("NSObject", { x: true });
  for (const length of [50, 51, 52, 53, 54, 55, 56])
    expect(
      () => decodeNibArchive(valid.subarray(0, length)),
      `length ${String(length)}`,
    ).toThrow(expect.objectContaining({ kind: "truncated" }));
});

it("reports a limited archive whose count exceeds its surviving bytes as truncated", () => {
  const valid = encodeArchive({
    classes: ["NSObject"],
    objects: Array.from({ length: 60 }, () => ({
      classIndex: 0,
      values: {},
    })),
  });
  expect(() => decodeNibArchive(valid.subarray(0, 51))).toThrow(
    expect.objectContaining({ kind: "truncated" }),
  );
});

it("keeps a table offset inside the header malformed", () => {
  const valid = singleObjectArchive("NSObject", { x: true });
  const corrupted = Buffer.from(valid);
  corrupted.writeUInt32LE(49, 22);
  expect(() => decodeNibArchive(corrupted)).toThrow(
    expect.objectContaining({ kind: "malformed" }),
  );
});

it("reports offsets and byte extents on truncated counts, offsets, and table entries", () => {
  const valid = singleObjectArchive("NSObject", { x: "ab" });

  const badCount = Buffer.from(valid);
  badCount.writeUInt32LE(badCount.length + 1, 18);
  expect(() => decodeNibArchive(badCount)).toThrow(
    expect.objectContaining({
      failure: expect.objectContaining({
        kind: "truncated",
        format: "nib-archive",
        offset: 18,
        field: "object table count",
        extent: {
          availableBytes: badCount.length,
          requiredBytes: 50 + (badCount.length + 1) * 3,
        },
      }),
    }),
  );

  const badOffset = Buffer.from(valid);
  badOffset.writeUInt32LE(badOffset.length + 5, 46);
  expect(() => decodeNibArchive(badOffset)).toThrow(
    expect.objectContaining({
      failure: expect.objectContaining({
        kind: "truncated",
        format: "nib-archive",
        offset: 46,
        field: "class table offset",
        extent: {
          availableBytes: badOffset.length,
          requiredBytes: badOffset.length + 5,
        },
      }),
    }),
  );

  const badValue = Buffer.from(valid);
  const valuesOffset = badValue.readUInt32LE(38);
  const classesOffset = badValue.readUInt32LE(46);
  badValue[valuesOffset + 2] = 0x80 | 50;
  expect(() => decodeNibArchive(badValue)).toThrow(
    expect.objectContaining({
      failure: expect.objectContaining({
        kind: "truncated",
        format: "nib-archive",
        offset: valuesOffset + 3,
        field: "value 0",
        extent: {
          availableBytes: classesOffset - (valuesOffset + 3),
          requiredBytes: 50,
        },
      }),
    }),
  );
});

it("checks that a NIBArchive value leaves room for the next row", () => {
  const valid = singleObjectArchive("NSObject", { x: null, y: null });
  const invalid = Buffer.from(valid);
  invalid[invalid.readUInt32LE(38) + 1] = 1;
  expect(() =>
    decodeNibArchive(valid, new InterfaceBuilderDecodeBudget(430)),
  ).toThrow(expect.objectContaining({ kind: "limit" }));
  expect(() =>
    decodeNibArchive(invalid, new InterfaceBuilderDecodeBudget(430)),
  ).toThrow(expect.objectContaining({ kind: "truncated" }));
});

it("retains repeated serialized collection fields in source order", () => {
  const decoded = decodeNibArchive(
    encodeArchive({
      classes: ["NSArray", "NSButton"],
      objects: [
        {
          classIndex: 0,
          values: [
            ["UINibEncoderEmptyKey", { ref: 2 }],
            ["UINibEncoderEmptyKey", { ref: 1 }],
          ],
        },
        { classIndex: 1, values: {} },
        { classIndex: 1, values: {} },
      ],
    }),
  );
  expect(decoded.objects[0]?.values).toEqual({});
  expect(decoded.objects[0]?.repeated_values).toEqual({
    UINibEncoderEmptyKey: [{ $nib_object_ref: 2 }, { $nib_object_ref: 1 }],
  });
});

it("classifies NIBArchive input faults through ParseFailure", () => {
  const valid = singleObjectArchive("NSObject", { child: { ref: 4 } });
  const failureOf = (bytes: Buffer): unknown => {
    try {
      decodeNibArchive(bytes);
    } catch (cause: unknown) {
      return cause;
    }
    throw new Error("Expected the NIBArchive to be refused");
  };
  const newerVersion = Buffer.from(valid);
  newerVersion.writeUInt32LE(2, 10);
  expect(failureOf(newerVersion)).toMatchObject({
    failure: {
      kind: "unsupported",
      format: "nib-archive",
      undecodedContent: true,
    },
  });
  expect(failureOf(valid)).toBeInstanceOf(ParseFailureError);
  expect(failureOf(valid)).toMatchObject({ kind: "malformed" });
  expect(failureOf(valid.subarray(0, valid.length - 1))).toMatchObject({
    kind: "truncated",
  });
  expect(failureOf(valid.subarray(0, 20))).toMatchObject({ kind: "truncated" });
});
