/** Public acceptance for the Nuitka standalone directory exposure:
 * a plain standalone dist directory is inspected through the
 * CLI's directory route with directory-scoped Nuitka facts, a truncated dist
 * stays `compile_mode: "unknown"` without invented limitations, macOS `.app`
 * bundles keep `open_binary`'s entry-executable admission on MCP while plain
 * directories are refused there, and nested carriers annotate members in both
 * directions. The member-replacement identity race is not exercised here; it
 * is covered at the boundary by NuitkaStandaloneAnnotation.test.ts.
 *
 * Synthetic carriers prove reader boundary behavior only,
 * not that real Nuitka accepts these products.
 */
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { buildBinary } from "plist";
import { expect } from "vitest";

import {
  bytecodeChunkPart,
  constantValuesChunkPart,
  elfRoDataCarrier,
  headerlessIncbinRegion,
  kaxPayload,
  NUITKA_BYTECODE_CHUNK_NAME,
  peRdataCarrier,
} from "../../src/artifacts/nuitka/Nuitka.fixture.js";
import { minimalElfImage } from "../fixtures/nativeHeaders.js";
import { artifactInspectionResultSchema } from "../../src/domain/artifactInspection.js";
import { artifactInventoryResultSchema } from "../../src/domain/artifactGraph.js";
import { parseEvidence } from "../../src/domain/evidence.js";
import { createTestTempDirectory } from "../fixtures/temporaryDirectory.js";
import { cliTest, type TestCli } from "../support/cli/cliFixture.js";
import { connectLocalToolsMcp } from "../fixtures/localToolsMcp.js";
import { parseMcpToolError } from "../fixtures/mcpToolError.js";

const kax = (): Buffer =>
  kaxPayload({
    dialect: "posix",
    members: [{ name: "m.bin", flags: 0, content: Buffer.from("x") }],
  });
const standaloneMember = (): Buffer => peRdataCarrier(kax()).bytes;
const moduleMember = (): Buffer => elfRoDataCarrier(kax()).bytes;

const inspectInventory = async (cli: TestCli, path: string) => {
  const reply = await cli.run({
    arguments: ["inspect-artifact", path, "--json"],
  });
  expect(reply.exitCode, reply.stdout + reply.stderr).toBe(0);
  return { reply, ...inventoryOf(reply.json) };
};

const inventoryOf = (json: unknown) => {
  const inspection = artifactInspectionResultSchema.parse(
    parseEvidence(json).normalized_result,
  );
  const inventory = artifactInventoryResultSchema.parse(
    inspection.substeps.find((step) => step.operation === "inventory_artifact")
      ?.evidence.normalized_result,
  );
  return { inspection, inventory };
};

const mcpInventory = async (call: McpCall, path: string) => {
  const opened = await call("open_binary", { path });
  expect(opened.isError, JSON.stringify(opened.structuredContent)).not.toBe(
    true,
  );
  const inspected = await call("inspect_artifact", {});
  expect(
    inspected.isError,
    JSON.stringify(inspected.structuredContent),
  ).not.toBe(true);
  return inventoryOf(inspected.structuredContent);
};

/** Minimal CArchive tail (data + TOC + cookie), mirroring the annotator's
 * boundary fixture, so a member's PyInstaller claim confirms from bytes. */
const pyInstallerImage = (): Buffer => {
  const tocLength = 30;
  const tocOffset = 256;
  const base = minimalElfImage(512);
  const cookie = Buffer.alloc(88);
  Buffer.from("MEI\x0c\x0b\x0a\x0b\x0e", "latin1").copy(cookie, 0);
  cookie.writeUInt32BE(tocOffset + tocLength + 88, 8);
  cookie.writeUInt32BE(tocOffset, 12);
  cookie.writeUInt32BE(tocLength, 16);
  cookie.writeUInt32BE(313, 20);
  Buffer.from("python313.dll\0", "latin1").copy(cookie, 24);
  const entry = Buffer.alloc(tocLength);
  entry.writeUInt32BE(tocLength, 0);
  entry.writeUInt32BE(18, 4);
  entry.writeUInt32BE(0, 8);
  entry.writeUInt32BE(0, 12);
  entry[16] = 0;
  entry[17] = 0x62;
  Buffer.from("inner.bin\0\0\0", "latin1").copy(entry, 18);
  const fileSize = base.length + 88;
  entry.copy(base, fileSize - (tocOffset + tocLength + 88) + tocOffset);
  return Buffer.concat([base, cookie]);
};

type McpCall = (
  name: string,
  args: Record<string, unknown>,
) => Promise<{
  isError?: boolean | undefined;
  structuredContent?: unknown;
}>;

cliTest(
  "inspects a real-shaped dist directory whose members carry no onefile carrier",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-nuitka-dist-shaped-");
    const dist = join(root, "dist");
    await mkdir(dist);
    // A real `.dist` ships no onefile carrier: its entry executable and its
    // compiled modules are metadata-only images, evidenced by a constants
    // blob behind the `.bytecode` anchor.
    const compiledModule = (elfType?: number): Buffer =>
      elfRoDataCarrier(
        headerlessIncbinRegion([
          {
            name: NUITKA_BYTECODE_CHUNK_NAME,
            part: bytecodeChunkPart(1),
          },
          {
            name: "app.main",
            part: constantValuesChunkPart([{ kind: "text", value: "hello" }]),
          },
        ]),
        "arm64",
        elfType === undefined ? {} : { elfType },
      ).bytes;
    await writeFile(join(dist, "hello.bin"), compiledModule());
    await writeFile(
      join(dist, "app.cpython-313-aarch64-linux-gnu.so"),
      compiledModule(3),
    );
    await writeFile(join(dist, "libnative.so"), minimalElfImage(256));

    const { inventory } = await inspectInventory(cli, dist);
    expect(inventory.manifest.root_format).toBe("directory");
    const entry = inventory.occurrences.find(
      (row) => row.logical_path === "hello.bin",
    );
    const compiled = inventory.occurrences.find(
      (row) => row.logical_path === "app.cpython-313-aarch64-linux-gnu.so",
    );
    expect(entry?.artifact_format).toBe("nuitka");
    expect(compiled?.artifact_format).toBe("nuitka");
    expect(
      inventory.occurrences.find((row) => row.logical_path === "libnative.so")
        ?.artifact_format,
    ).not.toBe("nuitka");
    for (const [occurrence, compileMode] of [
      [entry, "accelerated"],
      [compiled, "module"],
    ] as const) {
      if (occurrence?.format_metadata?.kind !== "nuitka")
        throw new Error("dist member was not annotated");
      expect(occurrence.format_metadata.compile_mode).toBe(compileMode);
      expect(occurrence.format_metadata.evidence_source).toBe(
        "module-metadata",
      );
    }

    const nuitka = inventory.nuitka;
    if (nuitka === undefined) throw new Error("Missing directory nuitka facts");
    expect(nuitka.scope).toBe("directory");
    expect(nuitka.compile_mode).toBe("unknown");
    expect(nuitka.payload).toBeNull();
    expect(nuitka.standalone?.module_occurrence_ids).toHaveLength(2);
    expect(nuitka.standalone?.evidence_source).toContain("module-metadata");
  },
);

cliTest(
  "inspects a complete standalone dist directory through the directory route",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-nuitka-dist-full-");
    const dist = join(root, "dist");
    await mkdir(dist);
    await writeFile(join(dist, "app.exe"), standaloneMember());
    await writeFile(join(dist, "lib.so"), moduleMember());
    await writeFile(join(dist, "data.bin"), "plain");

    const { inventory } = await inspectInventory(cli, dist);
    expect(inventory.manifest.root_format).toBe("directory");
    const rootRow = inventory.occurrences.find(
      (row) => row.logical_path === ".",
    );
    expect(rootRow?.artifact_format).toBe("directory");
    expect(
      inventory.occurrences.find((row) => row.logical_path === "app.exe")
        ?.artifact_format,
    ).toBe("nuitka");
    expect(
      inventory.occurrences.find((row) => row.logical_path === "lib.so")
        ?.artifact_format,
    ).toBe("nuitka");
    expect(
      inventory.occurrences.find((row) => row.logical_path === "data.bin")
        ?.artifact_format,
    ).not.toBe("nuitka");

    const nuitka = inventory.nuitka;
    if (nuitka === undefined) throw new Error("Missing directory nuitka facts");
    expect(nuitka.scope).toBe("directory");
    expect(nuitka.compile_mode).toBe("unknown");
    const standalone = nuitka.standalone;
    if (standalone === null) throw new Error("Missing standalone facts");
    const moduleIds = inventory.occurrences
      .filter((row) => row.artifact_format === "nuitka")
      .map((row) => row.occurrence_id)
      .sort();
    expect(standalone.entry_occurrence_id).toBeNull();
    expect([...standalone.module_occurrence_ids].sort()).toEqual(moduleIds);
    expect(standalone.runtime_occurrence_ids).toEqual([]);
    expect(standalone.data_occurrence_ids).toEqual([]);

    const summaryReply = await cli.run({
      arguments: [
        "inspect-artifact",
        dist,
        "--detail",
        "summary",
        "--evidence_output",
        join(root, "bundle.json"),
        "--json",
      ],
    });
    expect(summaryReply.exitCode, summaryReply.stderr).toBe(0);
    expect(Object.keys(summaryReply.json as object)).toEqual([
      "summary",
      "evidence_bundle",
    ]);
  },
);

cliTest(
  "inventories an unopened Apple bundle directory as a tree through the directory route",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-nuitka-kext-route-");
    const kext = join(root, "Host.kext");
    await mkdir(join(kext, "Contents"), { recursive: true });
    await writeFile(join(kext, "Contents", "host"), "binary");

    // `main` inventories every directory through the session route as a
    // tree (ArtifactPathInspection), including Apple bundle types the
    // binary route does not open, so the directory route must keep that
    // answer and both spellings a shell completion can produce must stay
    // identical.
    const identities = [];
    for (const candidate of [kext, `${kext}/`]) {
      const reply = await cli.run({
        arguments: ["inspect-artifact", candidate, "--json"],
      });
      expect(reply.exitCode, reply.stderr).toBe(0);
      const subject = (
        reply.json as {
          subject: { identity: { kind: string; sha256: string } };
        }
      ).subject;
      expect(subject.identity.kind).toBe("directory");
      identities.push(subject.identity.sha256);
    }
    expect(identities[0]).toBe(identities[1]);
  },
);

cliTest(
  "keeps a truncated dist unknown without inventing runtime limitations",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-nuitka-dist-broken-");
    const dist = join(root, "dist");
    await mkdir(dist);
    await writeFile(join(dist, "app.exe"), standaloneMember());

    const { inventory } = await inspectInventory(cli, dist);
    const nuitka = inventory.nuitka;
    if (nuitka === undefined) throw new Error("Missing directory nuitka facts");
    expect(nuitka.compile_mode).toBe("unknown");
    const standalone = nuitka.standalone;
    if (standalone === null) throw new Error("Missing standalone facts");
    expect(standalone.entry_occurrence_id).toBeNull();
    expect(standalone.runtime_occurrence_ids).toEqual([]);
    const reported = JSON.stringify([
      ...inventory.limitations,
      ...nuitka.limitations,
      ...standalone.limitations,
    ]);
    expect(reported.toLowerCase()).not.toContain("runtime");
  },
);

cliTest(
  "keeps .app bundles on the MCP session route and refuses plain directories there",
  async () => {
    const root = await createTestTempDirectory("rea-nuitka-dist-app-");
    const macos = join(root, "Fixture.app", "Contents", "MacOS");
    await mkdir(macos, { recursive: true });
    const executable = join(macos, "Fixture");
    await writeFile(executable, standaloneMember());
    await writeFile(
      join(root, "Fixture.app", "Contents", "Info.plist"),
      buildBinary({ CFBundleExecutable: "Fixture" }),
    );
    const plainDist = join(root, "dist");
    await mkdir(plainDist);
    await writeFile(join(plainDist, "app.exe"), standaloneMember());

    const { call } = await connectLocalToolsMcp();
    const app = await mcpInventory(call, join(root, "Fixture.app"));
    const entry = app.inventory.occurrences.find(
      (row) => row.format_metadata?.kind === "nuitka",
    );
    expect(entry?.logical_path).toBe("Contents/MacOS/Fixture");
    // The bundle inventory keeps sibling rows next to the opened entry
    // executable instead of hiding them.
    expect(app.inventory.occurrences.map((row) => row.logical_path)).toEqual([
      ".",
      "Contents",
      "Contents/Info.plist",
      "Contents/MacOS",
      "Contents/MacOS/Fixture",
    ]);
    const metadata = entry?.format_metadata;
    if (metadata?.kind !== "nuitka")
      throw new Error("Missing entry nuitka facts");
    expect(metadata.compile_mode).not.toBe("standalone");
    expect(metadata.compile_mode).toBe("unknown");
    await call("close_binary", {});

    const refused = await call("open_binary", { path: plainDist });
    expect(refused.isError).toBe(true);
    expect(parseMcpToolError(refused).error).toMatchObject({
      details: { constraint: "directory_requires_file" },
    });
  },
);

cliTest(
  "inspects an Apple bundle the same with or without a trailing separator",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-nuitka-dist-bundles-");
    const app = join(root, "Fixture.app");
    await mkdir(join(app, "Contents", "MacOS"), { recursive: true });
    await writeFile(
      join(app, "Contents", "MacOS", "Fixture"),
      standaloneMember(),
    );
    await writeFile(
      join(app, "Contents", "Info.plist"),
      buildBinary({ CFBundleExecutable: "Fixture" }),
    );

    // The trailing separator a shell completion appends names the same
    // bundle: it must never be taken for a plain directory, so both
    // spellings inspect to the same inventory.
    const rows = [];
    for (const target of [app, `${app}/`]) {
      const reply = await cli.run({
        arguments: ["inspect-artifact", target, "--json"],
      });
      expect(reply.exitCode, reply.stdout + reply.stderr).toBe(0);
      const { inventory } = inventoryOf(reply.json);
      expect(
        inventory.occurrences.find(
          (row) => row.logical_path === "Contents/MacOS/Fixture",
        )?.artifact_format,
      ).toBe("nuitka");
      rows.push(
        inventory.occurrences.map((row) => [
          row.logical_path,
          row.artifact_format,
        ]),
      );
    }
    expect(rows[1]).toEqual(rows[0]);
  },
);

cliTest(
  "annotates nested members in both carrier directions through the file route",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-nuitka-dist-nested-");
    const onefile = join(root, "onefile");
    await writeFile(
      onefile,
      elfRoDataCarrier(
        kaxPayload({
          dialect: "posix",
          members: [
            { name: "inner.bin", flags: 0, content: pyInstallerImage() },
          ],
        }),
      ).bytes,
    );
    const { ZipWriter, Uint8ArrayWriter, Uint8ArrayReader, TextReader } =
      await import("@zip.js/zip.js");
    const writer = new ZipWriter(new Uint8ArrayWriter());
    await writer.add(
      "nuitka.bin",
      new Uint8ArrayReader(new Uint8Array(moduleMember())),
    );
    await writer.add("plain.txt", new TextReader("plain\n"));
    const outerZip = join(root, "outer.zip");
    await writeFile(outerZip, await writer.close());

    const outer = await inspectInventory(cli, onefile);
    expect(outer.inventory.manifest.root_format).toBe("nuitka");
    const inner = outer.inventory.occurrences.find(
      (row) => row.logical_path === "inner.bin",
    );
    // The payload's own declaration stays the member's provenance; the
    // confirmed PyInstaller archive inside it is recorded beside it.
    expect(inner?.artifact_format).toBe("nuitka");
    expect(inner?.format_metadata?.kind).toBe("nuitka-entry");
    const nestedFormat =
      inner?.format_metadata?.kind === "nuitka-entry"
        ? inner.format_metadata.nested
        : undefined;
    expect(nestedFormat?.format).toBe("pyinstaller");
    expect(nestedFormat?.offset).toBeTypeOf("number");
    expect(nestedFormat?.length).toBeGreaterThan(0);

    const zip = await inspectInventory(cli, outerZip);
    expect(zip.inventory.manifest.root_format).toBe("zip");
    const nested = zip.inventory.occurrences.find(
      (row) => row.logical_path === "nuitka.bin",
    );
    expect(nested?.artifact_format).toBe("nuitka");
    expect(nested?.format_metadata?.kind).toBe("nuitka");
    expect(
      zip.inventory.occurrences.find((row) => row.logical_path === "plain.txt")
        ?.artifact_format,
    ).not.toBe("nuitka");
  },
);
