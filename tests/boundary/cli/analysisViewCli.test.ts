import {
  fileIdentity,
  fileSubjectDisplay,
} from "../../fixtures/evidenceSubject.js";
import { unknownTarget } from "../../../src/domain/targetIdentity.js";
import { apiSurfaceHar } from "../../fixtures/historicalHar.js";
import { inspectAnalysisView } from "../../../src/application/analysisView/AnalysisViewService.js";
import { createHash } from "node:crypto";
import { readFile, unlink, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { analysisCliErrorEnvelopeSchema } from "../../../src/contracts/errorSchemas.js";
import { analysisErrorProjectionSchema } from "../../../src/domain/analysisErrorProjectionSchema.js";

import { expect } from "vitest";
import { createSingleEntryZip } from "../../fixtures/zipNames.js";

import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { cliTest, type TestCli } from "../../support/cli/cliFixture.js";
import { inspectViewBundleArgs } from "../../support/cli/inspectViewBundleArgs.js";

import {
  analysisViewLayoutEvidence,
  analysisViewCaptureEvidence,
  analysisViewJavaScriptEvidence,
  environmentManifestCaptureFixture,
} from "../../fixtures/analysisView.js";
import {
  createEvidence,
  parseEvidence,
  type Evidence,
} from "../../../src/domain/evidence.js";
import { artifactInspectionResultSchema } from "../../../src/domain/artifactInspection.js";
import type { JsonValue } from "../../../src/domain/jsonValue.js";
import { z } from "zod";
import { ghidraFunctionDossier } from "../../../src/domain/ghidraValues.fixture.js";
import {
  evidenceBundleSummarySchema,
  evidenceLinkInspectionSchema,
} from "../../../src/domain/evidenceRecordSummary.js";
import {
  createEvidenceBundle,
  parseEvidenceBundle,
} from "../../../src/domain/evidenceBundle.js";
import { inspectEvidenceBundle } from "../../../src/application/investigation/InspectEvidenceBundle.js";
// distinct-adapter: CLI reads request, bundle and Evidence files, authenticates a portable parent, renders Markdown pages and reports exit codes. MCP checks retained session views.

const inspectViewFile = async (
  cli: TestCli,
  path: string,
  request: unknown,
) => {
  await writeFile(path, JSON.stringify(request));
  return cli.run({ arguments: ["inspect-analysis-view", path, "--json"] });
};

cliTest(
  "finds exact outgoing instruction targets in a saved Evidence file",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-instruction-filters-cli-");
    const path = join(root, "instruction.json");
    const reference = {
      target_address: "ram:0x2000",
      type: "DATA",
      call: false,
      jump: false,
      indirect: false,
      computed: false,
      operand_index: 0,
    };
    const parent = createEvidence(
      unknownTarget("not-observed"),
      { id: "fixture", name: "Fixture", version: "1" },
      {
        operation: "inspect_native_instruction",
        parameters: { address: "0x1000" },
        result: {
          address: "0x1000",
          status: "decoded",
          procedure: null,
          architecture: "fixture",
          mode: "fixture",
          bytes: "90",
          length: 1,
          mnemonic: "nop",
          raw_disassembly: "nop",
          operands: [],
          flow: {
            kind: "fallthrough",
            conditional: false,
            computed: false,
            direct_destinations: [],
          },
          references: [
            { ...reference, target_address: "other:0x2000" },
            { ...reference, source_address: null },
            { ...reference, source_address: "0x1000" },
          ],
          limitations: [],
        },
      },
    );
    await writeFile(path, JSON.stringify(parent));
    const query = (selectors: Record<string, string | number>) =>
      cli.run({
        arguments: [
          "inspect-analysis-view",
          JSON.stringify({
            source: { kind: "evidence-file", path },
            view: {
              kind: "native-instruction-references",
              collection: "references",
              ...selectors,
            },
          }),
          "--json",
        ],
      });

    const filtered = await query({ target_address: "ram:0x2000", limit: 1 });
    expect(filtered.exitCode, filtered.stderr).toBe(0);
    expect(parseEvidence(filtered.json)).toMatchObject({
      evidence_links: [parent.evidence_id],
      normalized_result: {
        items: { rows: [{ source_index: 1, value: { source_address: null } }] },
        coverage: { total: 2, next_offset: 1 },
      },
    });

    const exact = await query({
      target_address: "ram:0x2000",
      source_address: "0x1000",
    });
    expect(exact.exitCode, exact.stderr).toBe(0);
    expect(parseEvidence(exact.json).normalized_result).toMatchObject({
      items: {
        rows: [{ source_index: 2, value: { source_address: "0x1000" } }],
      },
      coverage: { total: 1, exhausted: true },
    });

    const none = await query({ target_address: "0x2000" });
    expect(none.exitCode, none.stderr).toBe(0);
    expect(parseEvidence(none.json).normalized_result).toMatchObject({
      items: { state: "available", rows: [] },
      coverage: { total: 0, exhausted: true },
    });
  },
);

cliTest(
  "authenticates an exact portable parent for non-managed views and rejects ambiguous or altered sources",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-analysis-bundle-cli-");
    const path = join(root, "bundle.json");
    const parent = analysisViewLayoutEvidence();
    const view = {
      kind: "item",
      collection: "sections",
      selector: { name: ".data" },
    };
    const request = {
      source: { kind: "retained-evidence", evidence_id: parent.evidence_id },
      view,
    };
    const bundle = createEvidenceBundle([
      analysisViewJavaScriptEvidence(),
      parent,
    ]);
    const original = JSON.stringify(bundle);
    await writeFile(path, original);
    const result = await cli.run({
      arguments: inspectViewBundleArgs(request, path),
    });
    expect(result.exitCode).toBe(0);
    const expected = await inspectAnalysisView({
      source: { kind: "inline", evidence: parent },
      view,
    });
    if (!expected.ok) throw expected.error;
    const evidence = parseEvidence(result.json);
    expect(evidence.evidence_id).toBe(expected.value.evidence_id);
    expect(evidence.normalized_result).toEqual(
      expected.value.normalized_result,
    );
    expect(evidence.evidence_links).toEqual([parent.evidence_id]);
    expect(await readFile(path, "utf8")).toBe(original);

    for (const [source, expectedCode] of [
      [{ kind: "inline", evidence: parent }, "invalid_request"],
      [
        { kind: "retained-evidence", evidence_id: `ev_${"f".repeat(64)}` },
        "invalid_request",
      ],
    ] as const) {
      const invocation = {
        arguments: [
          "inspect-analysis-view",
          JSON.stringify({ source, view }),
          "--evidence-bundle",
          path,
          "--json",
        ],
      };
      const rejected = await cli.run({
        ...invocation,
        freshProcess: source.kind === "inline",
      });
      expect(rejected.exitCode).toBe(1);
      expect(rejected.json).toMatchObject({ code: expectedCode });
      expect(rejected.json).not.toHaveProperty("evidence_id");
      if (source.kind === "inline")
        expect(rejected.json).toMatchObject({
          details: {
            issues: [
              {
                path: ["source", "kind"],
                message: expect.not.stringContaining("--"),
              },
            ],
          },
        });
    }
    for (const [contents, expectedCode, freshProcess] of [
      [JSON.stringify(parent), "invalid_request", false],
      ["{invalid JSON", "evidence_integrity_mismatch", false],
      [
        JSON.stringify({
          ...bundle,
          records: bundle.records.map((record) => ({
            ...record,
            normalized_result: "altered",
          })),
        }),
        "evidence_integrity_mismatch",
        true,
      ],
    ] as const) {
      await writeFile(path, contents);
      const invocation = {
        arguments: [
          "inspect-analysis-view",
          JSON.stringify(request),
          "--evidence-bundle",
          path,
          "--json",
        ],
      };
      const rejected = await cli.run({
        ...invocation,
        freshProcess: freshProcess,
      });
      expect(rejected.exitCode).toBe(1);
      expect(rejected.json).toMatchObject({ code: expectedCode });
      expect(rejected.json).not.toHaveProperty("evidence_id");
    }
  },
);

cliTest(
  "projects portable artifact inventory after the original ZIP is removed",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-inventory-view-cli-");
    const archive = join(root, "fixture.zip");
    await writeFile(
      archive,
      await createSingleEntryZip("main.js", "console.log('portable');\n"),
    );
    const bundlePath = join(root, "inspection-bundle.json");
    const inspected = await cli.run({
      arguments: [
        "inspect-artifact",
        archive,
        "--detail",
        "summary",
        "--evidence_output",
        bundlePath,
        "--json",
      ],
    });
    expect(inspected.exitCode).toBe(0);
    const savedBundle = parseEvidenceBundle(
      JSON.parse(await readFile(bundlePath, "utf8")),
    );
    const parent = savedBundle.records.find(
      (record) => record.operation === "inspect_artifact",
    )!;
    const atomicId = artifactInspectionResultSchema.parse(
      parent.normalized_result,
    ).substeps[0]!.evidence_id;
    expect(savedBundle.records.map((record) => record.evidence_id)).toContain(
      atomicId,
    );
    const call = await cli.sharedMcpCall?.();
    if (call === undefined) throw new Error("Expected shared MCP session");
    expect(
      (await call("import_evidence_bundle", { path: bundlePath })).isError,
    ).not.toBe(true);
    const atomicView = await call("inspect_analysis_view", {
      source: { kind: "retained-evidence", evidence_id: atomicId },
      view: {
        kind: "inventory",
        collection: "occurrences",
        logical_paths: ["main.js"],
      },
    });
    expect(atomicView.isError).not.toBe(true);
    expect(
      parseEvidence(atomicView.structuredContent).normalized_result,
    ).toMatchObject({
      parent_evidence_id: atomicId,
      items: [expect.objectContaining({ logical_path: "main.js" })],
    });
    const unsupportedRequest = join(root, "unsupported-view.json");
    const unsupportedInput = {
      source: { kind: "inline", evidence: parent },
      view: { kind: "page", collection: "sections", offset: 0, limit: 20 },
    };
    await writeFile(unsupportedRequest, JSON.stringify(unsupportedInput));
    const unsupported = await cli.run({
      arguments: ["inspect-analysis-view", unsupportedRequest, "--json"],
    });
    expect(unsupported.exitCode).toBe(1);
    expect(unsupported.json).toMatchObject({
      code: "invalid_request",
      details: {
        issues: [
          {
            path: ["view"],
            message: "Artifact Evidence supports summary and inventory views.",
          },
        ],
      },
    });
    await unlink(archive);
    const request = join(root, "view.json");
    const projected = await inspectViewFile(cli, request, {
      source: { kind: "inline", evidence: parent },
      view: {
        kind: "inventory",
        collection: "occurrences",
        logical_paths: ["main.js"],
      },
    });
    expect(projected.exitCode).toBe(0);
    expect(projected.json).toMatchObject({
      operation: "inspect_analysis_view",
      evidence_links: [parent.evidence_id],
      normalized_result: {
        parent_evidence_id: parent.evidence_id,
        kind: "inventory",
        source_complete: true,
        artifact: {
          path: archive,
          sha256: fileIdentity(parent.subject).sha256,
        },
        items: [expect.objectContaining({ logical_path: "main.js" })],
        coverage: { total: 1, exhausted: true, next_offset: null },
      },
    });
  },
);

cliTest(
  "preserves artifact parent schema diagnostics through the application and CLI",
  async ({ cli }) => {
    const root = await createTestTempDirectory(
      "rea-inventory-diagnostics-cli-",
    );
    const archive = join(root, "fixture.zip");
    await writeFile(
      archive,
      await createSingleEntryZip("main.js", "console.log(1);\n"),
    );
    const inspected = await cli.run({
      arguments: ["inspect-artifact", archive, "--json"],
    });
    expect(inspected.exitCode).toBe(0);
    const inspection = parseEvidence(inspected.json);
    const inventory = artifactInspectionResultSchema.parse(
      inspection.normalized_result,
    ).substeps[0]!.evidence;
    const path = join(root, "view.json");
    const reseal = (carrier: Evidence, result: JsonValue) => {
      const subject = carrier.subject;
      return createEvidence(
        {
          path: fileSubjectDisplay(subject).local_path,
          sha256: fileIdentity(subject).sha256,
          format: fileIdentity(subject).format,
        },
        carrier.provider,
        { operation: carrier.operation, parameters: {}, result },
      );
    };
    for (const [carrier, group, field] of [
      [inventory, "manifest", "node_count"],
      [inspection, "coverage", "substeps_completed"],
    ] as const) {
      for (const variant of ["valid", "type", "missing"] as const) {
        const payload = structuredClone(carrier.normalized_result) as Record<
          string,
          Record<string, JsonValue>
        >;
        if (variant === "type") payload[group]![field] = "bad";
        if (variant === "missing") delete payload[group]![field];
        const evidence = reseal(carrier, payload);
        const request = {
          source: { kind: "inline" as const, evidence },
          view: { kind: "summary" as const },
        };
        const application = await inspectAnalysisView(request);
        await writeFile(path, JSON.stringify(request));
        const invocation = {
          arguments: ["inspect-analysis-view", path, "--json"],
        };
        const reply = await cli.run({
          ...invocation,
          freshProcess: group === "manifest" && variant !== "missing",
        });
        expect(reply.stderr).toBe("");
        if (variant === "valid") {
          expect(application.ok).toBe(true);
          expect(reply.exitCode).toBe(0);
          expect(parseEvidence(reply.json).normalized_result).toMatchObject({
            kind: "summary",
          });
          continue;
        }
        if (application.ok) throw new Error("Expected an invalid parent");
        expect(application.error.cause).toBeInstanceOf(z.ZodError);
        expect(reply.exitCode).toBe(1);
        expect(reply.json).toMatchObject({
          code: "invalid_request",
          category: "invalid_input",
          retryable: false,
          recovery: {
            kind: "inspect_input_contract",
            operation: "inspect_analysis_view",
          },
          details: {
            issues: [
              {
                path: ["source", "normalized_result", group, field],
                reason:
                  variant === "type" ? "invalid_type" : "missing_argument",
                expected: "number",
              },
            ],
          },
        });
      }
    }
    const nested = artifactInspectionResultSchema.parse(
      inspection.normalized_result,
    );
    nested.substeps.push(structuredClone(nested.substeps[0]!));
    nested.coverage.substeps_completed = nested.substeps.length;
    nested.substeps[1]!.evidence.evidence_id = `ev_${"f".repeat(64)}`;
    const request = {
      source: { kind: "inline" as const, evidence: reseal(inspection, nested) },
      view: { kind: "summary" as const },
    };
    const application = await inspectAnalysisView(request);
    if (application.ok) throw new Error("Expected invalid nested Evidence");
    expect(application.error.cause).toMatchObject({
      cause: expect.any(z.ZodError),
      issues: [
        expect.objectContaining({
          path: ["substeps", 1, "evidence", "evidence_id"],
        }),
      ],
    });
    await writeFile(path, JSON.stringify(request));
    const refused = await cli.run({
      arguments: ["inspect-analysis-view", path, "--json"],
    });
    expect(refused.exitCode).toBe(1);
    expect(refused.stderr).toBe("");
    expect(refused.json).toMatchObject({
      code: "invalid_request",
      details: {
        issues: [
          {
            path: [
              "source",
              "normalized_result",
              "substeps",
              1,
              "evidence",
              "evidence_id",
            ],
            reason: "invalid_value",
            message: expect.stringMatching(/semantic identifier.*not match/iu),
          },
        ],
      },
    });
  },
);

cliTest(
  "discovers native records from a complete portable bundle using the shared workflow",
  async ({ cli }) => {
    const help = await cli.run({
      arguments: ["inspect-evidence-bundle", "--help"],
    });
    expect(help.exitCode).toBe(0);
    expect(help.stdout.replace(/\s+/gu, " ")).toContain(
      "procedure_address matches only analyze_function and annotate_native_function. Copy native_dossier.procedure_address exactly.",
    );
    const root = await createTestTempDirectory("rea-evidence-discovery-cli-");
    const parent = createEvidence(
      { path: "/fixtures/native.exe", format: "pe", sha256: "a".repeat(64) },
      { id: "ghidra", name: "Ghidra", version: "12.1.4" },
      {
        operation: "analyze_function",
        parameters: {},
        result: ghidraFunctionDossier(),
      },
    );
    const bundle = createEvidenceBundle([parent]);
    const path = join(root, "evidence.json");
    await writeFile(path, JSON.stringify(bundle));
    const options = {
      detail: "summary" as const,
      filters: { evidence_id: parent.evidence_id },
    };
    const result = await cli.run({
      arguments: [
        "inspect-evidence-bundle",
        JSON.stringify({ path, ...options }),
        "--json",
      ],
    });
    expect(result.exitCode).toBe(0);
    const expected = await inspectEvidenceBundle(bundle, options);
    if (!expected.ok) throw expected.error;
    expect(result.json).toEqual(expected.value);
    const summary = evidenceBundleSummarySchema.parse(result.json);
    expect(summary).not.toHaveProperty("page");
    for (const offset of [0, 1]) {
      const paged = await cli.run({
        arguments: [
          "inspect-evidence-bundle",
          JSON.stringify({ path, ...options, offset, limit: 1 }),
          "--json",
        ],
        environment: {
          HOME: root,
          XDG_CONFIG_HOME: root,
          XDG_CACHE_HOME: root,
        },
      });
      expect(paged.exitCode).toBe(0);
      expect(paged.json).toEqual({
        ...summary,
        records: offset === 0 ? summary.records : [],
        page: { offset, limit: 1, next_offset: null },
      });
    }
    const records = await cli.run({
      arguments: [
        "inspect-evidence-bundle",
        JSON.stringify({ path, ...options, detail: "records", limit: 1 }),
        "--json",
      ],
    });
    expect(records.exitCode).toBe(0);
    expect(records.json).toMatchObject({
      kind: "evidence-record-selection",
      matching_records: 1,
      limit: 1,
      next_offset: null,
      records: [parent],
      missing_evidence_links: [],
    });
    const complete = await cli.run({
      arguments: [
        "inspect-evidence-bundle",
        JSON.stringify({ path }),
        "--json",
      ],
    });
    expect(complete.exitCode).toBe(0);
    expect(complete.json).toEqual(bundle);
  },
);

cliTest(
  "reads link membership from a deliberately partial portable bundle",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-evidence-links-cli-");
    const path = join(root, "partial.json");
    const absent = analysisViewLayoutEvidence();
    const linked = createEvidence(
      unknownTarget("not-observed"),
      { id: "fixture", name: "Fixture", version: "1" },
      {
        operation: "trace_feature",
        parameters: {},
        result: {},
        evidenceLinks: [absent.evidence_id],
      },
    );
    const bundle = createEvidenceBundle([linked]);
    await writeFile(path, JSON.stringify(bundle));
    const options = {
      detail: "links",
      traversal: "retained-closure",
    } as const;
    const result = await cli.run({
      arguments: [
        "inspect-evidence-bundle",
        JSON.stringify({ path, ...options }),
        "--json",
      ],
    });
    expect(result.exitCode).toBe(0);
    const expected = await inspectEvidenceBundle(bundle, options);
    if (!expected.ok) throw expected.error;
    expect(result.json).toEqual(expected.value);
    expect(result.json).toMatchObject({
      kind: "evidence-link-inspection",
      retained_closure: "incomplete",
      rows: [
        {
          evidence_id: linked.evidence_id,
          linked_evidence_id: absent.evidence_id,
          status: "missing",
        },
      ],
    });
  },
);

cliTest(
  "finds direct Evidence referrers in a portable bundle with source filters and stable pages",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-evidence-referrers-cli-");
    const path = join(root, "evidence.json");
    const target = analysisViewLayoutEvidence();
    const absent = createEvidence(
      unknownTarget("not-observed"),
      target.provider,
      {
        operation: "missing_source",
        parameters: {},
        result: {},
      },
    );
    const referrers = ["trace_feature", "find_strings"].map((operation) =>
      createEvidence(unknownTarget("not-observed"), target.provider, {
        operation,
        parameters: {},
        result: {},
        evidenceLinks: [
          target.evidence_id,
          target.evidence_id,
          absent.evidence_id,
        ],
      }),
    );
    await writeFile(
      path,
      JSON.stringify(createEvidenceBundle([target, ...referrers])),
    );
    const query = async (options: Record<string, unknown>) => {
      const response = await cli.run({
        arguments: [
          "inspect-evidence-bundle",
          JSON.stringify({ path, detail: "links", ...options }),
          "--json",
        ],
        environment: {
          HOME: root,
          XDG_CONFIG_HOME: root,
          XDG_CACHE_HOME: root,
        },
      });
      expect(response.exitCode, response.stderr).toBe(0);
      return response.json;
    };
    const targetFilter = { linked_evidence_id: target.evidence_id };
    const rows = referrers
      .map(({ evidence_id }) => ({
        evidence_id,
        linked_evidence_id: target.evidence_id,
        status: "retained",
      }))
      .sort((left, right) => (left.evidence_id < right.evidence_id ? -1 : 1));
    const direct = evidenceLinkInspectionSchema.parse(
      await query(targetFilter),
    );
    expect(direct).toMatchObject({
      ...targetFilter,
      link_status: "all",
      links: { total: 2, retained: 2, missing: 0 },
      rows,
    });
    expect(await query({ ...targetFilter, compact: true })).toStrictEqual({
      ...direct,
      kind: "evidence-link-inspection-compact",
      groups: [{ ...targetFilter, status: "retained" }],
      rows: rows.map(({ evidence_id }) => ({ evidence_id, group: 0 })),
    });
    expect(await query({ ...targetFilter, limit: 1 })).toMatchObject({
      matching_links: 2,
      next_offset: 1,
      rows: rows.slice(0, 1),
    });
    expect(await query({ ...targetFilter, limit: 1, offset: 1 })).toMatchObject(
      {
        matching_links: 2,
        next_offset: null,
        rows: rows.slice(1),
      },
    );
    expect(
      await query({ ...targetFilter, filters: { operation: "trace_feature" } }),
    ).toMatchObject({
      matching_records: 1,
      links: { total: 1 },
      rows: [expect.any(Object)],
    });
    expect(
      await query({ linked_evidence_id: absent.evidence_id }),
    ).toMatchObject({
      links: { total: 2, retained: 0, missing: 2 },
      rows: referrers.map(() => expect.objectContaining({ status: "missing" })),
    });
    const invalid = await cli.run({
      arguments: [
        "inspect-evidence-bundle",
        JSON.stringify({ path, detail: "summary", ...targetFilter }),
        "--json",
      ],
    });
    expect(invalid.exitCode).toBe(1);
    expect(invalid.json).toMatchObject({
      code: "invalid_request",
      details: {
        issues: [
          expect.objectContaining({
            path: ["linked_evidence_id"],
            expected: "detail: links",
          }),
        ],
      },
    });
  },
);

cliTest(
  "continues byte-bounded native inventory pages in JSON and renders the same first page in Markdown",
  async ({ cli }) => {
    const root = await createTestTempDirectory(
      "rea-native-inventory-markdown-",
    );
    const input = join(root, "view.json");
    const rowCount = 20_000;
    const parent = createEvidence(
      {
        path: "/fixtures/native.exe",
        format: "pe",
        sha256: "a".repeat(64),
      },
      { id: "fixture", name: "Fixture", version: "1" },
      {
        operation: "list_names",
        parameters: {},
        result: Array.from({ length: rowCount }, (_, index) => ({
          address: `0x${index.toString(16)}`,
          value: `item${index}`,
        })),
      },
    );
    const request = {
      source: { kind: "inline", evidence: parent },
      view: {
        kind: "native-inventory",
        limit: rowCount,
        fields: ["value"],
      },
    };

    const environment = {
      HOME: root,
      XDG_CONFIG_HOME: root,
      XDG_CACHE_HOME: root,
      REA_LOG_LEVEL: "silent",
    };

    let offset = 0;
    let firstPageRows = 0;
    for (;;) {
      await writeFile(
        input,
        JSON.stringify({
          ...request,
          view: { ...request.view, offset },
        }),
      );
      const json = await cli.run({
        arguments: [
          "inspect-analysis-view",
          input,
          "--format",
          "json",
          "--filter-output",
          "normalized_result",
        ],
        environment,
        timeoutMs: 60_000,
      });
      expect(json.exitCode).toBe(0);
      const { rows, coverage } = (
        json.json as {
          normalized_result: {
            rows: { source_index: number; record: { value: string } }[];
            coverage: { total: number; next_offset: number | null };
          };
        }
      ).normalized_result;
      expect(coverage.total).toBe(rowCount);
      expect(rows.length).toBeGreaterThan(0);
      expect(rows.map((row) => row.source_index)).toEqual(
        Array.from({ length: rows.length }, (_, index) => offset + index),
      );
      if (offset === 0) {
        firstPageRows = rows.length;
        expect(firstPageRows).toBeLessThan(rowCount);
      }
      offset += rows.length;
      expect(coverage.next_offset).toBe(offset < rowCount ? offset : null);
      if (coverage.next_offset === null) break;
    }
    expect(offset).toBe(rowCount);

    await writeFile(input, JSON.stringify(request));
    const markdown = await cli.run({
      arguments: [
        "inspect-analysis-view",
        input,
        "--format",
        "md",
        "--filter-output",
        "normalized_result.rows",
      ],
      environment,
      timeoutMs: 60_000,
    });
    expect(markdown.exitCode).toBe(0);
    expect(markdown.stdout).toContain("## normalized_result.rows");
    expect(markdown.stdout).toContain("| source_index");
    expect(markdown.stdout).toMatch(
      new RegExp(`\\bitem${String(firstPageRows - 1)}\\b`, "u"),
    );
    expect(markdown.stdout).not.toMatch(
      new RegExp(`\\bitem${String(firstPageRows)}\\b`, "u"),
    );
  },
);

cliTest("rejects malformed JSON before projection", async ({ cli }) => {
  const result = await cli.run({
    arguments: ["inspect-analysis-view", "{", "--json"],
  });
  expect(result.exitCode).toBe(1);
  expect(result.json).toMatchObject({
    code: "invalid_request",
    category: "invalid_input",
    details: { operation: "inspect_analysis_view" },
  });
});

cliTest("rejects a request that omits source", async ({ cli }) => {
  const root = await createTestTempDirectory("rea-analysis-view-cli-missing-");
  const input = join(root, "missing-source.json");
  await writeFile(input, JSON.stringify({ view: { kind: "summary" } }));
  const result = await cli.run({
    arguments: ["inspect-analysis-view", input, "--json"],
  });
  expect(result.exitCode).toBe(1);
  expect(result.json).toMatchObject({
    code: "invalid_request",
    category: "invalid_input",
    details: { operation: "inspect_analysis_view" },
  });
});

for (const [view, reason] of [
  [{ kind: "unknown-view" }, "invalid_value"],
  [{}, "missing_argument"],
] as const) {
  cliTest(
    `reports correction details for ${reason} view kind`,
    async ({ cli }) => {
      const root = await createTestTempDirectory("rea-view-variant-");
      const input = join(root, "view.json");
      await writeFile(
        input,
        JSON.stringify({
          source: {
            kind: "inline",
            evidence: analysisViewLayoutEvidence(),
          },
          view,
        }),
      );
      const result = await cli.run({
        arguments: ["inspect-analysis-view", input, "--json"],
      });
      expect(result.exitCode).toBe(1);
      expect(result.json).toMatchObject({
        code: "invalid_request",
        details: {
          issues: [
            {
              path: ["view", "kind"],
              reason,
              expected: expect.arrayContaining(["summary", "page"]),
            },
          ],
        },
      });
      expect(JSON.stringify(result.json)).not.toContain("unknown-view");
    },
  );
}

cliTest(
  "decodes HAR credentials and projects recorded API paths through the compiled workflows",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-surface-cli-");
    const fixture = apiSurfaceHar();
    const entry = fixture.log.entries[0]!;
    const urls = [
      "https://user:password@api.example.test/a/%2e%2e/admin?token=ordinary#fragment",
      "https://api.example.test/admin",
      "https:user:password@api.example.test/path",
      "https:///user:password@api.example.test/path",
    ];
    fixture.log.entries.push(
      ...urls.map((url) => ({
        ...entry,
        request: { ...entry.request, url },
      })),
    );
    const bytes = JSON.stringify(fixture);
    const capturePath = join(root, "capture.har");
    const input = join(root, "view.json");
    const environment = {
      HOME: root,
      XDG_CONFIG_HOME: root,
      XDG_CACHE_HOME: root,
    };
    await writeFile(capturePath, bytes);
    const capture = await cli.run({
      arguments: ["inspect-web-network-capture", capturePath, "har", "--json"],
      environment,
    });
    expect(capture.exitCode, capture.stdout).toBe(0);
    const parent = parseEvidence(capture.json);
    expect(fileIdentity(parent.subject).sha256).toBe(
      createHash("sha256").update(bytes).digest("hex"),
    );
    expect(JSON.stringify(parent)).not.toContain("password");
    await writeFile(
      input,
      JSON.stringify({
        source: { kind: "inline", evidence: parent },
        view: { kind: "api-surface" },
      }),
    );
    const result = await cli.run({
      arguments: ["inspect-analysis-view", input, "--json"],
      environment,
    });
    expect(result.exitCode, result.stdout).toBe(0);
    expect(result.json).toMatchObject({
      confidence: "inferred",
      evidence_links: [parent.evidence_id],
      normalized_result: {
        kind: "api-surface",
        records: { examined: 17, total: 17, excluded: 2 },
        coverage: { total: 14, exhausted: true },
        groups: expect.arrayContaining([
          expect.objectContaining({
            path_template: "/a/%2e%2e/admin",
            record_ordinals: [13],
          }),
          expect.objectContaining({
            path_template: "/admin",
            record_ordinals: [14],
          }),
        ]),
        excluded_records: [
          { ordinal: 15, reason: "url-redacted" },
          { ordinal: 16, reason: "url-redacted" },
        ],
      },
    });
    expect(JSON.stringify(result.json)).not.toContain("password");
    expect(JSON.stringify(result.json)).not.toContain("ordinary");
  },
);

cliTest(
  "projects an environment manifest from an Evidence file through the compiled CLI",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-evidence-file-cli-");
    const capturePath = join(root, "capture.json");
    const parent = analysisViewCaptureEvidence(
      environmentManifestCaptureFixture(),
    );
    await writeFile(capturePath, JSON.stringify(parent));
    const requestPath = join(root, "view.json");
    const view = {
      kind: "environment-manifest",
      template_rules: ["opaque-token", "sibling-pair-variance"],
    } as const;
    const result = await inspectViewFile(cli, requestPath, {
      source: { kind: "evidence-file", path: capturePath },
      view,
    });
    expect(result.exitCode, result.stdout).toBe(0);
    const evidence = parseEvidence(result.json);
    expect(evidence.parameters).toMatchObject({
      parent_evidence_id: parent.evidence_id,
    });
    const inline = await inspectAnalysisView({
      source: { kind: "inline", evidence: parent },
      view,
    });
    if (!inline.ok) throw inline.error;
    expect(evidence.normalized_result).toEqual(inline.value.normalized_result);
    expect(evidence.normalized_result).toMatchObject({
      kind: "environment-manifest",
      origin: "http://grafana.example",
    });
  },
);

cliTest(
  "retains inline projection when SIGINT is queued during final sealing",
  async ({ cli }) => {
    const signal = "SIGINT";
    const delivery = process.platform === "win32" ? "event" : "os";
    const root = await createTestTempDirectory("rea-inline-view-signal-");
    const parent = analysisViewLayoutEvidence(),
      marker = join(root, "signal.json");
    const preload = resolve(
      "tests/fixtures/evidenceCompletionSignalPreload.mjs",
    );
    const reply = await cli.run({
      arguments: [
        "inspect-analysis-view",
        JSON.stringify({
          source: { kind: "inline", evidence: parent },
          view: { kind: "summary" },
        }),
        "--json",
      ],
      environment: {
        HOME: root,
        REA_LOG_LEVEL: "silent",
        REA_TEST_EVIDENCE_COMPLETION: JSON.stringify({
          operation: "inspect_analysis_view",
          parent_evidence_id: parent.evidence_id,
          marker,
          signal,
          delivery,
        }),
        NODE_OPTIONS: `--max-old-space-size=2048 --import=${pathToFileURL(preload).href}`,
      },
    });
    expect(reply.exitCode).toBe(130);
    const { error: label, ...projection } =
      analysisCliErrorEnvelopeSchema.parse(reply.json);
    expect(label).toBe("Application workflow failed");
    const error = analysisErrorProjectionSchema.parse(projection);
    expect(error.code).toBe("cancelled");
    expect(error.details?.operation).toBe("inspect_analysis_view");
    const partial = parseEvidence(error.details?.partial_observation);
    expect(partial.operation).toBe("inspect_analysis_view");
    expect(partial.evidence_links).toEqual([parent.evidence_id]);
    expect(partial.normalized_result).toMatchObject({
      parent_evidence_id: parent.evidence_id,
      kind: "summary",
    });
    const proof = JSON.parse(await readFile(marker, "utf8"));
    expect(proof).toMatchObject({
      evidence_id: partial.evidence_id,
      signal,
      delivery,
    });
    expect(proof.listeners).toBeGreaterThan(0);
  },
);
