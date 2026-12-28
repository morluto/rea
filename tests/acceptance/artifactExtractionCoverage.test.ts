import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { expect, onTestFinished } from "vitest";

import { artifactExtractionResultSchema } from "../../src/domain/artifactGraph.js";
import { parseEvidence } from "../../src/domain/evidence.js";
import { createTestTempDirectory } from "../fixtures/temporaryDirectory.js";
import { cliTest } from "../support/cli/cliFixture.js";

const writeExtractionBundleFiles = async (source: string) => {
  const macho = Buffer.alloc(32);
  macho.writeUInt32LE(0xfeedfacf, 0);
  macho.writeUInt32LE(0x0100000c, 4);
  macho.writeUInt32LE(2, 12);
  const files = new Map([
    [
      "Contents/Info.plist",
      Buffer.from(
        "<plist><dict><key>CFBundlePackageType</key><string>APPL</string><key>CFBundleExecutable</key><string>fixture</string></dict></plist>",
      ),
    ],
    ["Contents/MacOS/fixture", macho],
    ["Contents/good.txt", Buffer.from("retained bytes\n")],
  ]);
  for (const [path, bytes] of files) await writeFile(join(source, path), bytes);
  return files;
};

cliTest.skipIf(process.platform !== "linux")(
  "preserves extraction traversal uncertainty through CLI and stdio MCP",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-extraction-coverage-");
    const source = join(root, "Fixture.app");
    await mkdir(join(source, "Contents", "MacOS"), { recursive: true });
    const files = await writeExtractionBundleFiles(source);
    const opaque = Buffer.concat([
      Buffer.from(join(source, "Contents", "opaque-")),
      Buffer.from([0xff]),
      Buffer.from(".txt"),
    ]);
    await writeFile(opaque, "omitted bytes\n");

    const cliResult = await cli.run({
      arguments: ["extract-artifact", source, "--json"],
    });
    expect(cliResult.exitCode, cliResult.stdout + cliResult.stderr).toBe(0);
    const cliEvidence = parseEvidence(cliResult.json);
    const cliExtraction = artifactExtractionResultSchema.parse(
      cliEvidence.normalized_result,
    );
    onTestFinished(() =>
      rm(cliExtraction.output_root, { recursive: true, force: true }),
    );
    const call = await cli.sharedMcpCall?.();
    if (call === undefined) throw new Error("Expected a stdio MCP session");
    const opened = await call("open_binary", { path: source });
    expect(opened.isError, JSON.stringify(opened)).not.toBe(true);
    const reply = await call("extract_artifact", {});
    expect(reply.isError, JSON.stringify(reply)).not.toBe(true);
    const mcpEvidence = parseEvidence(reply.structuredContent);
    const mcpExtraction = artifactExtractionResultSchema.parse(
      mcpEvidence.normalized_result,
    );
    onTestFinished(() =>
      rm(mcpExtraction.output_root, { recursive: true, force: true }),
    );
    for (const { evidence, result } of [
      { evidence: cliEvidence, result: cliExtraction },
      { evidence: mcpEvidence, result: mcpExtraction },
    ]) {
      expect(result.coverage.status).toBe("unknown");
      expect(evidence.limitations).toEqual(
        expect.arrayContaining(result.limitations),
      );
      expect(
        result.artifacts.map(({ relative_path }) => relative_path),
      ).toEqual([...files.keys()]);
      for (const [path, bytes] of files)
        expect(
          Buffer.compare(await readFile(join(result.output_root, path)), bytes),
        ).toBe(0);
      for (const limitations of [result.limitations, evidence.limitations]) {
        expect(
          limitations.some((value) => value.includes("not valid UTF-8")),
        ).toBe(true);
        expect(
          limitations.some((value) => value.startsWith("All regular files")),
        ).toBe(false);
      }
    }
    expect(await readFile(opaque, "utf8")).toBe("omitted bytes\n");
  },
);
