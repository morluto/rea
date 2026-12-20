import { createHash } from "node:crypto";
import { open, readdir, readFile, writeFile } from "node:fs/promises";
import { join, relative, sep } from "node:path";
import { expect } from "vitest";
import { ARTIFACT_CLASSIFICATION_PREFIX_BYTES } from "../../../src/artifacts/ArtifactClassificationProbe.js";
import { artifactRootOccurrence } from "../../../src/domain/artifactGraph.js";
import { zipArchive } from "../../../src/domain/desktop/zipArchive.fixture.js";
import { parseEvidence } from "../../../src/domain/evidence.js";
import { jvmMemberResultSchema } from "../../../src/domain/java/jvmMembers.js";

import { MAX_JVM_CLASS_IDENTITY_BYTES } from "../../../src/domain/java/jvmClassFile.js";
import { artifactOccurrenceAt } from "../../fixtures/artifactEvidence.js";
import {
  javaClassFile,
  javaClassFileWithDeclarations,
} from "../../fixtures/javaClassFile.js";
import { connectLocalToolsMcp } from "../../fixtures/localToolsMcp.js";
import { parseMcpToolError } from "../../fixtures/mcpToolError.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { callOk } from "../../support/mcp/toolResult.js";
import { cliTest } from "../../support/cli/cliFixture.js";
import { readArtifactInspection } from "../../support/cli/artifactInspection.js";
import {
  parseArtifactInspectionEvidence,
  parseArtifactInventorySubstep,
} from "../../support/parseArtifactInspectionEvidence.js";

cliTest(
  "reports a FAT slice range error when the shared magic cannot identify a JVM class",
  async ({ cli }) => {
    const directory = await createTestTempDirectory("rea-fat-admission-");
    const path = join(directory, "image");
    const size = MAX_JVM_CLASS_IDENTITY_BYTES + 1;
    const header = Buffer.alloc(28);
    header.writeUInt32BE(0xcafebabe, 0);
    header.writeUInt32BE(1, 4);
    header.writeUInt32BE(0x0100000c, 8);
    header.writeUInt32BE(size, 16);
    header.writeUInt32BE(32, 20);
    const handle = await open(path, "w+");
    try {
      await handle.write(header);
      await handle.truncate(size);
    } finally {
      await handle.close();
    }
    const refusal = {
      code: "target_unavailable",
      details: {
        reason: "FAT architecture 0 slice range extends beyond the file",
      },
    };
    const analyzed = await cli.run({
      arguments: ["analyze", path, "--format", "json"],
    });
    expect(analyzed.exitCode, analyzed.stderr).toBe(1);
    expect(analyzed.json).toMatchObject(refusal);
    const { call } = await connectLocalToolsMcp();
    const opened = await call("open_binary", { path });
    expect(opened.isError, JSON.stringify(opened)).toBe(true);
    expect(parseMcpToolError(opened).error).toMatchObject(refusal);
  },
);

const inspectedInventory = (raw: unknown) => {
  const report = parseArtifactInspectionEvidence(raw);
  expect(report.next_probes).toContainEqual(
    expect.objectContaining({
      operation: "inspect_jvm_members",
      authority: "artifact-bytes",
    }),
  );
  return parseArtifactInventorySubstep(report);
};

const realFixtureRoot = process.env.REA_TEST_JVM_CLASSES;

const memberPage = (value: unknown, sha256: string) => {
  const evidence = parseEvidence(value);
  expect(evidence.subject).toMatchObject({
    identity: { format: "jvm-class", sha256 },
  });
  return jvmMemberResultSchema.parse(evidence.normalized_result);
};

const javacReleases = async (root: string) => {
  const releases = (await readdir(root))
    .filter((name) => /^[1-9][0-9]*$/u.test(name))
    .map(Number);
  expect(releases).toEqual(expect.arrayContaining([8, 11, 17, 21]));
  return releases;
};

cliTest.skipIf(realFixtureRoot === undefined)(
  "matches standalone and archived javac, desktop and server class identities through CLI and MCP",
  async ({ cli }) => {
    const { call } = await connectLocalToolsMcp();
    const runtimeClass = join(
      realFixtureRoot!,
      "classes",
      "java",
      "lang",
      "String.class",
    );
    const compiled = (await javacReleases(realFixtureRoot!)).map((release) => ({
      path: join(realFixtureRoot!, String(release), "fixtures", "Probe.class"),
      major: release + 44,
    }));
    const classes = join(realFixtureRoot!, "classes");
    const samples = [
      ...compiled,
      { path: runtimeClass, major: 65 },
      { path: join(classes, "java", "util", "Map$Entry.class"), major: 65 },
      { path: join(classes, "java", "awt", "Window.class"), major: 65 },
      {
        path: join(
          classes,
          "com",
          "sun",
          "net",
          "httpserver",
          "HttpServer.class",
        ),
        major: 65,
      },
    ];
    const members: { name: string; data: Buffer; sha256: string }[] = [];
    for (const { path, major } of samples) {
      const bytes = await readFile(path);
      expect(bytes.readUInt16BE(6)).toBe(major);
      if (path === runtimeClass)
        expect(bytes.byteLength).toBeGreaterThan(
          ARTIFACT_CLASSIFICATION_PREFIX_BYTES,
        );
      const sha256 = createHash("sha256").update(bytes).digest("hex");
      members.push({
        name: relative(realFixtureRoot!, path).split(sep).join("/"),
        data: bytes,
        sha256,
      });
      const result = await cli.run({
        arguments: ["inspect-artifact", path, "--json"],
      });
      expect(result.exitCode, result.stdout + result.stderr).toBe(0);
      const inventory = inspectedInventory(result.json);
      expect(inventory.manifest).toMatchObject({
        root_format: "jvm-class",
        root_sha256: sha256,
      });
      expect(inventory.nodes).toContainEqual(
        expect.objectContaining({
          artifact_id: inventory.manifest.root_artifact_id,
          format: "jvm-class",
          sha256: inventory.manifest.root_sha256,
          architecture: null,
        }),
      );
      const mcp = await call("inspect_artifact", { path });
      expect(mcp.isError, JSON.stringify(mcp)).toBeFalsy();
      expect(inspectedInventory(mcp.structuredContent)).toEqual(inventory);
      expect(Buffer.compare(await readFile(path), bytes)).toBe(0);
    }

    const root = await createTestTempDirectory("rea-jdk-inventory-");
    const path = join(root, "classes.jar");
    const jar = zipArchive(members);
    await writeFile(path, jar);
    const { graph } = readArtifactInspection(
      await cli.run({ arguments: ["inspect-artifact", path, "--json"] }),
    );
    const mcp = await callOk(call, "inspect_artifact", { path });
    expect(
      parseArtifactInventorySubstep(
        parseArtifactInspectionEvidence(mcp.structuredContent),
      ),
    ).toEqual(graph);
    for (const { name, sha256 } of members) {
      const occurrence = artifactOccurrenceAt(graph, name);
      expect(occurrence, name).toMatchObject({
        artifact_format: "jvm-class",
        hash_status: "verified",
      });
      expect(graph.nodes).toContainEqual(
        expect.objectContaining({
          artifact_id: occurrence.artifact_id,
          format: "jvm-class",
          sha256,
          architecture: null,
        }),
      );
    }
    expect((await readFile(path)).equals(jar)).toBe(true);
  },
);

cliTest.skipIf(realFixtureRoot === undefined)(
  "keeps java.awt.Window's declared interface separate from inherited interfaces",
  async ({ cli }) => {
    const path = join(
      realFixtureRoot!,
      "classes",
      "java",
      "awt",
      "Window.class",
    );
    const bytes = await readFile(path);
    const { call } = await connectLocalToolsMcp();
    await callOk(call, "open_binary", { path });
    const result = await callOk(call, "inspect_jvm_members", {
      table: "interfaces",
    });
    const page = jvmMemberResultSchema.parse(
      parseEvidence(result.structuredContent).normalized_result,
    );
    if (page.table !== "interfaces") throw new Error("Missing interface page");
    expect(page.items.map(({ name }) => name)).toEqual([
      "javax/accessibility/Accessible",
    ]);
    const row = page.items[0]!;
    expect(bytes.readUInt16BE(row.byte_offset)).toBe(row.class_index);
    const listed = await cli.run({
      arguments: [
        "inspect-jvm-members",
        path,
        "--table",
        "interfaces",
        "--json",
      ],
    });
    expect(listed.exitCode, listed.stdout + listed.stderr).toBe(0);
    expect(parseEvidence(listed.json).normalized_result).toEqual(page);
  },
);

cliTest.skipIf(realFixtureRoot === undefined)(
  "checks the generic relay body and the lambda reference across javac releases",
  async ({ cli }) => {
    const { call } = await connectLocalToolsMcp();
    const descriptor = "(Ljava/lang/Object;)Ljava/lang/Object;";
    const expected = Buffer.from([0x2b, 0xb0]);
    for (const release of await javacReleases(realFixtureRoot!)) {
      const path = join(
        realFixtureRoot!,
        String(release),
        "fixtures",
        "Probe.class",
      );
      const bytes = await readFile(path);
      const sha256 = createHash("sha256").update(bytes).digest("hex");
      await callOk(call, "open_binary", { path });
      const compare = async (
        table: "methods" | "references" | "class_constants",
        filters: Record<string, string | boolean>,
        ...flags: string[]
      ) => {
        const reply = await callOk(call, "inspect_jvm_members", {
          table,
          ...filters,
        });
        const listed = await cli.run({
          arguments: [
            "inspect-jvm-members",
            path,
            "--table",
            table,
            ...flags,
            "--json",
          ],
        });
        expect(listed.exitCode, listed.stdout + listed.stderr).toBe(0);
        const result = memberPage(reply.structuredContent, sha256);
        expect(memberPage(listed.json, sha256)).toEqual(result);
        expect(result).toMatchObject({
          table,
          internal_name: "fixtures/Probe",
          limitations: [],
          coverage: { total: 1, exhausted: true },
        });
        return result;
      };
      const relay = await compare(
        "methods",
        { name: "relay", descriptor, include_bytecode: true },
        "--name",
        "relay",
        "--descriptor",
        descriptor,
        "--include-bytecode",
      );
      expect(relay).toMatchObject({
        items: [
          {
            name: "relay",
            descriptor,
            bytecode: {
              status: "present",
              bytes_hex: "2bb0",
              byte_length: 2,
              sha256: createHash("sha256").update(expected).digest("hex"),
            },
          },
        ],
      });
      if (relay.table !== "methods") throw new Error("Missing method page");
      const body = relay.items[0]!.bytecode;
      if (body?.status !== "present") throw new Error("Missing relay bytecode");
      expect(
        bytes
          .subarray(body.byte_offset, body.byte_offset + body.byte_length)
          .equals(expected),
      ).toBe(true);

      const className = "java/lang/System";
      const symbols = await compare(
        "class_constants",
        { name: className },
        "--name",
        className,
      );
      if (symbols.table !== "class_constants")
        throw new Error("Missing class constants");
      const symbol = symbols.items[0]!;
      expect(symbol.name).toBe(className);
      expect(bytes[symbol.byte_offset]).toBe(7);
      expect(bytes.readUInt16BE(symbol.byte_offset + 1)).toBe(
        symbol.name_index,
      );

      const owner = "java/io/PrintStream";
      const calls = await compare("references", { owner }, "--owner", owner);
      expect(calls).toMatchObject({
        items: [
          {
            kind: "method",
            owner,
            name: "println",
            descriptor: "(Ljava/lang/String;)V",
          },
        ],
        filter_coverage: { unresolved: 0 },
      });
      expect(bytes[calls.items[0]!.byte_offset]).toBe(10);
      await callOk(call, "close_binary", {});
      expect((await readFile(path)).equals(bytes)).toBe(true);
    }
  },
);

const libraryRoot = process.env.REA_TEST_JVM_LIBRARIES;
const java8Root =
  realFixtureRoot === undefined ? undefined : join(realFixtureRoot, "8");

for (const { title, root, internalName, name, declarations } of [
  {
    title:
      "retains both Java 8 overloads without the interface JAR through CLI and MCP",
    root: java8Root,
    internalName: "sample/Document",
    name: "read",
    declarations: [
      [
        "(Ljava/lang/String;)Ljava/lang/String;",
        ["public"],
        { byte_length: 2, bytes_hex: "2bb0" },
      ],
      ["(I)I", ["public"], { byte_length: 2, bytes_hex: "1bac" }],
    ],
  },
  {
    title:
      "distinguishes a Java 8 bridge method from its typed declaration through CLI and MCP",
    root: java8Root,
    internalName: "sample/Word",
    name: "compareTo",
    declarations: [
      [
        "(Lsample/Word;)I",
        ["public"],
        {
          byte_length: 12,
          bytes_hex: expect.stringMatching(
            /^2ab4([0-9a-f]{4})2bb4\1b6[0-9a-f]{4}ac$/u,
          ),
        },
      ],
      [
        "(Ljava/lang/Object;)I",
        ["public", "bridge", "synthetic"],
        {
          byte_length: 9,
          bytes_hex: expect.stringMatching(
            /^2a2bc0[0-9a-f]{4}b6[0-9a-f]{4}ac$/u,
          ),
        },
      ],
    ],
  },
  {
    title:
      "reads Kotlin Pair's getter behind the first property through CLI and MCP",
    root: libraryRoot,
    internalName: "kotlin/Pair",
    name: "getFirst",
    declarations: [
      [
        "()Ljava/lang/Object;",
        ["public", "final"],
        { byte_offset: 1959, byte_length: 5, bytes_hex: "2ab40011b0" },
      ],
    ],
  },
  {
    title:
      "reads Kotlin Pair's static synthetic default helper through CLI and MCP",
    root: libraryRoot,
    internalName: "kotlin/Pair",
    name: "copy$default",
    declarations: [
      [
        "(Lkotlin/Pair;Ljava/lang/Object;Ljava/lang/Object;ILjava/lang/Object;)Lkotlin/Pair;",
        ["public", "static", "synthetic"],
        {
          byte_offset: 2413,
          byte_length: 29,
          sha256:
            "40526f2b4528a9595e5ffd54f5f255f97f29a495a17aa564599a55d566fc85e3",
        },
      ],
    ],
  },
  {
    title: "reads Scala Some's instance default helper through CLI and MCP",
    root: libraryRoot,
    internalName: "scala/Some",
    name: "copy$default$1",
    declarations: [
      [
        "()Ljava/lang/Object;",
        ["public"],
        {
          byte_offset: 3453,
          byte_length: 5,
          sha256:
            "059c854ea766d895e107d7f9b485b913b96401236616c582ab00790a673080d0",
        },
      ],
    ],
  },
] as const) {
  cliTest.skipIf(root === undefined)(title, async ({ cli }) => {
    const path = join(root!, `${internalName}.class`);
    const bytes = await readFile(path);
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    expect(bytes.readUInt16BE(6)).toBe(52);
    const listed = await cli.run({
      arguments: [
        "inspect-jvm-members",
        path,
        "--table",
        "methods",
        "--name",
        name,
        "--include-bytecode",
        "--json",
      ],
    });
    expect(listed.exitCode, listed.stdout + listed.stderr).toBe(0);
    const { call } = await connectLocalToolsMcp();
    await callOk(call, "open_binary", { path });
    const reply = await callOk(call, "inspect_jvm_members", {
      table: "methods",
      name,
      include_bytecode: true,
    });
    const page = memberPage(reply.structuredContent, sha256);
    expect(memberPage(listed.json, sha256)).toEqual(page);
    expect(page).toMatchObject({
      internal_name: internalName,
      coverage: { total: declarations.length, exhausted: true },
      filter_coverage: { unresolved: 0 },
      limitations: [],
    });
    if (page.table !== "methods") throw new Error("Expected methods");
    expect(page.items).toHaveLength(declarations.length);
    for (const [descriptor, flags, expectedCode] of declarations) {
      const method = page.items.find((item) => item.descriptor === descriptor);
      if (method?.bytecode?.status !== "present")
        throw new Error(
          `Missing ${internalName}.${name}${descriptor} bytecode`,
        );
      expect(method.name).toBe(name);
      expect(method.access_flags).toBe(bytes.readUInt16BE(method.byte_offset));
      expect(method.access_flag_names).toEqual(flags);
      const code = method.bytecode;
      expect(code).toMatchObject(expectedCode);
      expect(code.byte_offset).toBeGreaterThan(method.byte_offset);
      expect(code.byte_offset + code.byte_length).toBeLessThanOrEqual(
        method.byte_offset + method.byte_length,
      );
      const original = bytes.subarray(
        code.byte_offset,
        code.byte_offset + code.byte_length,
      );
      expect(code.bytes_hex).toBe(original.toString("hex"));
      expect(code.sha256).toBe(
        createHash("sha256").update(original).digest("hex"),
      );
    }
    await callOk(call, "close_binary", {});
    expect((await readFile(path)).equals(bytes)).toBe(true);
  });
}

cliTest(
  "identifies standalone JVM class bytes with a digest through CLI and stdio MCP",
  async ({ cli }) => {
    const directory = await createTestTempDirectory("rea-jvm-inspection-");
    const { call } = await connectLocalToolsMcp();
    const fixtures = [
      { major: 52, minor: 0, constantBytes: 0 },
      { major: 65, minor: 0, constantBytes: 9000 },
      { major: 70, minor: 65535, constantBytes: 0 },
    ];
    for (const { major, minor, constantBytes } of fixtures) {
      const path = join(directory, `class-${major}.data`);
      const bytes = javaClassFile(constantBytes, true);
      bytes.writeUInt16BE(minor, 4);
      bytes.writeUInt16BE(major, 6);
      await writeFile(path, bytes);
      const result = await cli.run({
        arguments: ["inspect-artifact", path, "--json"],
      });
      expect(result.exitCode, result.stdout + result.stderr).toBe(0);
      const inventory = inspectedInventory(result.json);
      expect(inventory.manifest).toMatchObject({
        root_format: "jvm-class",
        root_sha256: createHash("sha256").update(bytes).digest("hex"),
      });
      expect(artifactRootOccurrence(inventory)?.format_metadata).toMatchObject({
        kind: "jvm-class",
        internal_name: "Hello",
        this_class_index: 1,
        super_class_index: 3,
        super_internal_name: "java/lang/Object",
        access_flag_names: ["public", "super"],
        major_version: major,
        minor_version: minor,
        access_flags: 0x21,
        interface_count: 0,
        field_count: 0,
        method_count: 0,
        attribute_count: 0,
      });
      expect(inventory.nodes).toContainEqual(
        expect.objectContaining({
          artifact_id: inventory.manifest.root_artifact_id,
          format: "jvm-class",
          sha256: inventory.manifest.root_sha256,
          architecture: null,
        }),
      );
      const mcp = await call("inspect_artifact", { path });
      expect(mcp.isError, JSON.stringify(mcp)).toBeFalsy();
      expect(inspectedInventory(mcp.structuredContent)).toEqual(inventory);
      expect(Buffer.compare(await readFile(path), bytes)).toBe(0);
    }
  },
);

cliTest(
  "revalidates an admitted JVM class after the original bytes change",
  async () => {
    const root = await createTestTempDirectory("rea-jvm-revalidation-");
    const path = join(root, "Probe.class");
    const original = javaClassFile(9000, true);
    await writeFile(path, original);
    const { call } = await connectLocalToolsMcp();
    await callOk(call, "open_binary", { path });

    const before = inspectedInventory(
      (await call("inspect_artifact", {})).structuredContent,
    );
    expect(before.manifest.root_format).toBe("jvm-class");
    expect(before.manifest.root_sha256).toBe(
      createHash("sha256").update(original).digest("hex"),
    );
    const changed = javaClassFile(9001, true);
    await writeFile(path, changed);
    const stale = await call("inspect_artifact", {});
    expect(stale.isError).toBe(true);
    expect(parseMcpToolError(stale).error).toMatchObject({
      code: "artifact_operation_failed",
      category: "integrity_mismatch",
      details: { integrity_check: "admitted-identity" },
    });

    await callOk(call, "open_binary", { path });
    const after = inspectedInventory(
      (await call("inspect_artifact", {})).structuredContent,
    );
    expect(after.manifest.root_format).toBe("jvm-class");
    expect(after.manifest.root_sha256).toBe(
      createHash("sha256").update(changed).digest("hex"),
    );
  },
);

cliTest(
  "reports distinct JVM declaration counts and wide constant slots",
  async ({ cli }) => {
    const directory = await createTestTempDirectory("rea-jvm-declarations-");
    const path = join(directory, "Probe.class");
    await writeFile(path, javaClassFileWithDeclarations());
    const result = await cli.run({
      arguments: ["inspect-artifact", path, "--json"],
    });
    expect(result.exitCode, result.stdout + result.stderr).toBe(0);
    const inventory = inspectedInventory(result.json);
    expect(artifactRootOccurrence(inventory)?.format_metadata).toMatchObject({
      kind: "jvm-class",
      access_flags: 0x0421,
      access_flag_names: ["public", "super", "abstract"],
      constant_pool_slots: 17,
      interface_count: 1,
      field_count: 2,
      method_count: 3,
      attribute_count: 4,
    });
    const { call } = await connectLocalToolsMcp();
    const mcp = await call("inspect_artifact", { path });
    expect(mcp.isError, JSON.stringify(mcp)).toBeFalsy();
    expect(inspectedInventory(mcp.structuredContent)).toEqual(inventory);
  },
);

cliTest(
  "distinguishes an absent JVM superclass from an unreadable superclass name",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-jvm-super-");
    const object = javaClassFile();
    object.writeUInt16BE(3, object.length - 12);
    object.writeUInt16BE(0, object.length - 10);
    const undecodable = javaClassFile();
    const nameOffset = undecodable.indexOf("java/lang/Object");
    expect(nameOffset).toBeGreaterThan(0);
    undecodable[nameOffset] = 0;
    const { call } = await connectLocalToolsMcp();
    for (const { bytes, name, superIndex } of [
      { bytes: object, name: "java/lang/Object", superIndex: 0 },
      { bytes: undecodable, name: "Hello", superIndex: 3 },
    ]) {
      const path = join(root, String(superIndex) + ".class");
      await writeFile(path, bytes);
      const result = await cli.run({
        arguments: ["inspect-artifact", path, "--json"],
      });
      expect(result.exitCode, result.stdout + result.stderr).toBe(0);
      const inventory = inspectedInventory(result.json);
      expect(artifactRootOccurrence(inventory)?.format_metadata).toMatchObject({
        kind: "jvm-class",
        internal_name: name,
        super_class_index: superIndex,
        super_internal_name: null,
      });
      const mcp = await call("inspect_artifact", { path });
      expect(mcp.isError, JSON.stringify(mcp)).toBeFalsy();
      expect(inspectedInventory(mcp.structuredContent)).toEqual(inventory);
    }
  },
);
