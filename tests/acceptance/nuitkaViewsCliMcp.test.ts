/** Public CLI/MCP acceptance for Nuitka summary and module/constant views:
 * summary-first delivery with Nuitka counts, paged
 * `nuitka_modules`/`nuitka_constants` collections that
 * keep source order and identity under exact filters and field selection,
 * empty pages beyond the matched total, refusal of Nuitka collections over
 * non-Nuitka Evidence, and the metadata-only view shape.
 *
 * Synthetic carriers prove reader boundary behavior only,
 * not that real Nuitka accepts these products.
 */
import { writeFile } from "node:fs/promises";
import { join } from "node:path";

import { expect } from "vitest";
import { z } from "zod";

import {
  denoMachO,
  buildDenoSection,
} from "../../src/artifacts/deno/DenoStandalone.fixture.js";
import {
  bytecodeChunkPart,
  constantValuesChunkPart,
  constantsStream,
  headerlessIncbinRegion,
  kaxPayload,
  NUITKA_BYTECODE_CHUNK_NAME,
  peRdataCarrier,
} from "../../src/artifacts/nuitka/Nuitka.fixture.js";
import { artifactInspectionResultSchema } from "../../src/domain/artifactInspection.js";
import { artifactInventoryResultSchema } from "../../src/domain/artifactGraph.js";
import { analysisViewResultSchema } from "../../src/domain/analysisView/analysisViewResult.js";
import { artifactInventorySummaryViewResultSchema } from "../../src/domain/analysisView/summarySchemas/artifactInventorySummarySchema.js";
import { parseEvidence } from "../../src/domain/evidence.js";
import { createTestTempDirectory } from "../fixtures/temporaryDirectory.js";
import { cliTest, type TestCli } from "../support/cli/cliFixture.js";

const PE_COFF_DLL_CHARACTERISTIC = 0x2000;

/** Two-module constants blob: `.bytecode`, then per-module constant chunks
 * named after their module (synthesized value encodings). */
const moduleBlob = (): Buffer =>
  constantsStream([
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
  ]);

const moduleCarrier = (): Buffer =>
  peRdataCarrier(
    kaxPayload({
      dialect: "posix",
      members: [{ name: "m.bin", flags: 0, content: Buffer.from("x") }],
    }),
    { before: moduleBlob() },
  ).bytes;

const inspectInventory = async (cli: TestCli, path: string) => {
  const reply = await cli.run({
    arguments: ["inspect-artifact", path, "--json"],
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
    evidence,
    inventory: artifactInventoryResultSchema.parse(evidence.normalized_result),
  };
};

const moduleRow = (
  row: unknown,
): { readonly module_ref: number; readonly module_name: string } => {
  if (typeof row !== "object" || row === null || !("module_name" in row))
    throw new Error("Expected a nuitka_modules row");
  return row as { module_ref: number; module_name: string };
};

const constantRow = (
  row: unknown,
): { readonly module_ref: number; readonly index: number } => {
  if (typeof row !== "object" || row === null || !("index" in row))
    throw new Error("Expected a nuitka_constants row");
  return row as { module_ref: number; index: number };
};

const summaryOf = (reply: {
  readonly json: unknown;
}): z.output<typeof artifactInventorySummaryViewResultSchema>["summary"] =>
  artifactInventorySummaryViewResultSchema.parse(
    (
      reply.json as {
        summary: { normalized_result: unknown };
      }
    ).summary.normalized_result,
  ).summary;

const pageView = async (
  cli: TestCli,
  root: string,
  evidence: unknown,
  view: Record<string, unknown>,
) => {
  const queryPath = join(
    root,
    `query-${Math.random().toString(36).slice(2)}.json`,
  );
  await writeFile(
    queryPath,
    JSON.stringify({ source: { kind: "inline", evidence }, view }),
  );
  const reply = await cli.run({
    arguments: ["inspect-analysis-view", queryPath, "--json"],
  });
  expect(reply.exitCode, reply.stdout + reply.stderr).toBe(0);
  const parsed = analysisViewResultSchema.parse(
    parseEvidence(reply.json).normalized_result,
  );
  if (parsed.kind !== "inventory") throw new Error("Expected inventory view");
  return parsed;
};

cliTest(
  "delivers nuitka summary counts and pages modules/constants without loading the full inventory",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-nuitka-views-summary-");
    const path = join(root, "app");
    await writeFile(path, moduleCarrier());

    const summaryReply = await cli.run({
      arguments: [
        "inspect-artifact",
        path,
        "--detail",
        "summary",
        "--evidence_output",
        join(root, "bundle.json"),
        "--json",
      ],
    });
    expect(
      summaryReply.exitCode,
      summaryReply.stdout + summaryReply.stderr,
    ).toBe(0);
    const summary = summaryOf(summaryReply);
    expect(summary.manifest.root_format).toBe("nuitka");
    expect(summary.nuitka).toMatchObject({
      layout_family: "kax-kay-stream",
      carrier: "pe-section",
      compile_mode: "onefile",
      member_count: 1,
      module_count: 2,
      constant_count: 3,
      module_listing_status: "complete",
    });
    expect(Object.keys(summary)).not.toContain("occurrences");

    const { evidence, inventory } = await inspectInventory(cli, path);
    expect(inventory.nuitka?.modules).toHaveLength(2);
    expect(inventory.nuitka?.constants).toHaveLength(3);

    // Source order by module_ref, exact filters, field projection.
    const modules = await pageView(cli, root, evidence, {
      kind: "inventory",
      collection: "nuitka_modules",
    });
    expect(modules.items.map((row) => moduleRow(row).module_ref)).toEqual([
      0, 1,
    ]);
    expect(modules.items.map((row) => moduleRow(row).module_name)).toEqual([
      "hello",
      "helper",
    ]);
    expect(modules.coverage).toMatchObject({ total: 2 });

    const named = await pageView(cli, root, evidence, {
      kind: "inventory",
      collection: "nuitka_modules",
      module_names: ["helper"],
    });
    expect(named.items.map((row) => moduleRow(row).module_ref)).toEqual([1]);
    expect(named.coverage).toMatchObject({ total: 1 });

    const projected = await pageView(cli, root, evidence, {
      kind: "inventory",
      collection: "nuitka_modules",
      module_refs: [0],
      fields: ["module_ref", "module_name"],
    });
    expect(projected.items).toEqual([
      {
        module_ref: 0,
        module_name: "hello",
        owner_occurrence_id: expect.any(String),
      },
    ]);

    // Constants page in (module_ref, index) order with value-kind selection.
    const constants = await pageView(cli, root, evidence, {
      kind: "inventory",
      collection: "nuitka_constants",
    });
    expect(
      constants.items.map((row) => [
        constantRow(row).module_ref,
        constantRow(row).index,
      ]),
    ).toEqual([
      [0, 0],
      [0, 1],
      [1, 0],
    ]);
    const bytesOnly = await pageView(cli, root, evidence, {
      kind: "inventory",
      collection: "nuitka_constants",
      value_kinds: ["bytes"],
    });
    expect(bytesOnly.items).toHaveLength(1);
    expect(bytesOnly.coverage).toMatchObject({ total: 1 });

    // Empty exact selection selects nothing, not everything.
    const empty = await pageView(cli, root, evidence, {
      kind: "inventory",
      collection: "nuitka_modules",
      module_names: [],
    });
    expect(empty.items).toEqual([]);
    expect(empty.coverage).toMatchObject({ total: 0 });

    // Out-of-bounds offset returns an empty page with the matched total.
    const beyond = await pageView(cli, root, evidence, {
      kind: "inventory",
      collection: "nuitka_modules",
      offset: 5,
    });
    expect(beyond.items).toEqual([]);
    expect(beyond.coverage).toMatchObject({
      total: 2,
      examined: 0,
      exhausted: true,
    });
  },
);

cliTest(
  "refuses nuitka collections over non-Nuitka Evidence with an input error",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-nuitka-views-nonuitka-");
    const path = join(root, "app");
    await writeFile(path, denoMachO(buildDenoSection()));

    const { evidence, inventory } = await inspectInventory(cli, path);
    expect(inventory.manifest.root_format).not.toBe("nuitka");
    expect("nuitka" in inventory).toBe(false);

    const queryPath = join(root, "query.json");
    await writeFile(
      queryPath,
      JSON.stringify({
        source: { kind: "inline", evidence },
        view: { kind: "inventory", collection: "nuitka_modules" },
      }),
    );
    const refused = await cli.run({
      arguments: ["inspect-analysis-view", queryPath, "--json"],
    });
    expect(refused.exitCode).toBe(1);
    expect(JSON.stringify(refused.json)).toContain("nuitka_modules");
    expect(JSON.stringify(refused.json)).toContain("Nuitka");
  },
);

cliTest(
  "keeps the metadata-only view shape with module_listing unknown and no module rows",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-nuitka-views-metadata-");
    const path = join(root, "module.pyd");
    await writeFile(
      path,
      peRdataCarrier(
        headerlessIncbinRegion([
          { name: NUITKA_BYTECODE_CHUNK_NAME, part: bytecodeChunkPart(1) },
        ]),
        {},
        { coffCharacteristics: PE_COFF_DLL_CHARACTERISTIC },
      ).bytes,
    );

    const summaryReply = await cli.run({
      arguments: [
        "inspect-artifact",
        path,
        "--detail",
        "summary",
        "--evidence_output",
        join(root, "bundle.json"),
        "--json",
      ],
    });
    expect(
      summaryReply.exitCode,
      summaryReply.stdout + summaryReply.stderr,
    ).toBe(0);
    const summary = summaryOf(summaryReply);
    expect(summary.manifest.root_format).toBe("nuitka");
    expect(summary.nuitka).toMatchObject({
      compile_mode: "module",
      module_count: 0,
      constant_count: 0,
    });

    const { evidence, inventory } = await inspectInventory(cli, path);
    expect(inventory.nuitka?.modules).toEqual([]);
    expect(inventory.nuitka?.constants_blob).toMatchObject({
      carrier: "headerless-incbin",
      protection: "open-source",
    });
    const modules = await pageView(cli, root, evidence, {
      kind: "inventory",
      collection: "nuitka_modules",
    });
    expect(modules.items).toEqual([]);
  },
);
