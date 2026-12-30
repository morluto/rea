import { createHash } from "node:crypto";
import { rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { expect } from "vitest";
import { z } from "zod";
import { readEvidenceBundle } from "../../../src/application/EvidenceBundleFiles.js";
import { contractNamed } from "../../../src/cli/contractCliDescription.js";
import { ERLANG_BEAM_TOOL_CONTRACTS } from "../../../src/contracts/erlang/beamToolContracts.js";
import { ANALYSIS_VIEW_TOOL_CONTRACTS } from "../../../src/contracts/analysisViewToolContracts.js";
import { erlangBeamSchema } from "../../../src/domain/erlang/beam.js";
import { evidenceSchema } from "../../../src/domain/evidence.js";
import { digestCanonicalValue } from "../../../src/domain/canonicalDigest.js";
import { analysisViewResultSchema } from "../../../src/domain/analysisView/analysisViewResult.js";
import { erlangBeamFixture } from "../../../src/erlang/Beam.fixture.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { cliTest } from "../../support/cli/cliFixture.js";
import { inspectViewBundleArgs } from "../../support/cli/inspectViewBundleArgs.js";

const contract = contractNamed(
  ERLANG_BEAM_TOOL_CONTRACTS,
  "inspect_erlang_beam",
);
const completeSchema = contract.outputSchema.safeExtend({
  normalized_result: erlangBeamSchema,
});
const viewContract = contractNamed(
  ANALYSIS_VIEW_TOOL_CONTRACTS,
  "inspect_analysis_view",
);
const deliveredSchema = z.object({ summary: evidenceSchema });

cliTest(
  "queries gzip-compressed BEAM Evidence through CLI and MCP after deleting the source",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-beam-views-");
    const path = join(root, "app.beam");
    const module = erlangBeamFixture("views");
    const compressed = gzipSync(module);
    await writeFile(path, compressed);
    const identities = {
      artifact: {
        path,
        bytes: compressed.length,
        sha256: createHash("sha256").update(compressed).digest("hex"),
      },
      decompressed: {
        compression: "gzip",
        bytes: module.length,
        sha256: createHash("sha256").update(module).digest("hex"),
      },
    };
    const run = cli.run.bind(cli);
    const complete = await run({
      arguments: ["inspect-erlang-beam", path, "--json"],
    });
    expect(complete.exitCode, complete.stderr).toBe(0);
    const parent = completeSchema.parse(complete.json);
    expect(parent.normalized_result).toMatchObject(identities);
    const bundle = join(root, "source.bundle.json");
    const view = {
      kind: "beam",
      collection: "exports",
      names: ["module_info"],
      fields: ["function_index", "function", "arity", "label"],
      offset: 0,
      limit: 1,
    };
    const directCli = await run({
      arguments: [
        "inspect-erlang-beam",
        path,
        "--detail",
        "summary",
        "--view",
        JSON.stringify(view),
        "--evidence_output",
        bundle,
        "--json",
      ],
    });
    expect(directCli.exitCode, directCli.stderr).toBe(0);
    const delivered = deliveredSchema.parse(directCli.json).summary;
    const saved = await readEvidenceBundle(bundle);
    if (!saved.ok) throw saved.error;
    expect(saved.value.records).toEqual([parent]);
    const call = await cli.sharedMcpCall?.();
    if (call === undefined)
      throw new Error("Expected production stdio MCP session");
    const direct = await call("inspect_erlang_beam", {
      path,
      detail: "summary",
      view,
    });
    expect(direct.isError).not.toBe(true);
    const selected = contract.outputSchema.parse(direct.structuredContent);
    expect(selected.normalized_result).toEqual(delivered.normalized_result);
    expect(selected.evidence_links).toContain(parent.evidence_id);
    expect(selected.normalized_result).toMatchObject({
      page: {
        collection: "exports",
        items: [
          {
            source_index: 1,
            function_index: 2,
            function: "module_info",
            arity: 0,
            label: 1,
          },
        ],
      },
      beam: {
        counts: { atoms: 5, exports: 3, imports: 1, lambdas: 1, chunks: 5 },
        coverage: { status: "complete", examined_chunks: 5 },
      },
      coverage: { examined: 1, total: 2, next_offset: 1, exhausted: false },
    });
    await rm(path);
    const source = {
      kind: "retained-evidence",
      evidence_id: parent.evidence_id,
    };
    const request = { source, view: { ...view, offset: 1 } };
    const second = await call("inspect_analysis_view", request);
    expect(second.isError).not.toBe(true);
    const secondEvidence = viewContract.outputSchema.parse(
      second.structuredContent,
    );
    const page = analysisViewResultSchema.parse(
      secondEvidence.normalized_result,
    );
    expect(page).toMatchObject({ beam: identities });
    expect(page).toHaveProperty("page.items", [
      {
        source_index: 2,
        function_index: 2,
        function: "module_info",
        arity: 1,
        label: 3,
      },
    ]);
    const { view_digest, ...content } = page;
    expect(view_digest).toBe(digestCanonicalValue(content, "Analysis view"));
    const offline = await run({
      arguments: inspectViewBundleArgs(request, bundle),
    });
    expect(offline.exitCode, offline.stderr).toBe(0);
    expect(viewContract.outputSchema.parse(offline.json)).toEqual(
      secondEvidence,
    );
    const fromFile = await call("inspect_analysis_view", {
      ...request,
      source: {
        kind: "evidence-file",
        path: bundle,
        evidence_id: parent.evidence_id,
      },
    });
    expect(fromFile.isError).not.toBe(true);
    expect(
      viewContract.outputSchema.parse(fromFile.structuredContent)
        .normalized_result,
    ).toEqual(page);
  },
);
