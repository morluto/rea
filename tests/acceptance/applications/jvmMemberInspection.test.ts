import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect } from "vitest";
import { parseEvidence } from "../../../src/domain/evidence.js";
import { jvmMemberResultSchema } from "../../../src/domain/java/jvmMembers.js";
import {
  javaClassFile,
  javaClassFileWithDeclarations,
  javaClassFileWithReferences,
  javaClassFileWithCode,
} from "../../fixtures/javaClassFile.js";
import { lazyLocalToolsMcp } from "../../fixtures/localToolsMcp.js";
import { parseMcpToolError } from "../../fixtures/mcpToolError.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { cliTest } from "../../support/cli/cliFixture.js";
import { callOk } from "../../support/mcp/toolResult.js";

const sharedMcp = lazyLocalToolsMcp();

cliTest(
  "reads JVM declarations and original byte ranges through both adapters",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-jvm-declarations-");
    const path = join(root, "Hello.class");
    const bytes = javaClassFileWithDeclarations();
    await writeFile(path, bytes);
    const { call } = await sharedMcp();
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
  "applies every member selection option through both adapters",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-jvm-selection-");
    const path = join(root, "Hello.class");
    const { call } = await sharedMcp();
    for (const { bytes, input, flags, expected } of [
      {
        bytes: javaClassFileWithReferences(),
        input: {
          table: "references",
          owner: "sample/Targets",
          name: "read",
          descriptor: "()I",
        },
        flags: [
          "--owner",
          "sample/Targets",
          "--name",
          "read",
          "--descriptor",
          "()I",
        ],
        expected: {
          items: [
            { constant_pool_index: 7, owner: "sample/Targets", name: "read" },
            { constant_pool_index: 11, owner: "sample/Targets", name: "read" },
          ],
        },
      },
      {
        bytes: javaClassFileWithCode(),
        input: { table: "methods", name: "value", include_bytecode: true },
        flags: ["--name", "value", "--include-bytecode"],
        expected: {
          items: [
            {
              name: "value",
              bytecode: { status: "present", bytes_hex: "08ac" },
            },
          ],
        },
      },
    ]) {
      await writeFile(path, bytes);
      await callOk(call, "open_binary", { path });
      const reply = await callOk(call, "inspect_jvm_members", input);
      const selected = parseEvidence(reply.structuredContent).normalized_result;
      expect(selected).toMatchObject(expected);
      const output = await cli.run({
        arguments: [
          "inspect-jvm-members",
          path,
          "--table",
          input.table,
          ...flags,
          "--json",
        ],
      });
      expect(output.exitCode, output.stdout + output.stderr).toBe(0);
      expect(parseEvidence(output.json).normalized_result).toEqual(selected);
      expect((await readFile(path)).equals(bytes)).toBe(true);
    }
  },
);

cliTest(
  "names the option that does not fit the selected table in each adapter's spelling",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-jvm-rejected-option-");
    const path = join(root, "Hello.class");
    await writeFile(path, javaClassFileWithCode());
    const { call } = await sharedMcp();
    await callOk(call, "open_binary", { path });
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
    const reply = await call("inspect_jvm_members", {
      table: "fields",
      include_bytecode: true,
    });
    expect(parseMcpToolError(reply).error).toMatchObject(
      invalidSelection("include_bytecode"),
    );
    const output = await cli.run({
      arguments: [
        "inspect-jvm-members",
        path,
        "--table",
        "fields",
        "--include-bytecode",
        "--json",
      ],
    });
    expect(output.exitCode).toBe(1);
    expect(output.json).toMatchObject(invalidSelection("includeBytecode"));
  },
);
