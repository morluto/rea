import { expect, it } from "vitest";
import { parseGitLfsPointer } from "./gitLfsPointer.js";

const version = "version https://git-lfs.github.com/spec/v1\n";
const oid = `sha256:${"a".repeat(64)}`;
const pointer = `${version}oid ${oid}\nsize 9223372036854775807\n`;
const parse = (text: string) => {
  const bytes = Buffer.from(text);
  return parseGitLfsPointer(bytes, bytes.length);
};

it.each(["\n", "\r\n"])(
  "preserves the exact object ID and a size beyond JSON safe integers with %j line endings",
  (ending) => {
    expect(parse(pointer.replaceAll("\n", ending))).toEqual({
      oid,
      sizeBytes: "9223372036854775807",
    });
  },
);

it.each(["\n", "\r\n"])(
  "accepts empty lines around pointer fields with %j line endings",
  (ending) => {
    const extended = pointer.replace(version, `${version}ext-0-Test ${oid}\n`);
    const expected = { oid, sizeBytes: "9223372036854775807" };
    for (const text of [pointer, extended]) {
      const spaced = text.replaceAll("\n", ending.repeat(2));
      expect(parse(spaced)).toEqual(expected);
      expect(parse(ending + spaced)).toEqual(expected);
    }
  },
);
it("counts the original bytes when checking the pointer limit", () => {
  const extended = (name: string) =>
    pointer.replace(version, `${version}ext-0-${name} ${oid}\n`);
  const nearLimit = extended(
    "a".repeat(1023 - Buffer.byteLength(extended(""))),
  );
  expect(parse(nearLimit)).toEqual({ oid, sizeBytes: "9223372036854775807" });
  expect(parse(nearLimit.replace("\n", "\r\n"))).toBeUndefined();
  expect(parse("\n" + nearLimit)).toBeUndefined();
  expect(parse(nearLimit + "\n")).toBeUndefined();
  expect(parse(extended("name").replace("\n", "\r\n"))).toEqual({
    oid,
    sizeBytes: "9223372036854775807",
  });
});

it.each(["Test", "my_ext", "a-b", "a.b", "_", "1", "render+v2", "aé"])(
  "accepts the extension name %s that Git LFS reads",
  (name) => {
    expect(
      parse(pointer.replace(version, `${version}ext-0-${name} ${oid}\n`)),
    ).toEqual({ oid, sizeBytes: "9223372036854775807" });
  },
);

it("accepts a single priority digit and rejects a second", () => {
  const extension = (priority: string) =>
    parse(pointer.replace(version, `${version}ext-${priority}-test ${oid}\n`));
  expect(extension("9")).toEqual({ oid, sizeBytes: "9223372036854775807" });
  expect(extension("10")).toBeUndefined();
  expect(extension("01")).toBeUndefined();
});

it.each([".name", "-name", "", "é"])(
  "leaves the extension name %s starting without a word character unclassified",
  (name) => {
    expect(
      parse(pointer.replace(version, `${version}ext-0-${name} ${oid}\n`)),
    ).toBeUndefined();
  },
);

it.each(["https://hawser.github.com/spec/v1", "http://git-media.io/v/2"])(
  "accepts legacy version %s with a well-formed extension",
  (legacy) => {
    expect(
      parse(pointer.replace(version, `version ${legacy}\next-0-test ${oid}\n`)),
    ).toMatchObject({ oid });
  },
);

it.each([
  pointer.replace("5807", "5808"),
  pointer.replace(oid, oid.toUpperCase()),
  pointer.slice(0, -1),
  pointer.replaceAll("\n", "\r"),
  pointer.replace("\n", "\r\r\n"),
  pointer.replaceAll("\n", "\r\n").slice(0, -1),
  pointer.replace(version, `${version} \n`),
  pointer.replace(version, `${version}\t\n`),
  pointer + "unrelated text\n",
  pointer.replace(version, `${version}ext-0-a ${oid}\next-0-b ${oid}\n`),
  pointer.replace(version, `${version}ext-0-${"x".repeat(1024)} ${oid}\n`),
])(
  "leaves malformed or oversized candidates unclassified (%#)",
  (candidate) => {
    expect(parse(candidate)).toBeUndefined();
  },
);

it("requires the entire file", () => {
  const bytes = Buffer.from(pointer);
  expect(
    parseGitLfsPointer(bytes.subarray(0, -1), bytes.length),
  ).toBeUndefined();
});
