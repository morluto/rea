import { expect, it } from "vitest";
import {
  javaClassFile,
  javaClassFileWithDeclarations,
} from "../../../tests/fixtures/javaClassFile.js";
import { parseJvmClassMetadata } from "./jvmClassFile.js";

it.each([
  [0x0000, []],
  [0x0001, ["public"]],
  [0x0010, ["final"]],
  [0x0020, ["super"]],
  [0x0200, ["interface"]],
  [0x0400, ["abstract"]],
  [0x1000, ["synthetic"]],
  [0x2000, ["annotation"]],
  [0x4000, ["enum"]],
  [0x8000, ["module"]],
  [0x0800, []],
  [0x2609, ["public", "interface", "abstract", "annotation"]],
] as const)(
  "preserves raw class access %i and labels only known flags",
  (flags, names) => {
    const bytes = javaClassFile();
    bytes.writeUInt16BE(flags, bytes.length - 14);
    expect(parseJvmClassMetadata(bytes)).toMatchObject({
      access_flags: flags,
      access_flag_names: names,
    });
  },
);

it.each([
  { major: 52, minor: 0 },
  { major: 65, minor: 0 },
  { major: 70, minor: 65_535 },
])("reads class-file version $major.$minor", ({ major, minor }) => {
  const bytes = javaClassFile(0, true);
  bytes.writeUInt16BE(minor, 4);
  bytes.writeUInt16BE(major, 6);
  expect(parseJvmClassMetadata(bytes)).toMatchObject({
    major_version: major,
    minor_version: minor,
    internal_name: "Hello",
  });
});

it("counts each declaration table and the wide constant slots", () => {
  expect(parseJvmClassMetadata(javaClassFileWithDeclarations())).toMatchObject({
    access_flags: 0x0421,
    access_flag_names: ["public", "super", "abstract"],
    constant_pool_slots: 17,
    interface_count: 1,
    field_count: 2,
    method_count: 3,
    attribute_count: 4,
  });
});

it("distinguishes an absent superclass from an unreadable superclass name", () => {
  const object = javaClassFile();
  object.writeUInt16BE(3, object.length - 12);
  object.writeUInt16BE(0, object.length - 10);
  expect(parseJvmClassMetadata(object)).toMatchObject({
    internal_name: "java/lang/Object",
    super_class_index: 0,
    super_internal_name: null,
  });
  const undecodable = javaClassFile();
  const name = undecodable.indexOf("java/lang/Object");
  expect(name).toBeGreaterThan(0);
  undecodable[name] = 0;
  expect(parseJvmClassMetadata(undecodable)).toMatchObject({
    internal_name: "Hello",
    super_class_index: 3,
    super_internal_name: null,
  });
});
