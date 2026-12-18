import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect } from "vitest";
import { parseEvidence } from "../../../src/domain/evidence.js";
import { jvmMemberResultSchema } from "../../../src/domain/java/jvmMembers.js";
import {
  javaClassFile,
  javaClassFileWithDeclarations,
  javaClassFileWithOverloads,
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
