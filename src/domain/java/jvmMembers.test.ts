import { createHash } from "node:crypto";
import { expect, it } from "vitest";
import {
  javaClassFile,
  javaClassFileWithDeclarations,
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

const memberPage = (bytes: Buffer, selection: Record<string, unknown>) => {
  const { table, ...rest } = jvmMemberInputSchema.parse(selection);
  const identity = parseJvmClassMetadata(bytes);
  if (identity === null) throw new Error("Expected intact class framing");
  const page =
    table === "references"
      ? new JvmReferencePage({ table, ...rest }, identity)
      : table === "interfaces" || table === "class_constants"
        ? new JvmClassNamePage({ table, ...rest }, identity)
        : new JvmMemberPage({ table, ...rest }, identity);
  expect(parseJvmClassMetadata(bytes, page)).toEqual(identity);
  return jvmMemberResultSchema.parse(page.result());
};

it("reads direct interfaces in declaration order", () => {
  const bytes = javaClassFileWithInterfaces();
  const all = memberPage(bytes, { table: "interfaces" });
  expect(all.items).toEqual([
    {
      index: 0,
      name: "java/lang/AutoCloseable",
      class_index: 10,
      name_index: 9,
      byte_offset: bytes.length - 10,
      byte_length: 2,
    },
    {
      index: 1,
      name: "sample/Reader",
      class_index: 6,
      name_index: 5,
      byte_offset: bytes.length - 8,
      byte_length: 2,
    },
  ]);
  expect(
    memberPage(bytes, { table: "interfaces", name: "sample/Reader" }),
  ).toMatchObject({
    items: [all.items[1]],
    filter_coverage: { table_total: 2, unresolved: 0 },
  });
  expect(
    memberPage(bytes, { table: "interfaces", name: "sample/reader" }).items,
  ).toEqual([]);
});

it("keeps array names and repeated class constants and leaves string constants out", () => {
  const bytes = javaClassFileWithInterfaces();
  const table = "class_constants";
  const all = memberPage(bytes, { table });
  if (all.table !== table) throw new Error("Missing class constants");
  expect(all.items.map((row) => [row.class_index, row.name])).toEqual([
    [1, "Hello"],
    [3, "java/lang/Object"],
    [6, "sample/Reader"],
    [8, "sample/Unused"],
    [10, "java/lang/AutoCloseable"],
    [14, "[Lsample/Reader;"],
    [15, "[Lsample/Reader;"],
  ]);
  for (const [index, row] of all.items.entries()) {
    expect(row).toMatchObject({ index, byte_length: 3 });
    expect(bytes[row.byte_offset]).toBe(7);
    expect(bytes.readUInt16BE(row.byte_offset + 1)).toBe(row.name_index);
  }
  const name = "[Lsample/Reader;";
  expect(memberPage(bytes, { table, name, limit: 1 })).toMatchObject({
    items: [all.items[5]],
    coverage: { total: 2, next_offset: 1 },
    filter_coverage: { table_total: 7, unresolved: 0 },
  });
  expect(memberPage(bytes, { table, name, offset: 1 }).items).toEqual([
    all.items[6],
  ]);
  expect(memberPage(bytes, { table, name: "sample/Literal" }).items).toEqual(
    [],
  );
});

it("keeps other declarations beside an undecodable name and pages past the end", () => {
  const bytes = javaClassFileWithDeclarations();
  const first = bytes.indexOf("first");
  expect(first).toBeGreaterThan(0);
  bytes[first] = 0;
  const page = memberPage(bytes, { table: "methods" });
  expect(page).toMatchObject({
    items: [
      { name: null, descriptor: "()V" },
      { name: "second", descriptor: "()V" },
      { name: "Hello", descriptor: "()V" },
    ],
    coverage: { total: 3, exhausted: true, next_offset: null },
  });
  expect(page.limitations).toHaveLength(1);
  expect(memberPage(bytes, { table: "methods", offset: 3 })).toMatchObject({
    items: [],
    coverage: { total: 3, examined: 0, exhausted: true, next_offset: null },
  });
});

it("pages exact overload matches without renumbering declarations", () => {
  const bytes = javaClassFileWithOverloads();
  const query = { table: "methods", name: "read", limit: 1 };
  expect(memberPage(bytes, query)).toMatchObject({
    filter_coverage: { table_total: 3, unresolved: 0 },
    items: [{ index: 0, name: "read", descriptor: "()I" }],
    coverage: { total: 2, next_offset: 1 },
  });
  const overload = { index: 2, name: "read", descriptor: "(I)I" };
  expect(memberPage(bytes, { ...query, offset: 1 })).toMatchObject({
    items: [overload],
    coverage: { total: 2, next_offset: null, exhausted: true },
  });
  expect(memberPage(bytes, { ...query, descriptor: "(I)I" })).toMatchObject({
    items: [overload],
    coverage: { total: 1, next_offset: null, exhausted: true },
  });
});

it("reads method bytecode and keeps the methods whose code cannot be read", () => {
  const bytes = javaClassFileWithCode();
  const code = Buffer.from([0x08, 0xac]);
  const all = memberPage(bytes, { table: "methods", include_bytecode: true });
  if (all.table !== "methods") throw new Error("Missing method table");
  expect(all.items).toMatchObject([
    {
      name: "broken",
      bytecode: { status: "unavailable", reason: "malformed-code" },
    },
    {
      name: "value",
      bytecode: {
        status: "present",
        byte_offset: all.items[1]!.byte_offset + 22,
        bytes_hex: "08ac",
        byte_length: 2,
        max_stack: 1,
        max_locals: 0,
        exception_count: 0,
        attribute_count: 1,
        sha256: createHash("sha256").update(code).digest("hex"),
      },
    },
    { name: "nativeValue", bytecode: { status: "absent" } },
    {
      name: "duplicate",
      bytecode: { status: "unavailable", reason: "duplicate-code" },
    },
  ]);
  const start = all.items[1]!.byte_offset + 22;
  expect(bytes.subarray(start, start + 2).equals(code)).toBe(true);
  expect(all.limitations).toHaveLength(1);
  expect(
    memberPage(bytes, {
      table: "methods",
      name: "value",
      include_bytecode: true,
    }),
  ).toMatchObject({ items: [all.items[1]], limitations: [] });
  const ordinary = memberPage(bytes, { table: "methods" });
  expect(ordinary.items.some((item) => Object.hasOwn(item, "bytecode"))).toBe(
    false,
  );
  expect(ordinary.limitations).toEqual([]);
});

it("reads symbolic references with their constant-pool identities", () => {
  const bytes = javaClassFileWithReferences();
  const table = "references";
  const all = memberPage(bytes, { table });
  if (all.table !== table) throw new Error("Missing references");
  const targets = { owner: "sample/Targets" };
  expect(all.items).toMatchObject([
    {
      ...targets,
      kind: "method",
      constant_pool_index: 7,
      name: "read",
      descriptor: "()I",
      class_index: 13,
      owner_index: 18,
      name_and_type_index: 14,
      name_index: 19,
      descriptor_index: 20,
    },
    {
      ...targets,
      kind: "field",
      constant_pool_index: 8,
      name: "size",
      descriptor: "I",
    },
    {
      kind: "interface-method",
      constant_pool_index: 9,
      owner: "sample/Reader",
      name: "read",
      descriptor: "()I",
    },
    { kind: "method", constant_pool_index: 10, descriptor: "(I)I" },
    { kind: "method", constant_pool_index: 11, name: "read" },
  ]);
  for (const row of all.items) {
    expect(row.byte_length).toBe(5);
    expect(bytes[row.byte_offset]).toBe(
      { field: 9, method: 10, "interface-method": 11 }[row.kind],
    );
    expect(bytes.readUInt16BE(row.byte_offset + 1)).toBe(row.class_index);
    expect(bytes.readUInt16BE(row.byte_offset + 3)).toBe(
      row.name_and_type_index,
    );
  }
  const query = { table, name: "read", descriptor: "()I", limit: 2 };
  expect(memberPage(bytes, query)).toMatchObject({
    filter_coverage: { table_total: 5, unresolved: 0 },
    items: [all.items[0], all.items[2]],
    coverage: { total: 3, next_offset: 2 },
  });
  expect(memberPage(bytes, { ...query, offset: 2 })).toMatchObject({
    items: [all.items[4]],
    coverage: { exhausted: true },
  });
  expect(memberPage(bytes, { ...query, ...targets })).toMatchObject({
    items: [all.items[0], all.items[4]],
    coverage: { total: 2, exhausted: true },
  });
  expect(memberPage(bytes, { table, owner: "sample.Targets" }).items).toEqual(
    [],
  );
});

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
  const read = (table: string, name?: string) =>
    memberPage(bytes, { table, ...(name === undefined ? {} : { name }) });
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
  const query = (filter: { name?: string; descriptor?: string }) =>
    memberPage(bytes, { table: "methods", limit: 1, ...filter });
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
  const page = memberPage(bytes, {
    table: "methods",
    offset,
    include_bytecode: true,
  });
  if (page.table !== "methods") throw new Error("Missing method table");
  return page;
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
  const read = (
    filters: { name?: string; descriptor?: string; owner?: string } = {},
  ) => memberPage(bytes, { table: "references", ...filters });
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
