import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect } from "vitest";
import { parseEvidence } from "../../../src/domain/evidence.js";
import { jvmMemberResultSchema } from "../../../src/domain/java/jvmMembers.js";
import {
  javaClassFile,
  javaClassFileWithDeclarations,
  javaClassFileWithInterfaces,
  javaClassFileWithOverloads,
  javaClassFileWithReferences,
  javaClassFileWithCode,
} from "../../fixtures/javaClassFile.js";
import { connectLocalToolsMcp } from "../../fixtures/localToolsMcp.js";
import { parseMcpToolError } from "../../fixtures/mcpToolError.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { cliTest } from "../../support/cli/cliFixture.js";
import { callOk } from "../../support/mcp/toolResult.js";

cliTest(
  "reads JVM declarations and original byte ranges through both adapters",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-jvm-declarations-");
    const path = join(root, "Hello.class");
    const bytes = javaClassFileWithDeclarations();
    await writeFile(path, bytes);
    const { call } = await connectLocalToolsMcp();
    await callOk(call, "open_binary", { path });
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    for (const [table, offset, total, facts] of [
      [
        "fields",
        0,
        2,
        {
          name: "field",
          descriptor: "J",
          name_index: 9,
          descriptor_index: 10,
          access_flag_names: ["public"],
          attribute_count: 1,
          byte_length: 14,
        },
      ],
      [
        "methods",
        1,
        3,
        {
          name: "second",
          descriptor: "()V",
          name_index: 15,
          descriptor_index: 12,
          access_flag_names: ["public", "abstract"],
          attribute_count: 0,
          byte_length: 8,
        },
      ],
    ] as const) {
      const result = await cli.run({
        arguments: [
          "inspect-jvm-members",
          path,
          "--table",
          table,
          "--offset",
          String(offset),
          "--limit",
          "1",
          "--json",
        ],
      });
      expect(result.exitCode, result.stdout + result.stderr).toBe(0);
      const mcp = await callOk(call, "inspect_jvm_members", {
        table,
        offset,
        limit: 1,
      });
      const from = (input: unknown) => {
        const evidence = parseEvidence(input);
        expect(evidence.operation).toBe("inspect_jvm_members");
        expect(evidence.subject).toMatchObject({
          local_path: path,
          identity: { sha256, format: "jvm-class" },
        });
        return jvmMemberResultSchema.parse(evidence.normalized_result);
      };
      const page = from(result.json);
      if (page.table !== table) throw new Error("Missing declaration table");
      expect(from(mcp.structuredContent)).toEqual(page);
      expect(page).toMatchObject({
        internal_name: "Hello",
        table,
        items: [{ ...facts, index: offset }],
        coverage: {
          examined: 1,
          total,
          next_offset: offset + 1,
          exhausted: false,
        },
        byte_limited: false,
        limitations: [],
      });
      const row = page.items[0]!;
      expect(bytes.readUInt16BE(row.byte_offset)).toBe(row.access_flags);
      expect(bytes.readUInt16BE(row.byte_offset + 2)).toBe(row.name_index);
      expect(bytes.readUInt16BE(row.byte_offset + 4)).toBe(
        row.descriptor_index,
      );
    }
    expect((await readFile(path)).equals(bytes)).toBe(true);
    await writeFile(path, javaClassFile());
    const stale = await call("inspect_jvm_members", { table: "methods" });
    expect(parseMcpToolError(stale).error).toMatchObject({
      code: "artifact_operation_failed",
      category: "integrity_mismatch",
      details: { integrity_check: "admitted-identity" },
    });
  },
);

cliTest(
  "reads direct JVM interfaces in declaration order, excluding unrelated class constants",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-jvm-interfaces-");
    const path = join(root, "Hello.class");
    const bytes = javaClassFileWithInterfaces();
    await writeFile(path, bytes);
    const { call } = await connectLocalToolsMcp();
    await callOk(call, "open_binary", { path });
    const inspect = async (options: Record<string, unknown>) => {
      const result = await callOk(call, "inspect_jvm_members", {
        table: "interfaces",
        ...options,
      });
      const evidence = parseEvidence(result.structuredContent);
      expect(evidence.subject).toMatchObject({
        identity: { sha256: createHash("sha256").update(bytes).digest("hex") },
      });
      return jvmMemberResultSchema.parse(evidence.normalized_result);
    };
    const first = await inspect({ limit: 1 });
    expect(first).toMatchObject({
      table: "interfaces",
      items: [
        {
          index: 0,
          name: "java/lang/AutoCloseable",
          class_index: 10,
          name_index: 9,
        },
      ],
      coverage: { total: 2, next_offset: 1 },
    });
    const last = await inspect({ offset: first.coverage.next_offset });
    expect(last.items).toEqual([
      {
        index: 1,
        name: "sample/Reader",
        class_index: 6,
        name_index: 5,
        byte_offset: bytes.length - 8,
        byte_length: 2,
      },
    ]);
    const name = "sample/Reader";
    const selected = await cli.run({
      arguments: [
        "inspect-jvm-members",
        path,
        "--table",
        "interfaces",
        "--name",
        name,
        "--json",
      ],
    });
    expect(selected.exitCode, selected.stdout + selected.stderr).toBe(0);
    const exact = await inspect({ name });
    expect(parseEvidence(selected.json).normalized_result).toEqual(exact);
    expect(exact.items).toEqual(last.items);
    expect(exact.filter_coverage).toEqual({ table_total: 2, unresolved: 0 });
    expect((await inspect({ name: "sample/reader" })).items).toEqual([]);
    const invalid = await call("inspect_jvm_members", {
      table: "interfaces",
      descriptor: "()V",
    });
    expect(parseMcpToolError(invalid).error).toMatchObject({
      code: "invalid_request",
      details: { issues: [{ path: ["descriptor"], reason: "invalid_value" }] },
    });
  },
);

cliTest(
  "preserves class constants, array names and repeated slots without treating strings as classes",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-jvm-constants-");
    const path = join(root, "Hello.class");
    const bytes = javaClassFileWithInterfaces();
    await writeFile(path, bytes);
    const { call } = await connectLocalToolsMcp();
    await callOk(call, "open_binary", { path });
    const inspect = async (selection: Record<string, unknown>) => {
      const response = await callOk(call, "inspect_jvm_members", {
        table: "class_constants",
        ...selection,
      });
      const evidence = parseEvidence(response.structuredContent);
      const page = jvmMemberResultSchema.parse(evidence.normalized_result);
      if (page.table !== "class_constants")
        throw new Error("Missing class constants");
      return page;
    };
    const all = await inspect({});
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
      expect(row.index).toBe(index);
      expect(row.byte_length).toBe(3);
      expect(bytes[row.byte_offset]).toBe(7);
      expect(bytes.readUInt16BE(row.byte_offset + 1)).toBe(row.name_index);
    }
    const name = "[Lsample/Reader;";
    const first = await inspect({ name, limit: 1 });
    expect(first.coverage).toMatchObject({ total: 2, next_offset: 1 });
    expect(first.filter_coverage).toEqual({ table_total: 7, unresolved: 0 });
    const last = await inspect({ name, offset: first.coverage.next_offset });
    expect([...first.items, ...last.items]).toEqual(all.items.slice(-2));
    const selected = await cli.run({
      arguments: [
        "inspect-jvm-members",
        path,
        "--table",
        "class_constants",
        "--name",
        name,
        "--offset",
        "1",
        "--json",
      ],
    });
    expect(selected.exitCode, selected.stdout + selected.stderr).toBe(0);
    expect(parseEvidence(selected.json).normalized_result).toEqual(last);
    expect((await inspect({ name: "sample/Literal" })).items).toEqual([]);
  },
);

cliTest(
  "preserves undecodable JVM names and independent declarations",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-jvm-member-text-");
    const path = join(root, "Hello.class");
    const bytes = javaClassFileWithDeclarations();
    const first = bytes.indexOf("first");
    expect(first).toBeGreaterThan(0);
    bytes[first] = 0;
    await writeFile(path, bytes);
    const result = await cli.run({
      arguments: ["inspect-jvm-members", path, "--table", "methods", "--json"],
    });
    expect(result.exitCode, result.stdout + result.stderr).toBe(0);
    const page = jvmMemberResultSchema.parse(
      parseEvidence(result.json).normalized_result,
    );
    if (page.table !== "methods") throw new Error("Missing method table");
    expect(
      page.items.map(({ name, descriptor }) => [name, descriptor]),
    ).toEqual([
      [null, "()V"],
      ["second", "()V"],
      ["Hello", "()V"],
    ]);
    expect(page.limitations).toHaveLength(1);
    expect(page.coverage).toMatchObject({
      total: 3,
      exhausted: true,
      next_offset: null,
    });
    const { call } = await connectLocalToolsMcp();
    await callOk(call, "open_binary", { path });
    const empty = await callOk(call, "inspect_jvm_members", {
      table: "methods",
      offset: 3,
    });
    expect(
      parseEvidence(empty.structuredContent).normalized_result,
    ).toMatchObject({
      items: [],
      coverage: { total: 3, examined: 0, exhausted: true, next_offset: null },
    });
  },
);

cliTest(
  "pages exact JVM overload matches without renumbering declarations",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-jvm-overloads-");
    const path = join(root, "Hello.class");
    await writeFile(path, javaClassFileWithOverloads());
    const { call } = await connectLocalToolsMcp();
    await callOk(call, "open_binary", { path });
    const query = { table: "methods", name: "read", limit: 1 };
    const read = (raw: unknown) =>
      jvmMemberResultSchema.parse(parseEvidence(raw).normalized_result);
    const first = read(
      (await callOk(call, "inspect_jvm_members", query)).structuredContent,
    );
    expect(first).toMatchObject({
      filter_coverage: { table_total: 3, unresolved: 0 },
      items: [{ index: 0, name: "read", descriptor: "()I" }],
      coverage: { total: 2, next_offset: 1 },
    });
    const next = read(
      (
        await callOk(call, "inspect_jvm_members", {
          ...query,
          offset: first.coverage.next_offset,
        })
      ).structuredContent,
    );
    expect(next).toMatchObject({
      items: [{ index: 2, name: "read", descriptor: "(I)I" }],
      coverage: { total: 2, next_offset: null, exhausted: true },
    });
    const selected = await cli.run({
      arguments: [
        "inspect-jvm-members",
        path,
        "--table",
        "methods",
        "--name",
        "read",
        "--descriptor",
        "(I)I",
        "--json",
      ],
    });
    expect(selected.exitCode, selected.stdout + selected.stderr).toBe(0);
    const same = await callOk(call, "inspect_jvm_members", {
      table: "methods",
      name: "read",
      descriptor: "(I)I",
    });
    expect(read(selected.json)).toEqual(read(same.structuredContent));
    expect(read(selected.json)).toMatchObject({
      items: next.items,
      coverage: { total: 1, next_offset: null, exhausted: true },
      filter_coverage: { table_total: 3, unresolved: 0 },
    });
  },
);

cliTest(
  "retrieves selected JVM method bytecode without losing other declarations on failure",
  async ({ cli }) => {
    const dir = await createTestTempDirectory("rea-jvm-code-");
    const path = join(dir, "Hello.class");
    const bytes = javaClassFileWithCode();
    await writeFile(path, bytes);
    const { call } = await connectLocalToolsMcp();
    await callOk(call, "open_binary", { path });
    const inspect = async (params: Record<string, unknown>) => {
      const response = await callOk(call, "inspect_jvm_members", {
        table: "methods",
        ...params,
      });
      const page = jvmMemberResultSchema.parse(
        parseEvidence(response.structuredContent).normalized_result,
      );
      if (page.table !== "methods") throw new Error("Missing method table");
      return page;
    };
    const all = await inspect({ include_bytecode: true });
    const code = Buffer.from([0x08, 0xac]);
    expect(all.items).toMatchObject([
      {
        name: "broken",
        bytecode: { status: "unavailable", reason: "malformed-code" },
      },
      {
        name: "value",
        bytecode: {
          status: "present",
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
    expect(all.limitations).toHaveLength(1);
    const selected = await inspect({ name: "value", include_bytecode: true });
    expect(selected.items).toEqual([all.items[1]]);
    expect(selected.limitations).toEqual([]);
    const row = selected.items[0]!;
    if (row.bytecode?.status !== "present")
      throw new Error("Missing method code");
    const start = row.bytecode.byte_offset;
    expect(start).toBe(row.byte_offset + 22);
    expect(
      bytes.subarray(start, start + row.bytecode.byte_length).equals(code),
    ).toBe(true);
    const ordinary = await inspect({});
    expect(
      ordinary.items.every((item) => !Object.hasOwn(item, "bytecode")),
    ).toBe(true);
    expect(ordinary.limitations).toEqual([]);
    const response = await cli.run({
      arguments: [
        "inspect-jvm-members",
        path,
        "--table",
        "methods",
        "--name",
        "value",
        "--include-bytecode",
        "--json",
      ],
    });
    expect(response.exitCode, response.stdout + response.stderr).toBe(0);
    expect(parseEvidence(response.json).normalized_result).toEqual(selected);
    expect((await readFile(path)).equals(bytes)).toBe(true);
    const fields = await call("inspect_jvm_members", {
      table: "fields",
      include_bytecode: true,
    });
    const rejection = parseMcpToolError(fields).error;
    const invalidSelection = (field: string) => ({
      code: "invalid_request",
      retry_class: "change_first",
      recovery: {
        kind: "inspect_input_contract",
        operation: "inspect_jvm_members",
      },
      details: {
        operation: "inspect_jvm_members",
        issues: [
          {
            path: [field],
            reason: "invalid_value",
            message: 'Select table "methods" to include original JVM bytecode.',
          },
        ],
      },
    });
    expect(rejection).toMatchObject(invalidSelection("include_bytecode"));
    const invalid = await cli.run({
      arguments: [
        "inspect-jvm-members",
        path,
        "--table",
        "fields",
        "--include-bytecode",
        "--json",
      ],
    });
    expect(invalid.exitCode).toBe(1);
    expect(invalid.json).toMatchObject(invalidSelection("includeBytecode"));
  },
);

cliTest(
  "reports symbolic JVM member references without resolving classes or implying calls",
  async ({ cli }) => {
    const dir = await createTestTempDirectory("rea-jvm-references-");
    const path = join(dir, "Hello.class");
    const bytes = javaClassFileWithReferences();
    await writeFile(path, bytes);
    const { call } = await connectLocalToolsMcp();
    await callOk(call, "open_binary", { path });
    const inspect = async (options: Record<string, unknown>) => {
      const result = await callOk(call, "inspect_jvm_members", {
        table: "references",
        ...options,
      });
      const evidence = parseEvidence(result.structuredContent);
      expect(evidence.subject).toMatchObject({
        identity: { sha256: createHash("sha256").update(bytes).digest("hex") },
      });
      const page = jvmMemberResultSchema.parse(evidence.normalized_result);
      if (page.table !== "references") throw new Error("Missing references");
      return page;
    };
    const all = await inspect({});
    expect(all.items).toMatchObject([
      {
        kind: "method",
        constant_pool_index: 7,
        owner: "sample/Targets",
        name: "read",
        descriptor: "()I",
      },
      {
        kind: "field",
        constant_pool_index: 8,
        owner: "sample/Targets",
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
    expect(all.items[0]).toMatchObject({
      class_index: 13,
      owner_index: 18,
      name_and_type_index: 14,
      name_index: 19,
      descriptor_index: 20,
    });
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
    const query = { name: "read", descriptor: "()I", limit: 2 };
    const first = await inspect(query);
    expect(first).toMatchObject({
      filter_coverage: { table_total: 5, unresolved: 0 },
      items: [all.items[0], all.items[2]],
      coverage: { total: 3, next_offset: 2 },
    });
    const last = await inspect({
      ...query,
      offset: first.coverage.next_offset,
    });
    expect(last.items).toEqual([all.items[4]]);
    expect(last.coverage.exhausted).toBe(true);
    const selected = await cli.run({
      arguments: [
        "inspect-jvm-members",
        path,
        "--table",
        "references",
        "--name",
        query.name,
        "--descriptor",
        query.descriptor,
        "--limit",
        String(query.limit),
        "--json",
      ],
    });
    expect(selected.exitCode, selected.stdout + selected.stderr).toBe(0);
    expect(parseEvidence(selected.json).normalized_result).toEqual(first);
    const owner = "sample/Targets";
    const exact = await inspect({ ...query, owner });
    expect(exact).toMatchObject({
      items: [all.items[0], all.items[4]],
      coverage: { total: 2, exhausted: true },
      filter_coverage: { table_total: 5, unresolved: 0 },
    });
    expect((await inspect({ owner: "sample.Targets" })).items).toEqual([]);
    const fromCli = await cli.run({
      arguments: [
        "inspect-jvm-members",
        path,
        "--table",
        "references",
        "--owner",
        owner,
        "--name",
        query.name,
        "--descriptor",
        query.descriptor,
        "--json",
      ],
    });
    expect(fromCli.exitCode, fromCli.stdout + fromCli.stderr).toBe(0);
    expect(parseEvidence(fromCli.json).normalized_result).toEqual(exact);
    const rejection = {
      code: "invalid_request",
      details: { issues: [{ path: ["owner"], reason: "invalid_value" }] },
    };
    const invalid = await call("inspect_jvm_members", {
      table: "fields",
      owner,
    });
    expect(parseMcpToolError(invalid).error).toMatchObject(rejection);
    const invalidCli = await cli.run({
      arguments: [
        "inspect-jvm-members",
        path,
        "--table",
        "fields",
        "--owner",
        owner,
        "--json",
      ],
    });
    expect(invalidCli.exitCode).toBe(1);
    expect(invalidCli.json).toMatchObject(rejection);
    expect((await readFile(path)).equals(bytes)).toBe(true);
  },
);
