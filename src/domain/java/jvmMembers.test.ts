import { expect, it } from "vitest";
import {
  javaClassFile,
  javaClassFileWithOverloads,
  javaClassFileWithInterfaces,
  javaClassFileWithReferences,
  javaClassFileWithCode,
  javaClassFileWithSizedCode,
} from "../../../tests/fixtures/javaClassFile.js";
import { ANALYSIS_VIEW_PAGE_BYTES } from "../analysisView/analysisViewErrors.js";
import { jvmMemberFlagNames } from "./jvmAccessFlags.js";
import { parseJvmClassMetadata } from "./jvmClassFile.js";
import {
  jvmMemberInputSchema,
  JvmClassNamePage,
  JvmMemberPage,
  JvmReferencePage,
  jvmMemberResultSchema,
} from "./jvmMembers.js";

it("admits class names and rejects unrelated member selectors", () => {
  for (const table of ["interfaces", "class_constants"]) {
    const input = { table, name: "sample/Reader" };
    expect(jvmMemberInputSchema.safeParse(input).success).toBe(true);
    for (const extra of [
      { owner: "Hello" },
      { descriptor: "()V" },
      { include_bytecode: true },
    ])
      expect(
        jvmMemberInputSchema.safeParse({ ...input, ...extra }).success,
      ).toBe(false);
  }
  for (const table of ["fields", "methods", "references"])
    expect(
      jvmMemberInputSchema.safeParse({ table, descriptor: "I" }).success,
    ).toBe(true);
});

it("counts undecodable class names separately from confirmed matches in each table", () => {
  const bytes = javaClassFileWithInterfaces();
  const start = bytes.indexOf("sample/Reader");
  expect(start).toBeGreaterThan(0);
  bytes[start] = 0;
  const identity = parseJvmClassMetadata(bytes);
  if (!identity) throw new Error("Expected an intact interface table");
  const read = (table: "interfaces" | "class_constants", name?: string) => {
    const page = new JvmClassNamePage(
      {
        table,
        offset: 0,
        limit: 10,
        ...(name === undefined ? {} : { name }),
      },
      identity,
    );
    expect(parseJvmClassMetadata(bytes, page)).toEqual(identity);
    return page.result();
  };
  const all = read("interfaces");
  expect(all.items.map((item) => item.name)).toEqual([
    "java/lang/AutoCloseable",
    null,
  ]);
  expect(all.limitations).toHaveLength(1);
  expect(read("interfaces", "java/lang/AutoCloseable")).toMatchObject({
    items: [all.items[0]],
    filter_coverage: { table_total: 2, unresolved: 1 },
    coverage: { total: 1, exhausted: true },
  });
  const constants = read("class_constants");
  expect(constants.items[2]).toMatchObject({
    class_index: 6,
    name_index: 5,
    name: null,
  });
  expect(constants.limitations).toHaveLength(1);
  expect(read("class_constants", "sample/Reader")).toMatchObject({
    items: [],
    filter_coverage: { table_total: 7, unresolved: 1 },
    coverage: { total: 0, exhausted: true },
  });
});

it("keeps full byte offsets and reserved double slots at the end of a full pool", () => {
  const base = javaClassFile();
  const header = base.subarray(0, -14);
  const body = base.subarray(-14);
  const classIndex = 65_533;
  const doubles = (classIndex - header.readUInt16BE(8)) / 2;
  const padding = Buffer.alloc(
    doubles * 9,
    Buffer.from([6, 0, 0, 0, 0, 0, 0, 0, 0]),
  );
  const offset = header.length + padding.length;
  header.writeUInt16BE(65_535, 8);
  body.writeUInt16BE(classIndex, 2);
  const bytes = Buffer.concat([
    header,
    padding,
    Buffer.from([7, 0xff, 0xfe, 1, 0, 3]),
    Buffer.from("End"),
    body,
  ]);
  const identity = parseJvmClassMetadata(bytes);
  if (!identity) throw new Error("Expected a full constant pool");
  expect(identity.internal_name).toBe("End");
  const page = new JvmClassNamePage(
    { table: "class_constants", name: "End", offset: 0, limit: 1 },
    identity,
  );
  expect(parseJvmClassMetadata(bytes, page)).toEqual(identity);
  expect(page.result()).toMatchObject({
    items: [
      {
        name: "End",
        class_index: classIndex,
        name_index: 65_534,
        byte_offset: offset,
      },
    ],
    filter_coverage: { table_total: 3, unresolved: 0 },
  });
  bytes.writeUInt16BE(classIndex - 1, offset + 1);
  expect(parseJvmClassMetadata(bytes)).toBeNull();
});

it("preserves every declaration when repeated constant-pool text fills a page", () => {
  const base = javaClassFile(65_535).subarray(0, -14);
  base.writeUInt16BE(7, 8);
  const fields = 24;
  const structure = [0x21, 1, 3, 0, fields];
  for (let index = 0; index < fields; index += 1) structure.push(0x41, 5, 6, 0);
  structure.push(0, 0);
  const body = Buffer.alloc(structure.length * 2);
  structure.forEach((value, index) => body.writeUInt16BE(value, index * 2));
  const bytes = Buffer.concat([base, Buffer.from([1, 0, 1, 73]), body]);
  const identity = parseJvmClassMetadata(bytes);
  if (identity === null)
    throw new Error("Expected structurally complete JVM class");
  const read = (offset: number) => {
    const page = new JvmMemberPage(
      { table: "fields", offset, limit: fields },
      identity,
    );
    expect(parseJvmClassMetadata(bytes, page)).toEqual(identity);
    return page.result();
  };
  const first = read(0);
  expect(first.byte_limited).toBe(true);
  expect(first.items[0]?.access_flag_names).toEqual(["public", "volatile"]);
  expect(first.items[0]?.name).toHaveLength(65_535);
  expect(Buffer.byteLength(JSON.stringify(first))).toBeLessThanOrEqual(
    ANALYSIS_VIEW_PAGE_BYTES,
  );
  expect(first.coverage.next_offset).toBe(first.items.length);
  const second = read(first.coverage.next_offset!);
  expect(second.coverage.exhausted).toBe(true);
  expect([...first.items, ...second.items].map(({ index }) => index)).toEqual(
    Array.from({ length: fields }, (_, i) => i),
  );
});

it("interprets overlapping flag bits by table and class-file version", () => {
  expect(jvmMemberFlagNames("fields", 0xc0, 65)).toEqual([
    "volatile",
    "transient",
  ]);
  expect(jvmMemberFlagNames("methods", 0xc0, 65)).toEqual([
    "bridge",
    "varargs",
  ]);
  for (const major of [45, 46, 52, 60, 61, 69])
    expect(jvmMemberFlagNames("methods", 0x0800, major)).toEqual(
      major >= 46 && major <= 60 ? ["strict"] : [],
    );
});

it("distinguishes unknown matches from known mismatches and unfiltered text", () => {
  const bytes = javaClassFileWithOverloads();
  const pos = bytes.indexOf("read");
  expect(pos).toBeGreaterThan(0);
  bytes[pos] = 0;
  const identity = parseJvmClassMetadata(bytes);
  if (identity === null)
    throw new Error("Expected structurally complete JVM class");
  const query = (filter: { name?: string; descriptor?: string }) => {
    const page = new JvmMemberPage(
      { table: "methods", offset: 0, limit: 1, ...filter },
      identity,
    );
    expect(parseJvmClassMetadata(bytes, page)).toEqual(identity);
    return page.result();
  };
  expect(query({ name: "Read" })).toMatchObject({
    items: [{ index: 1, name: "Read" }],
    filter_coverage: { table_total: 3, unresolved: 2 },
    limitations: [expect.stringContaining("Omit the filters")],
  });
  expect(query({ name: "read", descriptor: "(I)I" })).toMatchObject({
    items: [],
    filter_coverage: { table_total: 3, unresolved: 1 },
    coverage: { total: 0, exhausted: true },
  });
  expect(query({ name: "read", descriptor: "()V" })).toMatchObject({
    items: [],
    filter_coverage: { unresolved: 0 },
    limitations: [],
  });
  expect(query({ descriptor: "()I" })).toMatchObject({
    items: [{ index: 0, name: null, descriptor: "()I" }],
    coverage: { total: 2, next_offset: 1 },
    filter_coverage: { unresolved: 0 },
    limitations: [expect.stringContaining("Null names")],
  });
});

const readCode = (bytes: Buffer, offset = 0) => {
  const identity = parseJvmClassMetadata(bytes);
  if (identity === null) throw new Error("Expected intact class framing");
  const page = new JvmMemberPage(
    { table: "methods", offset, limit: 32, include_bytecode: true },
    identity,
  );
  expect(parseJvmClassMetadata(bytes, page)).toEqual(identity);
  const result = jvmMemberResultSchema.parse(page.result());
  if (result.table !== "methods") throw new Error("Missing method table");
  return result;
};

it("reports undecodable attribute names without assuming that Code is absent", () => {
  const bytes = javaClassFileWithCode();
  const name = bytes.indexOf("Code");
  expect(name).toBeGreaterThan(0);
  bytes[name] = 0;
  const { items, limitations } = readCode(bytes);
  expect(items[1]).toMatchObject({
    name: "value",
    bytecode: { status: "unavailable", reason: "unreadable-attribute-name" },
  });
  expect(items[2]?.bytecode).toEqual({ status: "absent" });
  expect(limitations).toHaveLength(1);
});

it("keeps damaged exception tables and nested attributes inside their Code boundary", () => {
  const source = javaClassFileWithCode();
  const code = readCode(source).items[1]?.bytecode;
  if (code?.status !== "present") throw new Error("Expected a complete body");
  const end = code.byte_offset + code.byte_length;
  for (const [offset, value] of [
    [0, 65_535],
    [2, 0],
    [4, 1],
    [8, 6],
  ] as const) {
    const bytes = Buffer.from(source);
    bytes.writeUInt16BE(value, end + offset);
    const { items } = readCode(bytes);
    expect(items[1]?.bytecode).toEqual({
      status: "unavailable",
      reason: "malformed-code",
    });
    expect(items[2]?.bytecode).toEqual({ status: "absent" });
  }
});

it("validates Code exception_table bounds and catch_type entries", () => {
  const utf8 = (value: string) => {
    const bytes = Buffer.from(value, "utf8");
    const entry = Buffer.alloc(3 + bytes.length);
    entry[0] = 1;
    entry.writeUInt16BE(bytes.length, 1);
    bytes.copy(entry, 3);
    return entry;
  };
  const classWithExceptions = (
    entries: readonly (readonly [number, number, number, number])[],
  ) => {
    const codeBytes = [0x00, 0xb1];
    const constants = [
      Buffer.from([7, 0, 2]),
      utf8("Hello"),
      Buffer.from([7, 0, 4]),
      utf8("java/lang/Object"),
      utf8("run"),
      utf8("()V"),
      utf8("Code"),
      Buffer.from([7, 0, 9]),
      utf8("java/lang/Exception"),
      Buffer.from([5, 0, 0, 0, 0, 0, 0, 0, 1]),
      utf8("[Ljava/lang/Exception;"),
      Buffer.from([7, 0, 12]),
    ];
    const header = Buffer.alloc(10);
    header.writeUInt32BE(0xcafebabe, 0);
    header.writeUInt16BE(65, 6);
    header.writeUInt16BE(14, 8);
    const codeAttrBody = Buffer.alloc(
      12 + codeBytes.length + entries.length * 8,
    );
    codeAttrBody.writeUInt16BE(1, 0);
    codeAttrBody.writeUInt16BE(1, 2);
    codeAttrBody.writeUInt32BE(codeBytes.length, 4);
    Buffer.from(codeBytes).copy(codeAttrBody, 8);
    let pos = 8 + codeBytes.length;
    codeAttrBody.writeUInt16BE(entries.length, pos);
    pos += 2;
    for (const [startPc, endPc, handlerPc, catchType] of entries) {
      codeAttrBody.writeUInt16BE(startPc, pos);
      codeAttrBody.writeUInt16BE(endPc, pos + 2);
      codeAttrBody.writeUInt16BE(handlerPc, pos + 4);
      codeAttrBody.writeUInt16BE(catchType, pos + 6);
      pos += 8;
    }
    codeAttrBody.writeUInt16BE(0, pos);
    const methodHeader = Buffer.alloc(14);
    [0x0001, 5, 6, 1, 7].forEach((value, index) =>
      methodHeader.writeUInt16BE(value, index * 2),
    );
    methodHeader.writeUInt32BE(codeAttrBody.length, 10);
    const classPrefix = Buffer.alloc(12);
    [0x21, 1, 3, 0, 0, 1].forEach((value, index) =>
      classPrefix.writeUInt16BE(value, index * 2),
    );
    return Buffer.concat([
      header,
      ...constants,
      classPrefix,
      methodHeader,
      codeAttrBody,
      Buffer.alloc(2),
    ]);
  };
  for (const entries of [
    [[0, 1, 0, 0]],
    [[0, 1, 0, 8]],
    [[0, 2, 1, 8]],
    [[0, 2, 1, 13]],
    [
      [0, 1, 1, 8],
      [0, 2, 0, 0],
    ],
  ] as const) {
    const { items } = readCode(classWithExceptions(entries));
    expect(items[0]?.bytecode).toMatchObject({
      status: "present",
      exception_count: entries.length,
    });
  }
  for (const entries of [
    [[0, 1, 0, 14]],
    [[0, 1, 0, 65_535]],
    [[0, 1, 0, 5]],
    [[0, 1, 0, 11]],
    [[1, 1, 0, 0]],
    [[2, 1, 0, 0]],
    [[0, 3, 0, 0]],
    [[0, 1, 2, 0]],
    [[0, 1, 3, 0]],
    [
      [0, 2, 1, 8],
      [0, 1, 0, 5],
    ],
  ] as const) {
    const { items } = readCode(classWithExceptions(entries));
    expect(items[0]?.bytecode).toEqual({
      status: "unavailable",
      reason: "malformed-code",
    });
  }
});

it("enforces the JVM code_length range even if the enclosing bytes fit", () => {
  for (const length of [0, 65_536]) {
    const { items } = readCode(javaClassFileWithSizedCode(length));
    expect(items[0]?.bytecode).toEqual({
      status: "unavailable",
      reason: "malformed-code",
    });
  }
});

it("bounds large method pages after hex encoding and resumes at the first omitted method", () => {
  const count = 9;
  const bytes = javaClassFileWithSizedCode(65_535, count);
  const first = readCode(bytes);
  expect(first.byte_limited).toBe(true);
  expect(first.items[0]?.bytecode).toMatchObject({
    status: "present",
    byte_length: 65_535,
  });
  expect(Buffer.byteLength(JSON.stringify(first))).toBeLessThanOrEqual(
    ANALYSIS_VIEW_PAGE_BYTES,
  );
  expect(first.coverage.next_offset).toBe(first.items.length);
  const second = readCode(bytes, first.coverage.next_offset!);
  expect(second.coverage.exhausted).toBe(true);
  expect([...first.items, ...second.items].map((row) => row.index)).toEqual(
    Array.from({ length: count }, (_, i) => i),
  );
});

it("preserves symbolic references when the owner or selected text is unreadable", () => {
  const bytes = javaClassFileWithReferences();
  for (const text of ["read", "sample/Reader"]) {
    const start = bytes.indexOf(text);
    expect(start).toBeGreaterThan(0);
    bytes[start] = 0;
  }
  const identity = parseJvmClassMetadata(bytes);
  if (!identity) throw new Error("Expected JVM class");
  const read = (
    filters: { name?: string; descriptor?: string; owner?: string } = {},
  ) => {
    const page = new JvmReferencePage(
      {
        table: "references",
        offset: 0,
        limit: 10,
        ...filters,
      },
      identity,
    );
    expect(parseJvmClassMetadata(bytes, page)).toEqual(identity);
    return page.result();
  };
  const all = read();
  expect(all.items[1]).toMatchObject({ owner: "sample/Targets", name: "size" });
  expect(all.items[2]).toMatchObject({
    owner: null,
    name: null,
    descriptor: "()I",
  });
  expect(all.limitations).toHaveLength(1);
  expect(read({ owner: "sample/Targets" })).toMatchObject({
    filter_coverage: { table_total: 5, unresolved: 1 },
    coverage: { total: 4 },
  });
  expect(read({ owner: "missing", descriptor: "I" })).toMatchObject({
    filter_coverage: { table_total: 5, unresolved: 0 },
    coverage: { total: 0 },
  });
  expect(read({ name: "read", descriptor: "()I" })).toMatchObject({
    filter_coverage: { table_total: 5, unresolved: 3 },
    coverage: { total: 0, exhausted: true },
    items: [],
  });
});
