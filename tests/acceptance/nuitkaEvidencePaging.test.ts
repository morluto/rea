/** Public acceptance for directory Evidence export/import followed by Nuitka
 * collection paging: a
 * standalone dist directory inspected through the CLI directory route
 * publishes a complete Evidence bundle with --evidence_output, that bundle
 * imports into a fresh MCP session, and the imported directory-scoped
 * Evidence pages `nuitka_modules`/`nuitka_constants` without error. The
 * directory aggregation keeps member module facts in occurrence metadata and
 * deliberately expands no container-level module rows (the
 * directory root never poses as a Nuitka container), so paging reports empty
 * pages with grounded coverage while every standalone occurrence id resolves
 * inside the imported occurrence set. A file-level equivalent path pages the
 * same collections through the CLI query file without a session.
 *
 * Synthetic carriers prove reader boundary behavior only,
 * not that real Nuitka accepts these products.
 */
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { expect } from "vitest";
import { z } from "zod";

import {
  bytecodeChunkPart,
  constantValuesChunkPart,
  constantsStream,
  kaxPayload,
  NUITKA_BYTECODE_CHUNK_NAME,
  peRdataCarrier,
} from "../../src/artifacts/nuitka/Nuitka.fixture.js";
import { artifactInspectionResultSchema } from "../../src/domain/artifactInspection.js";
import { artifactInventoryResultSchema } from "../../src/domain/artifactGraph.js";
import { parseEvidence } from "../../src/domain/evidence.js";
import { createTestTempDirectory } from "../fixtures/temporaryDirectory.js";
import { cliTest, type TestCli } from "../support/cli/cliFixture.js";
import { connectLocalToolsMcp } from "../fixtures/localToolsMcp.js";

/** Two-module constants blob carried in a PE section so the directory
 * annotation resolves module names and constant values from member bytes. */
const moduleCarrier = (): Buffer =>
  peRdataCarrier(
    kaxPayload({
      dialect: "posix",
      members: [{ name: "m.bin", flags: 0, content: Buffer.from("x") }],
    }),
    {
      before: constantsStream([
        { name: NUITKA_BYTECODE_CHUNK_NAME, part: bytecodeChunkPart(1) },
        {
          name: "hello",
          part: constantValuesChunkPart([
            { kind: "int", decimal: "42" },
            { kind: "text", value: "hi" },
          ]),
        },
        {
          name: "helper",
          part: constantValuesChunkPart([
            { kind: "bytes", value: Buffer.from("abc") },
          ]),
        },
      ]),
    },
  ).bytes;

interface InspectedInventory {
  readonly evidenceId: string;
  readonly evidence: unknown;
  readonly inventory: z.infer<typeof artifactInventoryResultSchema>;
}

const inspectDirectory = async (
  cli: TestCli,
  dist: string,
): Promise<InspectedInventory> => {
  const reply = await cli.run({
    arguments: ["inspect-artifact", dist, "--json"],
  });
  expect(reply.exitCode, reply.stdout + reply.stderr).toBe(0);
  const inspection = artifactInspectionResultSchema.parse(
    parseEvidence(reply.json).normalized_result,
  );
  const evidence = inspection.substeps.find(
    (step) => step.operation === "inventory_artifact",
  )?.evidence;
  if (evidence === undefined) throw new Error("Missing inventory Evidence");
  return {
    evidenceId: evidence.evidence_id,
    evidence,
    inventory: artifactInventoryResultSchema.parse(evidence.normalized_result),
  };
};

type McpCall = (
  name: string,
  args: Record<string, unknown>,
) => Promise<{
  isError?: boolean | undefined;
  structuredContent?: unknown;
}>;

cliTest(
  "pages nuitka modules and constants from an imported directory Evidence bundle",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-nuitka-paging-");
    const dist = join(root, "dist");
    await mkdir(dist);
    await writeFile(join(dist, "app.exe"), moduleCarrier());
    await writeFile(join(dist, "data.bin"), "plain");

    const { evidenceId, evidence, inventory } = await inspectDirectory(
      cli,
      dist,
    );
    expect(inventory.manifest.root_format).toBe("directory");

    const bundlePath = join(root, "bundle.json");
    const exported = await cli.run({
      arguments: [
        "inspect-artifact",
        dist,
        "--detail",
        "summary",
        "--evidence_output",
        bundlePath,
        "--json",
      ],
    });
    expect(exported.exitCode, exported.stderr).toBe(0);

    const { call } = await connectLocalToolsMcp();
    const imported = await call("import_evidence_bundle", {
      path: bundlePath,
    });
    expect(
      imported.isError,
      JSON.stringify(imported.structuredContent),
    ).not.toBe(true);

    // The directory aggregation expands no container-level module rows, so
    // paging succeeds with empty pages and grounded coverage instead of
    // pretending the directory root owns a constants blob.
    const page = async (
      collection: string,
      view: Record<string, unknown> = {},
    ) => {
      const reply = await call("inspect_analysis_view", {
        source: { kind: "retained-evidence", evidence_id: evidenceId },
        view: { kind: "inventory", collection, ...view },
      });
      expect(reply.isError, JSON.stringify(reply.structuredContent)).not.toBe(
        true,
      );
      return parseEvidence(reply.structuredContent).normalized_result as {
        items: unknown[];
        coverage: { total: number; next_offset: number | null };
      };
    };

    const modules = await page("nuitka_modules");
    expect(modules.items).toEqual([]);
    expect(modules.coverage).toMatchObject({ total: 0, next_offset: null });

    const firstPage = await page("nuitka_constants", { offset: 0, limit: 2 });
    expect(firstPage.items).toEqual([]);
    expect(firstPage.coverage).toMatchObject({ total: 0, next_offset: null });
    const secondPage = await page("nuitka_constants", { offset: 2, limit: 2 });
    expect(secondPage.items).toEqual([]);
    expect(secondPage.coverage).toMatchObject({ total: 0, next_offset: null });

    // Imported references stay grounded: every annotated member occurrence
    // resolves inside the imported occurrence set, and the member module
    // facts stay attached to those occurrences as layout metadata.
    const occurrences = await page("occurrences");
    const occurrenceIds = new Set(
      (occurrences.items as Array<{ occurrence_id: string }>).map(
        (row) => row.occurrence_id,
      ),
    );
    const standalone = inventory.nuitka?.standalone;
    if (standalone === null || standalone === undefined)
      throw new Error("Missing directory standalone facts");
    const referenced = [
      ...standalone.module_occurrence_ids,
      ...standalone.runtime_occurrence_ids,
      ...standalone.data_occurrence_ids,
    ];
    expect(referenced.length).toBeGreaterThan(0);
    for (const id of referenced) expect(occurrenceIds.has(id)).toBe(true);
    const annotated = inventory.occurrences.filter(
      (row) => row.format_metadata?.kind === "nuitka",
    );
    expect(annotated.map((row) => row.occurrence_id).sort()).toEqual(
      [...referenced].sort(),
    );
  },
);

cliTest(
  "pages the same collections over the exported bundle file without a session",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-nuitka-paging-file-");
    const carrier = join(root, "app.exe");
    await writeFile(carrier, moduleCarrier());

    const { evidence } = await inspectDirectory(cli, carrier);
    const bundlePath = join(root, "bundle.json");
    const exported = await cli.run({
      arguments: [
        "inspect-artifact",
        carrier,
        "--detail",
        "summary",
        "--evidence_output",
        bundlePath,
        "--json",
      ],
    });
    expect(exported.exitCode, exported.stderr).toBe(0);

    const queryPath = join(root, "query.json");
    await writeFile(
      queryPath,
      JSON.stringify({
        source: { kind: "inline", evidence },
        view: {
          kind: "inventory",
          collection: "nuitka_modules",
          offset: 1,
          limit: 1,
        },
      }),
    );
    const reply = await cli.run({
      arguments: ["inspect-analysis-view", queryPath, "--json"],
    });
    expect(reply.exitCode, reply.stdout + reply.stderr).toBe(0);
    const view = parseEvidence(reply.json).normalized_result as {
      items: Array<{ module_ref: number }>;
      coverage: { total: number };
    };
    expect(view.items.map((row) => row.module_ref)).toEqual([1]);
    expect(view.coverage).toMatchObject({ total: 2 });
  },
);
