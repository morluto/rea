import { deflateSync } from "node:zlib";

export const PYTHON_RENPY_ARCHIVES = [
  {
    name: "version 3.0 with a protocol 5 index",
    bytes: Buffer.from(
      "UlBBLTMuMCAwMDAwMDAwMDAwMDAwMDYzIDQyNDI0MjQyCk1hZGUgd2l0aCBSZW4nUHkuUkVOUFkgUlBDMk1hZGUgd2l0aCBSZW4nUHkuiVBOR01hZGUgd2l0aCBSZW4nUHkueJxrYJ2ayQABtVM0eriLk4syC0r0igoqk6fETvEqdHJy8vIAEs4MU9qnJPYIZ+YmpqcW6yelKyQnph1eqVeQlw5SxwNS5wYkMphByjhTcwtKKvVKKkpAkoogSSeYZKkeALoOJ34=",
      "base64",
    ),
  },
  {
    name: "version 3.0 with a protocol 2 index",
    bytes: Buffer.from(
      "UlBBLTMuMCAwMDAwMDAwMDAwMDAwMDYzIDQyNDI0MjQyCk1hZGUgd2l0aCBSZW4nUHkuUkVOUFkgUlBDMk1hZGUgd2l0aCBSZW4nUHkuiVBOR01hZGUgd2l0aCBSZW4nUHkueJxrYKotZNCI4GZgYChOLsosKNErKqhMLmSMLWTyKnRycvLyABLJ8fFJpZk5JZl58fFcSZUlqcVchcyaQYUs7YWsiRHCQL2ZuYnpqcX6SekKyYlph1fqFeSlF7LFFrJ78YDMcAMSGUDFHIkRnEDFqbkFJZV6JRUlhZyxhVxeiiAlTlAl3ImlegAM4Cxe",
      "base64",
    ),
  },
  {
    name: "version 3.0 with a protocol 0 index",
    bytes: Buffer.from(
      "UlBBLTMuMCAwMDAwMDAwMDAwMDAwMDYzIDQyNDI0MjQyCk1hZGUgd2l0aCBSZW4nUHkuUkVOUFkgUlBDMk1hZGUgd2l0aCBSZW4nUHkuiVBOR01hZGUgd2l0aCBSZW4nUHkueJxNzLEOgjAUheH9PIVjp9pKqfAIrg6sDa3YNAFyQ6+JPLJvIY0JcqazfL94kEKXw5KI5UJrAGmIkS4QN73NVo01GvtXCsE5/0ojp9k5+JWHDKog+E4GTDX63KWpj0M++3gK/fMjaY4gW7LXf7Y2as/WbYNYdFP0MBGvkt8MagvS6qCsPijzU1pvTH4B0qE3CA==",
      "base64",
    ),
  },
  {
    name: "version 2.0 without padding",
    bytes: Buffer.from(
      "UlBBLTIuMCAwMDAwMDAwMDAwMDAwMDI3ClJFTlBZIFJQQzKJUE5HeJxrYKotZNCI4GZgYChOLsosKNErKqhMLmSMLWTylvTmaitkTowQBkpm5iampxbrJ6UrJCemHV6pV5CXXsgSW8jqrezN0lbIlhjBCVSUmltQUqlXUlFSyB5byOGt7s3QVsiZWKoHAMh/HWU=",
      "base64",
    ),
  },
] as const;

export interface RenpyFixtureSegment {
  readonly offset: number;
  readonly length: number;
  readonly prefix?: string;
}

const integer = (value: number): Buffer => {
  const bytes = Buffer.alloc(5, 0x4a);
  bytes.writeInt32LE(value, 1);
  return bytes;
};
const text = (value: string): Buffer => {
  const bytes = Buffer.from(value, "utf8");
  return Buffer.concat([Buffer.from([0x8c, bytes.length]), bytes]);
};
const MARK = Buffer.from("(");

export const renpyIndex = (
  files: readonly (readonly [string, readonly RenpyFixtureSegment[]])[],
): Buffer =>
  Buffer.concat([
    Buffer.from([0x80, 4, 0x7d, 0x28]),
    ...files.flatMap(([name, segments]) => [
      text(name),
      MARK,
      ...segments.flatMap(({ offset, length, prefix }) => [
        MARK,
        integer(offset),
        integer(length),
        ...(prefix === undefined ? [] : [text(prefix)]),
        Buffer.from("t"),
      ]),
      Buffer.from("l"),
    ]),
    Buffer.from("u."),
  ]);

export const renpyArchive = (
  data: Buffer,
  index: Buffer,
  { stored = deflateSync(index), tail = Buffer.alloc(0) } = {},
): Buffer =>
  Buffer.concat([
    Buffer.from(
      `RPA-2.0 ${(25 + data.length).toString(16).padStart(16, "0")}\n`,
    ),
    data,
    stored,
    tail,
  ]);
