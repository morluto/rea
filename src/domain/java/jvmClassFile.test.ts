import { expect, it } from "vitest";
import { javaClassFile } from "../../../tests/fixtures/javaClassFile.js";
import { parseJvmClassMetadata } from "../apple/jvmClassFile.js";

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
