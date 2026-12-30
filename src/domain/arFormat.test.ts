import { expect, it } from "vitest";
import {
  AR_HEADER_BYTES,
  AR_MAGIC,
  readArHeader,
  readArMember,
  arInlineName,
  ArNameTable,
  recognizeArPrefix,
} from "./arFormat.js";

const header = (name: string) =>
  Buffer.from(
    `${name.padEnd(16)}${"".padEnd(12)}${"".padEnd(6)}${"".padEnd(6)}${"".padEnd(8)}${"4".padEnd(10)}\u0060\n`,
  );

const expectedName = (name: string) => ({ ok: true, value: Buffer.from(name) });

it.each([
  ["x.o/", { kind: "short", value: "x.o" }],
  [" x.o/", { kind: "short", value: " x.o" }],
  ["x.o /", { kind: "short", value: "x.o " }],
  ["/", { kind: "symbol-table", value: "/" }],
  ["/SYM64/", { kind: "symbol-table", value: "/SYM64/" }],
  ["//", { kind: "gnu-table" }],
  ["/12", { kind: "gnu-reference", offset: 12 }],
  ["#1/4", { kind: "bsd-inline", length: 4 }],
])(
  "parses ar name %s without interpreting optional metadata",
  (name, expected) => {
    expect(readArHeader(header(name as string))).toEqual({
      ok: true,
      value: {
        name: expected,
        size: 4,
        mtime: null,
        uid: null,
        gid: null,
        mode: null,
      },
    });
  },
);

it.each([
  "/12junk",
  "/-1",
  "#1/+1",
  "#1/2x",
  "/<HYBRIDMAP>/",
  "/<XFGHASHMAP>",
  "/<XFGHASHMAP>/x",
  "/<UNKNOWN>/",
])("refuses malformed ar name descriptor %s", (name) => {
  expect(readArHeader(header(name))).toEqual({ ok: false, error: "name" });
  expect(readArHeader(header(name), "regular", true)).toEqual({
    ok: false,
    error: "name",
  });
  expect(readArHeader(header(name), "thin")).toEqual({
    ok: false,
    error: "name",
  });
});

it("classifies /<XFGHASHMAP>/ by position and walks following members", async () => {
  const xfgHeader = header("/<XFGHASHMAP>/");
  for (const [kind, allowCoffIndex, expectedKind] of [
    ["regular", false, "short"],
    ["regular", true, "coff-index"],
    ["thin", false, "short"],
    ["thin", true, "short"],
  ] as const) {
    expect(readArHeader(xfgHeader, kind, allowCoffIndex)).toMatchObject({
      ok: true,
      value: {
        name: { kind: expectedKind, value: "/<XFGHASHMAP>/" },
        size: 4,
      },
    });
  }

  const member = (name: string, body: string): Buffer => {
    const data = Buffer.from(body);
    const bytes = Buffer.from(
      `${name.padEnd(16)}${"0".padEnd(12)}${"0".padEnd(6)}${"0".padEnd(6)}${"100644".padEnd(8)}${String(data.length).padEnd(10)}\u0060\n`,
    );
    return Buffer.concat([
      bytes,
      data,
      data.length % 2 === 0 ? Buffer.alloc(0) : Buffer.from("\n"),
    ]);
  };

  const archive = Buffer.concat([
    AR_MAGIC,
    member("/", "first"),
    member("/", "second"),
    member("//", "long-object-name.obj\0"),
    member("/<XFGHASHMAP>/", "xfg"),
    member("/0", "one"),
    member("b.obj/", "two"),
  ]);

  const walked: Array<{ kind: string; name: string; body: string }> = [];
  let offset = AR_MAGIC.length;
  let nameTable: ArNameTable | undefined;
  let index = 0;
  while (offset < archive.length) {
    const step = await readArMember(
      (start, length) => archive.subarray(start, start + length),
      archive.length,
      offset,
      {
        archiveKind: "regular",
        allowCoffIndex: index === 3,
        nameTable,
        maxNameBytes: 256,
      },
    );
    expect(step.ok).toBe(true);
    if (!step.ok) break;
    const { header: parsed, name, dataOffset, dataSize } = step.value;
    expect(name.ok).toBe(true);
    if (!name.ok) break;
    const body = archive.subarray(dataOffset, dataOffset + dataSize);
    if (parsed.name.kind === "gnu-table") nameTable = new ArNameTable(body);
    walked.push({
      kind: parsed.name.kind,
      name: name.value,
      body: body.toString("latin1"),
    });
    offset = offset + AR_HEADER_BYTES + parsed.size + (parsed.size % 2);
    index += 1;
  }

  expect(offset).toBe(archive.length);
  expect(walked).toEqual([
    { kind: "symbol-table", name: "/", body: "first" },
    { kind: "symbol-table", name: "/", body: "second" },
    { kind: "gnu-table", name: "//", body: "long-object-name.obj\0" },
    { kind: "coff-index", name: "/<XFGHASHMAP>/", body: "xfg" },
    { kind: "gnu-reference", name: "long-object-name.obj", body: "one" },
    { kind: "short", name: "b.obj", body: "two" },
  ]);
});

it("keeps unsigned ar fields separate from signed modification times", () => {
  const bytes = header("x.o/");
  bytes.write("-1          ", 16, "ascii");
  bytes.write("-1    ", 28, "ascii");
  bytes.write("-1    ", 34, "ascii");
  bytes.write("-1      ", 40, "ascii");
  expect(readArHeader(bytes)).toMatchObject({
    ok: true,
    value: { mtime: -1, uid: null, gid: null, mode: null },
  });
  bytes.write("-1        ", 48, "ascii");
  expect(readArHeader(bytes)).toEqual({ ok: false, error: "size" });
});

it.each([0xa0, 0x0d, 0x09])(
  "rejects non-space padding byte %i in ar member sizes",
  (byte) => {
    const bytes = header("x.o/");
    bytes[49] = byte;
    expect(readArHeader(bytes)).toEqual({ ok: false, error: "size" });
  },
);

it("keeps invalid optional numeric fields unknown and accepts space-padded values", () => {
  const bytes = header("x.o/");
  bytes.write(" -1", 16);
  bytes.write("42", 28);
  bytes[30] = 0xa0;
  bytes.write(" 7", 34);
  bytes.write("100644", 40);
  bytes[46] = 0x0d;
  bytes.write(" 000004", 48);
  expect(readArHeader(bytes)).toMatchObject({
    ok: true,
    value: { mtime: -1, uid: null, gid: 7, mode: null, size: 4 },
  });
});

it("shares precise Debian recognition for plain and BSD names", () => {
  const prefix = (name: string, data = "2.0\n") =>
    Buffer.concat([Buffer.from("!<arch>\n"), header(name), Buffer.from(data)]);
  const deb = { format: "deb", hasMemberHeader: true };
  const ar = { format: "ar", hasMemberHeader: true };
  expect(recognizeArPrefix(prefix("debian-binary/"))).toEqual(deb);
  expect(recognizeArPrefix(prefix(" debian-binary/"))).toEqual(ar);
  const bsd = prefix("#1/13", "debian-binary\0");
  bsd.write("13        ", 8 + 48, "ascii");
  expect(recognizeArPrefix(bsd)).toEqual(deb);
  expect(recognizeArPrefix(bsd.subarray(0, 68))).toEqual(ar);
  bsd[8 + 58] = 0;
  expect(recognizeArPrefix(bsd)).toEqual({
    format: "ar",
    hasMemberHeader: false,
  });
});

it("preserves GNU whitespace and rejects missing delimiters and interior BSD NULs", () => {
  expect(new ArNameTable(Buffer.from(" x.o /\n")).resolve(0, 6)).toEqual(
    expectedName(" x.o "),
  );
  expect(new ArNameTable(Buffer.from("x.o")).resolve(0, 6)).toEqual({
    ok: false,
    error: { kind: "reference" },
  });
  expect(
    arInlineName(Buffer.from("x.o \0\0"))?.equals(Buffer.from("x.o ")),
  ).toBe(true);
  expect(arInlineName(Buffer.from("x\0.o"))).toBeNull();
});

it("resolves NUL-terminated Microsoft names only at entry starts", () => {
  const names = new ArNameTable(Buffer.from("first.dll\0second.obj\0"));
  expect(names.resolve(0, 64)).toEqual(expectedName("first.dll"));
  expect(names.resolve(10, 64)).toEqual(expectedName("second.obj"));
  for (const offset of [1, 9, 21])
    expect(names.resolve(offset, 64)).toEqual({
      ok: false,
      error: { kind: "reference" },
    });
  expect(names.resolve(10, 4)).toEqual({
    ok: false,
    error: { kind: "limit", required: 10 },
  });
  expect(new ArNameTable(Buffer.from("a\0b.o/\n")).resolve(0, 64)).toEqual(
    expectedName("a\0b.o"),
  );
});

it("reads NUL-terminated names before llvm-lib's newline pad", () => {
  const names = new ArNameTable(
    Buffer.from("first.dll\0tensorflow_framework.2.dll\0\n"),
  );
  expect(names.resolve(0, 64)).toEqual(expectedName("first.dll"));
  expect(names.resolve(10, 64)).toEqual(
    expectedName("tensorflow_framework.2.dll"),
  );
  expect(names.resolve(37, 64)).toEqual({
    ok: false,
    error: { kind: "reference" },
  });
  expect(
    new ArNameTable(Buffer.from("x.o/\nlonger-name.o/\n\n")).resolve(5, 64),
  ).toEqual(expectedName("longer-name.o"));
});

it("accepts nested-member offsets only in thin archive headers", () => {
  expect(readArHeader(header("/0:123"))).toEqual({ ok: false, error: "name" });
  expect(readArHeader(header("/0:123"), "thin")).toMatchObject({
    ok: true,
    value: { name: { kind: "gnu-reference", offset: 0, nestedOffset: 123 } },
  });
  for (const name of ["/0:", "/0:-1", "/0:1:2"])
    expect(readArHeader(header(name), "thin")).toEqual({
      ok: false,
      error: "name",
    });
});

it("keeps per-call name admission independent of cached table facts", () => {
  const names = new ArNameTable(Buffer.from("long-name.o/\n"));
  expect(names.resolve(0, 2)).toEqual({
    ok: false,
    error: { kind: "limit", required: 11 },
  });
  expect(names.resolve(0, 11).ok).toBe(true);
  expect(names.resolve(1, 11)).toEqual({
    ok: false,
    error: { kind: "reference" },
  });
});

it("uses the whole GNU terminator to locate entry starts and lengths", () => {
  const first = "dir/a-long-file-name\nline-two.txt";
  const table = new ArNameTable(Buffer.from(`${first}/\nsecond.o/\n`));
  expect(table.resolve(0, 64)).toEqual(expectedName(first));
  expect(table.resolve(first.indexOf("\n") + 1, 64)).toEqual({
    ok: false,
    error: { kind: "reference" },
  });
  expect(table.resolve(0, 8)).toEqual({
    ok: false,
    error: { kind: "limit", required: Buffer.byteLength(first) },
  });
});
