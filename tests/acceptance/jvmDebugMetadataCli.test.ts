import {
  TextReader,
  Uint8ArrayReader,
  Uint8ArrayWriter,
  ZipWriter,
} from "@zip.js/zip.js";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { contractNamed } from "../../src/cli/contractCliDescription.js";
import { JVM_DEBUG_METADATA_TOOL_CONTRACTS } from "../../src/contracts/java/jvmDebugMetadataToolContracts.js";
import { isRecord } from "../../src/kernel/isRecord.js";
import { createServer } from "../../src/server/createServer.js";
import { ToolResultDelivery } from "../../src/server/ToolResultDelivery.js";
import { createTestBinarySession } from "../fixtures/binarySession.js";
import { sha256Hex } from "../../src/kernel/sha256Hex.js";
import { jvmDebugClass } from "../fixtures/jvmDebugClass.js";
import { connectLocalToolsMcp } from "../fixtures/localToolsMcp.js";
import {
  parseCancelledMcpDelivery,
  parseMcpToolError,
} from "../fixtures/mcpToolError.js";
import { createTestTempFile } from "../fixtures/temporaryDirectory.js";
import { cliTest, type TestCli } from "../support/cli/cliFixture.js";
import { closedAfterTest } from "../support/closedAfterTest.js";
import { phaseArrival, settledCause } from "../support/lifecycleHarness.js";
import { callStructured, mcpTest } from "../support/mcp/mcpFixture.js";
import { observeToolCall } from "../support/mcpToolCallObserver.js";

const contract = contractNamed(
  JVM_DEBUG_METADATA_TOOL_CONTRACTS,
  "inspect_jvm_debug_metadata",
);
const command = "inspect-jvm-debug-metadata";

mcpTest(
  "stops projecting JVM local-variable rows when the MCP caller cancels",
  async ({ mcp }) => {
    const session = createTestBinarySession(() => {
      throw new Error("JVM debug metadata must not start a deep provider");
    });
    closedAfterTest(session);
    const client = await mcp.connect(
      createServer({ kind: "session", session }),
    );
    const count = 520;
    const bytes = jvmDebugClass({
      maxLocals: count + 2,
      locals: Array.from({ length: count }, (_, i) => ({
        slot: i + 2,
        descriptor: "I",
        startPc: i,
        length: 1,
      })),
      code: [...Array.from({ length: count }, () => 0), 0xb1],
    });
    const path = await createTestTempFile(
      "rea-jvm-debug-cancel-",
      "Example.class",
      bytes,
    );
    const request = {
      name: "inspect_jvm_debug_metadata",
      arguments: { path, row_limit: count },
    };
    const controller = new AbortController();
    const reason = new Error("cancel local-variable projection");
    const queued = phaseArrival();
    const observed = observeToolCall(request.name, { kind: "none" });
    const delivery = vi.spyOn(
      ToolResultDelivery.prototype,
      "toPartialErrorToolResult",
    );
    const push = Array.prototype.push;
    const visited = new Set<number>();
    const scan = vi.spyOn(Array.prototype, "push").mockImplementation(function (
      this: unknown[],
      ...values: unknown[]
    ) {
      const row = values.length === 1 ? values[0] : undefined;
      if (
        isRecord(row) &&
        row.name === "x" &&
        row.descriptor === "I" &&
        typeof row.slot === "number" &&
        row.slot >= 2 &&
        row.slot < count + 2 &&
        row.start_pc === row.slot - 2
      ) {
        if (visited.size === 0) {
          setImmediate(() => controller.abort(reason));
          queued.arrive();
        }
        visited.add(row.slot);
      }
      return Reflect.apply(push, this, values) as number;
    });
    const restore = () => {
      scan.mockRestore();
      delivery.mockRestore();
      observed.restore();
    };
    onTestFinished(() => {
      controller.abort();
      restore();
    });

    const pending = settledCause(
      client.callTool(request, { signal: controller.signal }),
    );
    await queued.reached(pending, reason.message);
    expect.soft(await pending).toMatchObject({
      code: "REQUEST_TIMEOUT",
      message: expect.stringContaining(reason.message),
    });
    await observed.settled(new Promise<never>(() => undefined), request.name);
    const [prepared] = delivery.mock.results;
    restore();
    expect.soft(visited.size).toBeLessThan(count);
    expect(observed.replies).toHaveLength(0);
    if (prepared?.type !== "return")
      throw new Error("Expected cancellation delivery");
    const error = parseCancelledMcpDelivery(await prepared.value);
    expect(error.details?.partial_observation).toEqual({
      kind: "jvm-debug-artifact",
      artifact: { path, sha256: sha256Hex(bytes), bytes: bytes.length },
      selected_entry: null,
    });
    await expect(client.ping()).resolves.toEqual({});

    const retry = contract.outputSchema.parse(
      await callStructured(client, request.name, request.arguments),
    );
    expect(
      retry.normalized_result.methods[0]?.local_variable_table.rows.map(
        ({ slot }) => slot,
      ),
    ).toEqual(Array.from({ length: count }, (_, i) => i + 2));
  },
);

const inspectBoth = async (
  cli: TestCli,
  path: string,
  {
    jarClass,
    rowLimit,
  }: {
    readonly jarClass?: {
      readonly internal_name: string;
      readonly java_release: number;
    };
    readonly rowLimit?: number;
  } = {},
) => {
  const local = await cli.run({
    arguments: [
      command,
      path,
      "--json",
      ...(jarClass === undefined
        ? []
        : ["--jar-class", JSON.stringify(jarClass)]),
      ...(rowLimit === undefined ? [] : ["--row-limit", String(rowLimit)]),
    ],
  });
  expect(local.exitCode, local.stdout + local.stderr).toBe(0);
  const call = await cli.sharedMcpCall!();
  const reply = await call("inspect_jvm_debug_metadata", {
    path,
    ...(jarClass === undefined ? {} : { jar_class: jarClass }),
    ...(rowLimit === undefined ? {} : { row_limit: rowLimit }),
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
        jarClass: { internal_name: "Example", java_release },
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
  "applies and updates the ZIP member limit for JVM debug metadata",
  async ({ cli }) => {
    const zip = new ZipWriter(new Uint8ArrayWriter());
    await zip.add("Example.class", new Uint8ArrayReader(jvmDebugClass()));
    await zip.add("README.txt", new TextReader("fixture"));
    const path = await createTestTempFile(
      "rea-jvm-debug-jar-limit-",
      "example.jar",
      Buffer.from(await zip.close()),
    );
    const jarClass = { internal_name: "Example", java_release: 17 };
    const argumentsForJar = [
      command,
      path,
      "--json",
      "--jar-class",
      JSON.stringify(jarClass),
    ];
    const cliRefusal = await cli.run({
      arguments: argumentsForJar,
      environment: { REA_ARTIFACT_MEMBER_COUNT: "1" },
    });
    const { call } = await connectLocalToolsMcp();
    const setLimit = async (value: number) => {
      const reply = await call("update_analysis_settings", {
        changes: [{ setting: "artifact.member_count", action: "set", value }],
      });
      expect(reply.isError, JSON.stringify(reply.content)).not.toBe(true);
    };
    await setLimit(1);
    const settings = await call("inspect_analysis_settings", {
      operation: "inspect_jvm_debug_metadata",
    });
    expect(settings.structuredContent).toMatchObject({
      settings: expect.arrayContaining([
        expect.objectContaining({ setting: "artifact.member_count", value: 1 }),
      ]),
    });
    const mcpRefusal = await call("inspect_jvm_debug_metadata", {
      path,
      jar_class: jarClass,
    });
    expect([cliRefusal.exitCode, mcpRefusal.isError]).toEqual([1, true]);
    for (const [error, source] of [
      [cliRefusal.json, "setting"],
      [parseMcpToolError(mcpRefusal).error, "runtime"],
    ] as const) {
      expect(error).toMatchObject({
        code: "resource_constraint",
        details: {
          reported_limits: { member_count: 1 },
          limit: {
            setting: "artifact.member_count",
            effective_value: 1,
            source,
          },
        },
      });
    }
    await setLimit(2);
    const admitted = await cli.run({
      arguments: argumentsForJar,
      environment: { REA_ARTIFACT_MEMBER_COUNT: "2" },
    });
    expect(admitted.exitCode, admitted.stdout + admitted.stderr).toBe(0);
    const mcp = await call("inspect_jvm_debug_metadata", {
      path,
      jar_class: jarClass,
    });
    expect(mcp.isError, JSON.stringify(mcp.content)).not.toBe(true);
    const evidence = contract.outputSchema.parse(mcp.structuredContent);
    expect(evidence.normalized_result).toEqual(
      contract.outputSchema.parse(admitted.json).normalized_result,
    );
    expect(evidence.normalized_result.selected_entry?.stored_path).toBe(
      "Example.class",
    );
  },
);

for (const { boundary, startPc, length, scope, presence, state } of [
  {
    boundary: "unaligned start",
    startPc: 1,
    length: 1,
    scope: "misaligned",
    presence: "malformed",
    state: "malformed",
  },
  {
    boundary: "unaligned end",
    startPc: 0,
    length: 1,
    scope: "misaligned",
    presence: "malformed",
    state: "malformed",
  },
  {
    boundary: "aligned scope",
    startPc: 2,
    length: 2,
    scope: "aligned",
    presence: "present",
    state: "partial",
  },
]) {
  cliTest(
    `reports a JVM local type with ${boundary} in a paged debug table`,
    async ({ cli }) => {
      const bytes = jvmDebugClass({
        code: [0x10, 0x00, 0x57, 0xb1],
        locals: [
          { startPc: 0, length: 2, slot: 0, descriptor: "L" },
          { startPc: 2, length: 2, slot: 0, descriptor: "L" },
        ],
        typedLocals: [{ startPc, length, slot: 0, descriptor: "L" }],
      });
      const path = await createTestTempFile(
        "rea-jvm-debug-scope-",
        "Example.class",
        bytes,
      );
      const report = await inspectBoth(cli, path, { rowLimit: 1 });
      expect(report.methods[0]).toMatchObject({
        state,
        local_variable_table: {
          presence: "present",
          coverage: "partial",
          next_row_offset: 1,
        },
        local_variable_type_table: {
          presence,
          rows: [{ start_pc: startPc, length, scope }],
        },
      });
    },
  );
}

cliTest.for([
  { localCount: 1, coverage: "complete", local: "present", type: "malformed" },
  { localCount: 2, coverage: "partial", local: "malformed", type: "present" },
])(
  "checks type matches with $coverage local variable coverage through CLI and MCP",
  async ({ localCount, coverage, local, type }, { cli }) => {
    const bytes = jvmDebugClass({
      localCount,
      locals: [{ slot: 0, descriptor: "L" }],
      typedLocals: [{ slot: 1, descriptor: "L" }],
    });
    const path = await createTestTempFile(
      "rea-jvm-debug-table-",
      "Example.class",
      bytes,
    );
    const report = await inspectBoth(cli, path);
    expect(report.methods[0]).toMatchObject({
      state: "malformed",
      local_variable_table: {
        declared_count: localCount,
        coverage,
        presence: local,
        next_row_offset: null,
        rows: [{ slot: 0 }],
      },
      local_variable_type_table: {
        presence: type,
        coverage: "complete",
        rows: [{ slot: 1 }],
      },
    });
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
      jarClass: { internal_name: "example/Version", java_release: 17 },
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
