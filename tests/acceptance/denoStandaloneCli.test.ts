import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { expect } from "vitest";

import {
  buildDenoSection,
  DENO_FIXTURE_SECTION_MAGIC,
  denoElf,
  denoMachO,
  denoPe,
} from "../../src/artifacts/deno/DenoStandalone.fixture.js";
import { artifactInspectionResultSchema } from "../../src/domain/artifactInspection.js";
import { artifactInventoryResultSchema } from "../../src/domain/artifactGraph.js";
import { artifactInventorySummaryViewResultSchema } from "../../src/domain/analysisView/summarySchemas/artifactInventorySummarySchema.js";
import { peResourceFixture } from "../../src/domain/pe/peResources.fixture.js";
import { parseEvidence } from "../../src/domain/evidence.js";
import { parseMcpToolError } from "../fixtures/mcpToolError.js";
import { createTestTempDirectory } from "../fixtures/temporaryDirectory.js";
import { expectCarrierProbes } from "../fixtures/nativeCarrierProbes.js";
import { readArtifactExtraction } from "../support/cli/artifactExtraction.js";
import { cliTest } from "../support/cli/cliFixture.js";
import { callOk } from "../support/mcp/toolResult.js";

const contents = "throw new Error('must not execute');\n";

const section = buildDenoSection({
  vfsFileData: Buffer.from(contents),
  vfs: [{ File: { n: "main.ts", o: [0, contents.length], u: true } }],
});

const carriers = [
  ["elf", denoElf(section)],
  ["mach-o", denoMachO(section)],
  ["pe", denoPe([section])],
] as const;

cliTest.for(carriers)(
  "inventories and extracts %s Deno without running it",
  async ([carrier, bytes], { cli }) => {
    const root = await createTestTempDirectory(`rea-deno-cli-${carrier}-`);
    const source = join(root, "app");
    await writeFile(source, bytes);
    const inspected = await cli.run({
      arguments: ["inspect-artifact", source, "--json"],
    });
    expect(inspected.exitCode, inspected.stdout + inspected.stderr).toBe(0);
    const inspection = artifactInspectionResultSchema.parse(
      parseEvidence(inspected.json).normalized_result,
    );
    const graph = artifactInventoryResultSchema.parse(
      inspection.substeps.find(
        (step) => step.operation === "inventory_artifact",
      )?.evidence.normalized_result,
    );
    expect(graph.manifest.root_format).toBe("deno-standalone");
    expectCarrierProbes(inspection.next_probes, carrier, ["extract_artifact"]);
    const rootMetadata = graph.occurrences.find(
      (row) => row.logical_path === ".",
    )?.format_metadata;
    expect(rootMetadata).toMatchObject({
      kind: "deno-standalone",
      carrier,
      entrypoint_key: "main.ts",
    });
    if (carrier === "elf") {
      expect(rootMetadata).toMatchObject({ embedding: "elf-note" });
      const call = await cli.sharedMcpCall!();
      const opened = await call("open_binary", { path: source });
      expect(opened.isError, JSON.stringify(opened.content)).not.toBe(true);
      const reply = await call("inspect_artifact", { detail: "summary" });
      expect(reply.isError, JSON.stringify(reply.content)).not.toBe(true);
      const summary = artifactInventorySummaryViewResultSchema.parse(
        parseEvidence(reply.structuredContent).normalized_result,
      );
      expect(summary.summary.root_format_metadata).toEqual(rootMetadata);
    }
    const module = graph.occurrences.find(
      (row) => row.logical_path === "main.ts",
    );
    expect(
      graph.nodes.find((node) => node.artifact_id === module?.artifact_id)
        ?.sha256,
    ).toBe(createHash("sha256").update(contents).digest("hex"));
    const extracted = await cli.run({
      arguments: ["extract-artifact", source, "--json"],
      environment: { TMPDIR: root, TMP: root, TEMP: root },
    });
    const result = readArtifactExtraction(extracted);
    expect(result.containment_verified).toBe(true);
    expect(await readFile(join(result.output_root, "main.ts"), "utf8")).toBe(
      contents,
    );
  },
);

cliTest(
  "reports a Deno section ending inside a fixed field through CLI and MCP",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-deno-fixed-field-");
    const path = join(root, "app");
    const section = Buffer.concat([
      DENO_FIXTURE_SECTION_MAGIC,
      Buffer.alloc(4),
    ]);
    await writeFile(path, denoElf(section));

    const expected = {
      code: "unsupported_target",
      details: {
        path,
        failure_kind: "truncated",
        format: "deno-standalone",
        offset: 8,
        available_bytes: 4,
        required_bytes: 8,
      },
    };
    const inspected = await cli.run({
      arguments: ["inspect-artifact", path, "--json"],
    });
    expect(inspected.exitCode, inspected.stdout + inspected.stderr).toBe(1);
    expect(inspected.json).toMatchObject(expected);

    const call = await cli.sharedMcpCall!();
    await callOk(call, "open_binary", { path });
    const reply = await call("inspect_artifact", { detail: "summary" });
    expect(reply.isError).toBe(true);
    expect(parseMcpToolError(reply).error).toMatchObject(expected);
  },
);

cliTest(
  "distinguishes the fixed Deno PE entry allowance from malformed framing",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-deno-pe-entry-allowance-");
    const payload = Buffer.from("opaque");
    const fixture = peResourceFixture(
      true,
      Array.from({ length: 65_535 }, (_, language) => ({
        type: 10,
        name: "D3N0L4ND",
        language,
        payload,
      })),
      3 * 1024 * 1024,
    );
    const path = join(root, "large-table.exe");
    await writeFile(path, fixture.bytes);
    const capped = await cli.run({
      arguments: ["inspect-artifact", path, "--json"],
    });
    expect(capped.exitCode).toBe(1);
    expect(capped.json).toMatchObject({
      code: "resource_constraint",
      details: {
        reason: "limit",
        boundary: "capacity",
        reported_limits: { maximum: 65_536, lower_bound: 65_537 },
      },
    });
    expect(capped.json).not.toHaveProperty("details.reported_limits.required");

    const [, typeDirectory] = fixture.directoryOffsets;
    if (typeDirectory === undefined)
      throw new Error("Missing resource fixture directories");
    fixture.bytes.writeUInt32LE(0x80000000 + 0x7fff_0000, typeDirectory + 20);
    await writeFile(path, fixture.bytes);
    const malformed = await cli.run({
      arguments: ["inspect-artifact", path, "--json"],
    });
    expect(malformed.exitCode).toBe(1);
    expect(malformed.json).toMatchObject({
      code: "unsupported_target",
      category: "unsupported_target",
      details: { path, failure_kind: "malformed" },
    });
  },
);
