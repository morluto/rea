import { expect, it } from "vitest";
import { parseGitLfsPointer } from "./gitLfsPointer.js";

const version = "version https://git-lfs.github.com/spec/v1\n";
const oid = `sha256:${"a".repeat(64)}`;
const pointer = `${version}oid ${oid}\nsize 9223372036854775807\n`;
const parse = (text: string) => {
  const bytes = Buffer.from(text);
  return parseGitLfsPointer(bytes, bytes.length);
};

it("preserves the exact object ID and a size beyond JSON safe integers", () => {
  expect(parse(pointer)).toEqual({ oid, sizeBytes: "9223372036854775807" });
});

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
  pointer + "unrelated text\n",
  pointer.replace(version, `${version}ext-0-a ${oid}\next-0-b ${oid}\n`),
  pointer.replace(version, `${version}ext-0-${"x".repeat(1024)} ${oid}\n`),
])(
  "leaves malformed or oversized candidates unclassified (%#)",
  (candidate) => {
    expect(parse(candidate)).toBeUndefined();
  },
);

it("leaves pointer extensions outside ascending priority order unclassified", () => {
  const higher = `ext-2-test ${oid}\n`;
  const lower = `ext-1-test ${oid}\n`;
  expect(
    parse(pointer.replace(version, `${version}${higher}${lower}`)),
  ).toBeUndefined();
});

it("accepts pointer extensions in ascending priority order", () => {
  const lower = `ext-1-test ${oid}\n`;
  const higher = `ext-2-test ${oid}\n`;
  expect(
    parse(pointer.replace(version, `${version}${lower}${higher}`)),
  ).toMatchObject({
    oid,
  });
});

it("requires the entire file", () => {
  const bytes = Buffer.from(pointer);
  expect(
    parseGitLfsPointer(bytes.subarray(0, -1), bytes.length),
  ).toBeUndefined();
});
