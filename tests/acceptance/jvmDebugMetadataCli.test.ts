import {
  TextReader,
  Uint8ArrayReader,
  Uint8ArrayWriter,
  ZipWriter,
} from "@zip.js/zip.js";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";
import { contractNamed } from "../../src/cli/contractCliDescription.js";
import { JVM_DEBUG_METADATA_TOOL_CONTRACTS } from "../../src/contracts/java/jvmDebugMetadataToolContracts.js";
import { sha256Hex } from "../../src/kernel/sha256Hex.js";
import { jvmDebugClass } from "../fixtures/jvmDebugClass.js";
import { createTestTempFile } from "../fixtures/temporaryDirectory.js";
import { cliTest, type TestCli } from "../support/cli/cliFixture.js";

const contract = contractNamed(
  JVM_DEBUG_METADATA_TOOL_CONTRACTS,
  "inspect_jvm_debug_metadata",
);
const command = "inspect-jvm-debug-metadata";

const inspectBoth = async (
  cli: TestCli,
  path: string,
  jarClass?: { readonly internal_name: string; readonly java_release: number },
) => {
  const local = await cli.run({
    arguments: [
      command,
      path,
      "--json",
      ...(jarClass === undefined
        ? []
        : ["--jar-class", JSON.stringify(jarClass)]),
    ],
  });
  expect(local.exitCode, local.stdout + local.stderr).toBe(0);
  const call = await cli.sharedMcpCall!();
  const reply = await call("inspect_jvm_debug_metadata", {
    path,
    ...(jarClass === undefined ? {} : { jar_class: jarClass }),
  });
  expect(reply.isError, JSON.stringify(reply.content)).not.toBe(true);
  const evidence = contract.outputSchema.parse(local.json);
  const mcp = contract.outputSchema.parse(reply.structuredContent);
  expect(mcp.normalized_result).toEqual(evidence.normalized_result);
  expect(mcp.subject).toEqual(evidence.subject);
  return evidence.normalized_result;
};

cliTest(
  "binds JVM debug metadata to the exact multi-release JAR member through CLI and stdio MCP",
  async ({ cli }) => {
    const base = jvmDebugClass({ sourceExtension: [0x11] });
    const effective = jvmDebugClass({
      additionalLines: [2, 3],
      sourceExtension: [0x53, 0x4d, 0x41, 0x50, 0x00, 0xff],
    });
    const zip = new ZipWriter(new Uint8ArrayWriter());
    await zip.add(
      "META-INF/MANIFEST.MF",
      new TextReader("Manifest-Version: 1.0\r\nMulti-Release: true\r\n\r\n"),
    );
    await zip.add("Example.class", new Uint8ArrayReader(base));
    await zip.add(
      "META-INF/versions/11/Example.class",
      new Uint8ArrayReader(effective),
    );
    const bytes = await zip.close();
    const path = await createTestTempFile(
      "rea-jvm-debug-jar-",
      "example.jar",
      Buffer.from(bytes),
    );
    for (const [java_release, release, stored_path, classBytes] of [
      [8, 8, "Example.class", base],
      [17, 11, "META-INF/versions/11/Example.class", effective],
    ] as const) {
      const report = await inspectBoth(cli, path, {
        internal_name: "Example",
        java_release,
      });
      expect(report.artifact).toEqual({
        path,
        sha256: sha256Hex(bytes),
        bytes: bytes.length,
      });
      expect(report.selected_entry).toEqual({
        stored_path,
        release,
        sha256: sha256Hex(classBytes),
        bytes: classBytes.length,
      });
      expect(report.source_debug_extension.range?.bytes_hex).toBe(
        release === 11 ? "534d415000ff" : "11",
      );
      expect(
        report.methods[0]?.line_number_table.rows.map(
          ({ line_number }) => line_number,
        ),
      ).toEqual(release === 11 ? [1, 2, 3] : [1]);
    }
  },
);

cliTest(
  "reads compiler-emitted JVM debug metadata from loose classes through CLI and stdio MCP",
  async ({ cli }) => {
    const bytes = jvmDebugClass();
    const path = await createTestTempFile(
      "rea-jvm-debug-class-",
      "Example.class",
      bytes,
    );
    const report = await inspectBoth(cli, path);
    expect(report.artifact.sha256).toBe(sha256Hex(bytes));
    expect(report.selected_entry).toBeNull();
    expect(report.source_file).toEqual({
      presence: "present",
      name: "src/Example.java",
    });
    expect(report.methods[0]).toMatchObject({
      name: "run",
      descriptor: "(J)V",
      state: "present",
    });
  },
);

const real_root = process.env.REA_TEST_JVM_ARCHIVES;
const readJavapMethods = (text: string) =>
  text
    .replaceAll("\r\n", "\n")
    .split(/^ {2}(?=\S.+;\s*$)/m)
    .filter((block) => /^ {4}descriptor: /m.test(block));
const readJavapTable = (block: string, table: string) =>
  block.split("\n      " + table + ":\n")[1]?.split(/^ {6}\S/m)[0] ?? "";
const readJavapLocals = (block: string, table: string) =>
  [
    ...readJavapTable(block, table).matchAll(
      /^\s+(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(\S+)\s*$/gm,
    ),
  ].map(([, start, length, slot, name, type]) => [
    Number(start),
    Number(length),
    Number(slot),
    name,
    type,
  ]);

it.each([
  ["LF", "\n"],
  ["CRLF", "\r\n"],
] as const)("reads javap debug tables with %s line endings", (_, newline) => {
  const [method] = readJavapMethods(
    [
      "  public void run();",
      "    descriptor: ()V",
      "    Code:",
      "      LineNumberTable:",
      "        line 3: 0",
      "      LocalVariableTable:",
      "        Start  Length  Slot  Name   Signature",
      "            0       1     0  this   LExample;",
      "",
    ].join(newline),
  );
  expect(method).toBeDefined();
  expect(readJavapTable(method!, "LineNumberTable")).toContain("line 3: 0");
  expect(readJavapLocals(method!, "LocalVariableTable")).toEqual([
    [0, 1, 0, "this", "LExample;"],
  ]);
});

cliTest.skipIf(real_root === undefined)(
  "matches javap rows for owned javac -g and -g:none builds through both adapters",
  async ({ cli }) => {
    if (real_root === undefined) throw new Error("Missing JDK fixture root");
    const jar = await inspectBoth(cli, join(real_root, "library.jar"), {
      internal_name: "example/Version",
      java_release: 17,
    });
    const effective = await readFile(join(real_root, "17.class"));
    expect(jar.selected_entry).toEqual({
      stored_path: await readFile(join(real_root, "17.entry"), "utf8"),
      release: 11,
      sha256: sha256Hex(effective),
      bytes: effective.length,
    });
    for (const kind of ["full", "stripped"]) {
      const path = join(real_root, "debug", kind, "DebugOracle.class");
      const oracle = await readFile(
        join(real_root, "debug", kind, "javap.txt"),
        "utf8",
      );
      const report = await inspectBoth(cli, path);
      const blocks = readJavapMethods(oracle);
      expect(report.methods).toHaveLength(3);
      expect(blocks).toHaveLength(3);
      for (const block of blocks) {
        const descriptor = /^ {4}descriptor: (\S+)/m.exec(block)?.[1];
        const method = report.methods.find(
          (row) => row.descriptor === descriptor,
        );
        if (method === undefined)
          throw new Error("Missing javap method " + descriptor);
        const lines = [
          ...readJavapTable(block, "LineNumberTable").matchAll(
            /line (\d+): (\d+)/g,
          ),
        ].map(([, line, start]) => [Number(start), Number(line)]);
        expect(
          method.line_number_table.rows.map((row) => [
            row.start_pc,
            row.line_number,
          ]),
        ).toEqual(lines);
        expect(
          method.local_variable_table.rows.map((row) => [
            row.start_pc,
            row.length,
            row.slot,
            row.name,
            row.descriptor,
          ]),
        ).toEqual(readJavapLocals(block, "LocalVariableTable"));
        expect(
          method.local_variable_type_table.rows.map((row) => [
            row.start_pc,
            row.length,
            row.slot,
            row.name,
            row.signature,
          ]),
        ).toEqual(readJavapLocals(block, "LocalVariableTypeTable"));
        expect(method.state).toBe(kind === "full" ? "present" : "stripped");
      }
      if (kind === "full") {
        const reusable = report.methods.find(
          (method) => method.descriptor === "(I)I",
        );
        expect(reusable?.reused_slots).toContain(2);
        expect(
          reusable?.local_variable_table.rows
            .filter(({ slot }) => slot === 2)
            .map(({ name }) => name),
        ).toEqual(["plus", "minus"]);
      }
    }
  },
);
