import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { TextReader, Uint8ArrayWriter, ZipWriter } from "@zip.js/zip.js";
import { expect } from "vitest";
import { z } from "zod";

import { artifactComparisonResultSchema } from "../../../src/domain/artifactComparison.js";
import { parseEvidence, type Evidence } from "../../../src/domain/evidence.js";
import { parseEvidenceBundle } from "../../../src/domain/evidenceBundle.js";
import { connectLocalToolsMcp } from "../../fixtures/localToolsMcp.js";
import { parseMcpToolError } from "../../fixtures/mcpToolError.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { expectCliEvidence } from "../../support/cli/expectCliEvidence.js";
import { cliTest } from "../../support/cli/cliFixture.js";

const writeZip = async (
  path: string,
  entries: Readonly<Record<string, string>>,
): Promise<void> => {
  const writer = new ZipWriter(new Uint8ArrayWriter());
  for (const [name, text] of Object.entries(entries))
    await writer.add(name, new TextReader(text));
  await writeFile(path, await writer.close());
};

const retained = (evidenceId: string) => ({
  kind: "retained-evidence" as const,
  evidence_id: evidenceId,
});

const inspectedPair = async (
  prefix: string,
  profile: "compact" = "compact",
  families = "session,artifact",
) => {
  const root = await createTestTempDirectory(prefix);
  const one = join(root, "one.zip");
  const two = join(root, "two.zip");
  await writeZip(one, { "a.txt": "same" });
  await writeZip(two, { "a.txt": "same", "b.txt": "new" });
  const { call, client } = await connectLocalToolsMcp({
    REA_MCP_TOOL_FAMILIES: families,
    REA_MCP_INPUT_SCHEMA_PROFILE: profile,
    REA_MCP_OUTPUT_SCHEMA_PROFILE: profile,
    NODE_OPTIONS: "--max-old-space-size=2048",
    RAYON_NUM_THREADS: "2",
  });
  const inspect = async (
    path: string,
    detail: "complete" | "summary",
  ): Promise<Evidence> => {
    const opened = await call("open_binary", { path });
    expect(opened.isError, JSON.stringify(opened)).not.toBe(true);
    const inspected = await call("inspect_artifact", { detail });
    expect(inspected.isError, JSON.stringify(inspected)).not.toBe(true);
    return parseEvidence(inspected.structuredContent);
  };
  const left = await inspect(one, "complete");
  const right = await inspect(two, "complete");
  return { root, one, call, client, inspect, left, right };
};

cliTest.for(["compact"] as const)(
  "gives one comparison for retained, inline, file and mixed sources through MCP and the CLI (%s)",
  async (profile, { cli }) => {
    const { root, one, call, client, inspect, left, right } =
      await inspectedPair("rea-artifact-sources-", profile);
    const compare = async (input: Record<string, unknown>) => {
      const compared = await call("compare_artifacts", input);
      expect(compared.isError, JSON.stringify(compared)).not.toBe(true);
      return parseEvidence(compared.structuredContent);
    };
    const inline = await compare({ left, right });
    expect(
      artifactComparisonResultSchema.parse(inline.normalized_result),
    ).toMatchObject({
      status: "changed",
      summary: { unchanged: 1, added: 1, changed: 1, unknown: 0 },
      changes: [
        expect.objectContaining({
          classification: "changed",
          logical_path: ".",
        }),
        expect.objectContaining({
          classification: "added",
          logical_path: "b.txt",
        }),
      ],
    });
    expect(inline.evidence_links).toEqual([
      left.evidence_id,
      right.evidence_id,
    ]);

    const leftFile = join(root, "left.json");
    await writeFile(leftFile, JSON.stringify(left));
    const bundle = join(root, "session.json");
    const exported = await call("export_evidence_bundle", { path: bundle });
    expect(exported.isError, JSON.stringify(exported)).not.toBe(true);
    const rightInBundle = {
      kind: "evidence-file",
      path: bundle,
      evidence_id: right.evidence_id,
    };
    const sameBundle = {
      left: { ...rightInBundle, evidence_id: left.evidence_id },
      right: rightInBundle,
    };
    for (const input of [
      sameBundle,
      { left: retained(left.evidence_id), right: retained(right.evidence_id) },
      { left: { kind: "evidence-file", path: leftFile }, right: rightInBundle },
      { left: retained(left.evidence_id), right: rightInBundle },
      { left, right: retained(right.evidence_id) },
    ])
      expect((await compare(input)).evidence_id).toBe(inline.evidence_id);

    const summary = await inspect(one, "summary");
    const { parent_evidence_id: parentId } = z
      .object({ parent_evidence_id: z.string() })
      .parse(summary.normalized_result);
    const viaSummary = await compare({
      left: retained(summary.evidence_id),
      right: rightInBundle,
    });
    expect(viaSummary.evidence_links).toEqual([parentId, right.evidence_id]);
    expect(
      (await compare({ left: retained(parentId), right: rightInBundle }))
        .evidence_id,
    ).toBe(viaSummary.evidence_id);

    const summaryBundle = join(root, "with-summary.json");
    expect(
      (await call("export_evidence_bundle", { path: summaryBundle })).isError,
    ).not.toBe(true);
    const fileSummary = {
      left: {
        kind: "evidence-file",
        path: summaryBundle,
        evidence_id: summary.evidence_id,
      },
      right: rightInBundle,
    };

    for (const [input, expectedId] of [
      [
        {
          left: { kind: "evidence-file", path: "left.json" },
          right: rightInBundle,
        },
        inline.evidence_id,
      ],
      [{ left, right: rightInBundle }, inline.evidence_id],
      [sameBundle, inline.evidence_id],
      [fileSummary, viaSummary.evidence_id],
    ] as const) {
      const request = join(root, "request.json");
      await writeFile(request, JSON.stringify(input));
      const compared = await cli.run({
        arguments: ["compare-artifacts", request, "--json"],
        cwd: root,
      });
      expect(compared.exitCode, compared.stderr).toBe(0);
      expect(expectCliEvidence(compared.json).evidence_id).toBe(expectedId);
    }

    await client.close();
    const summaryOnly = join(root, "summary-only.json");
    await writeFile(summaryOnly, JSON.stringify(summary));
    const { call: freshCall } = await connectLocalToolsMcp({
      REA_MCP_TOOL_FAMILIES: "session,artifact",
      REA_MCP_INPUT_SCHEMA_PROFILE: profile,
      REA_MCP_OUTPUT_SCHEMA_PROFILE: profile,
      NODE_OPTIONS: "--max-old-space-size=2048",
    });
    const missingParent = await freshCall("compare_artifacts", {
      ...fileSummary,
      left: { kind: "evidence-file", path: summaryOnly },
    });
    expect(parseMcpToolError(missingParent).error).toMatchObject({
      code: "invalid_request",
      details: { evidence_id: parentId, reason: "missing", actual: null },
    });
    const fresh = await freshCall("compare_artifacts", fileSummary);
    expect(fresh.isError, JSON.stringify(fresh)).not.toBe(true);
    expect(parseEvidence(fresh.structuredContent).evidence_id).toBe(
      viaSummary.evidence_id,
    );
  },
);

cliTest(
  "refuses artifact references it cannot resolve through MCP and the CLI",
  async ({ cli }) => {
    const { root, one, call, right } = await inspectedPair(
      "rea-artifact-refusals-",
    );
    const produced = await cli.run({
      arguments: ["inspect-artifact", one, "--json"],
    });
    expect(produced.exitCode, produced.stderr).toBe(0);
    const foreign = parseEvidence(produced.json);
    const missing = await call("compare_artifacts", {
      left: retained(foreign.evidence_id),
      right: retained(right.evidence_id),
    });
    expect(parseMcpToolError(missing).error).toMatchObject({
      code: "invalid_request",
      details: {
        evidence_id: foreign.evidence_id,
        reason: "missing",
        actual: null,
      },
    });

    const bundle = join(root, "session.json");
    const exported = await call("export_evidence_bundle", { path: bundle });
    expect(exported.isError, JSON.stringify(exported)).not.toBe(true);
    const absent = await call("compare_artifacts", {
      left: {
        kind: "evidence-file",
        path: bundle,
        evidence_id: right.evidence_id,
      },
      right: {
        kind: "evidence-file",
        path: bundle,
        evidence_id: foreign.evidence_id,
      },
    });
    expect(parseMcpToolError(absent).error).toMatchObject({
      code: "invalid_request",
      details: {
        issues: [expect.objectContaining({ path: ["right", "evidence_id"] })],
      },
    });

    const request = join(root, "request.json");
    await writeFile(
      request,
      JSON.stringify({
        left: retained(foreign.evidence_id),
        right: {
          kind: "evidence-file",
          path: bundle,
          evidence_id: right.evidence_id,
        },
      }),
    );
    const refused = await cli.run({
      arguments: ["compare-artifacts", request, "--json"],
    });
    expect(refused.exitCode).not.toBe(0);
    expect(refused.json).toMatchObject({
      code: "invalid_request",
      details: {
        evidence_id: foreign.evidence_id,
        reason: "missing",
        actual: null,
      },
    });
  },
);

cliTest(
  "retains the complete comparison behind the CLI and MCP summaries",
  async ({ cli }) => {
    const { root, left, right, call } = await inspectedPair(
      "rea-comparison-summary-",
      "compact",
      "session,artifact,application",
    );
    const request = { left, right };
    const summaryResult = await call("compare_artifacts", {
      ...request,
      detail: "summary",
    });
    expect(summaryResult.isError, JSON.stringify(summaryResult)).not.toBe(true);
    const summary = parseEvidence(summaryResult.structuredContent);
    const view = z
      .object({
        parent_evidence_id: z.string(),
        summary: z.object({
          status: z.string(),
          counts: z.object({ added: z.number(), unknown: z.number() }),
          retained_changes: z.number(),
        }),
      })
      .parse(summary.normalized_result);
    expect(view.summary).toMatchObject({
      status: "changed",
      counts: { added: 1, unknown: 0 },
      retained_changes: 2,
    });
    const changes = await call("inspect_analysis_view", {
      source: retained(view.parent_evidence_id),
      view: { kind: "artifact-comparison", offset: 1, limit: 1 },
    });
    expect(changes.isError, JSON.stringify(changes)).not.toBe(true);
    expect(
      parseEvidence(changes.structuredContent).normalized_result,
    ).toMatchObject({
      parent_evidence_id: view.parent_evidence_id,
      status: "changed",
      coverage: { total: 2, examined: 1, next_offset: null },
      items: [{ logical_path: "b.txt", classification: "added" }],
    });
    const page = await call("inspect_analysis_view", {
      source: retained(view.parent_evidence_id),
      view: { kind: "evidence-json", offset: 0, limit: 16384 },
    });
    expect(page.isError, JSON.stringify(page)).not.toBe(true);
    const pageResult = z
      .object({
        text: z.string(),
        coverage: z.object({ exhausted: z.boolean() }),
      })
      .parse(parseEvidence(page.structuredContent).normalized_result);
    expect(pageResult.coverage.exhausted).toBe(true);
    const complete = parseEvidence(JSON.parse(pageResult.text));
    expect(complete.evidence_id).toBe(view.parent_evidence_id);
    expect(complete.evidence_links).toEqual([
      left.evidence_id,
      right.evidence_id,
    ]);
    expect(
      artifactComparisonResultSchema.parse(complete.normalized_result).changes,
    ).toHaveLength(2);

    const document = join(root, "request.json");
    const bundlePath = join(root, "comparison-summary.json");
    await writeFile(document, JSON.stringify(request));
    const refused = await cli.run({
      arguments: [
        "compare-artifacts",
        document,
        "--detail",
        "summary",
        "--json",
      ],
    });
    expect(refused.exitCode).not.toBe(0);
    expect(refused.json).toMatchObject({ code: "invalid_request" });

    const compared = await cli.run({
      arguments: [
        "compare-artifacts",
        document,
        "--detail",
        "summary",
        "--evidence_output",
        bundlePath,
        "--json",
      ],
    });
    expect(compared.exitCode, compared.stderr).toBe(0);
    const delivered = z.object({ summary: z.unknown() }).parse(compared.json);
    expect(parseEvidence(delivered.summary).normalized_result).toMatchObject({
      parent_evidence_id: complete.evidence_id,
      summary: view.summary,
    });
    const bundle = parseEvidenceBundle(
      JSON.parse(await readFile(bundlePath, "utf8")),
    );
    expect(bundle.records).toContainEqual(complete);
    expect(bundle.records.map(({ evidence_id }) => evidence_id)).toEqual(
      expect.arrayContaining(complete.evidence_links),
    );

    const baseline = await cli.run({
      arguments: ["compare-artifacts", document, "--json"],
    });
    expect(baseline.exitCode, baseline.stderr).toBe(0);
    expect(baseline.json).toMatchObject({
      source_closure: {
        publication: "not_published",
        complete: false,
        omitted: expect.arrayContaining(
          complete.evidence_links.map((evidence_id) =>
            expect.objectContaining({ evidence_id }),
          ),
        ),
      },
    });
    expect(expectCliEvidence(baseline.json)).toEqual(complete);
  },
);
