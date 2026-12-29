import { unknownTarget } from "../../../src/domain/targetIdentity.js";
import { parseMcpToolError } from "../../fixtures/mcpToolError.js";
import { RECREATE_EVIDENCE_GUIDANCE } from "../../../src/domain/evidenceFormat.js";
import { PRE_66_NULL_COVERAGE_EVIDENCE } from "../../../src/domain/evidenceLegacy.fixture.js";
import {
  access,
  lstat,
  mkdir,
  readFile,
  readdir,
  realpath,
  writeFile,
} from "node:fs/promises";
import { join, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { createHash } from "node:crypto";

import { expect } from "vitest";
import { Ajv2020 } from "ajv/dist/2020.js";
import { z } from "zod";

import { jsonValueSchema } from "../../../src/domain/jsonValue.js";
import { createEvidence } from "../../../src/domain/evidence.js";
import { createEvidenceBundle } from "../../../src/domain/evidenceBundle.js";
import {
  snapshotBinding,
  snapshotTarget,
} from "../../../src/domain/analysisSnapshot.js";
import {
  ANALYSIS_SNAPSHOT_PROFILE,
  ANALYSIS_SNAPSHOT_TARGET,
} from "../../../src/domain/analysisSnapshot.fixture.js";
import {
  createResidualUnknown,
  updateResidualUnknown,
} from "../../../src/domain/residualUnknown.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { cliTest, type TestCli } from "../../support/cli/cliFixture.js";

const revisionBundle = () => {
  const records = ["open", "investigate"].map((operation) =>
    createEvidence(
      unknownTarget("not-observed"),
      { id: "fixture", name: "Fixture", version: "1" },
      { operation, parameters: {}, result: { observed: operation } },
    ),
  );
  const [opened, investigated] = records;
  if (opened === undefined || investigated === undefined)
    throw new Error("Missing mutation Evidence");
  const details = {
    severity: "high" as const,
    supporting_evidence_ids: [],
    contradicting_evidence_ids: [],
    required_authority: null,
    required_confidence: "observed" as const,
    required_environment: null,
    recommended_probes: [],
    relationships: [],
  };
  const initial = createResidualUnknown(
    { question: "How is this input handled?", domain: "protocol", ...details },
    opened.evidence_id,
    null,
  );
  const revised = updateResidualUnknown(
    initial,
    {
      unknown_id: initial.unknown_id,
      expected_revision: initial.revision,
      status: "investigating",
      ...details,
      resolution: null,
    },
    investigated.evidence_id,
  );
  return createEvidenceBundle(records, [initial, revised]);
};

cliTest(
  "exports continuation and final offsets with ordinary and compact delimited Evidence summaries",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-delimited-summary-");
    const path = join(root, "bundle.json");
    const bundle = createEvidenceBundle(
      Array.from({ length: 4 }, (_, index) =>
        createEvidence(
          unknownTarget("not-observed"),
          { id: "fixture", name: "Fixture", version: "1" },
          { operation: "read", parameters: { index }, result: { index } },
        ),
      ),
    );
    await writeFile(path, JSON.stringify(bundle));

    for (const [format, compact, offset, next_offset] of [
      ["csv", false, 0, 2],
      ["tsv", false, 2, null],
      ["tsv", true, 0, 2],
      ["csv", true, 2, null],
    ] as const) {
      const args = [
        "inspect-evidence-bundle",
        JSON.stringify({ path, detail: "summary", compact, offset, limit: 2 }),
      ];
      const summary = await cli.run({ arguments: [...args, "--json"] });
      expect(summary.json).toMatchObject({
        kind: compact
          ? "evidence-bundle-summary-compact"
          : "evidence-bundle-summary",
      });
      const result = await cli.run({
        arguments: [
          ...args,
          "--format",
          format,
          "--filter-output",
          "records",
          "--columns",
          "evidence_id",
        ],
      });
      expect(result.exitCode).toBe(0);
      const [metadata, ...rows] = result.stdout.trimEnd().split(/\r?\n/u);
      expect(
        JSON.parse(metadata!.slice("# rea-delimited-v1 ".length)).pagination,
      ).toEqual({ offset, limit: 2, next_offset, matching_records: 4 });
      expect(rows).toEqual([
        "evidence_id",
        ...bundle.records
          .slice(offset, offset + 2)
          .map((row) => row.evidence_id),
      ]);
    }
  },
);

cliTest(
  "validates a selected analysis snapshot and counts its historical records",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-snapshot-evidence-cli-");
    const path = "historical.json";
    const evidence = createEvidence(
      ANALYSIS_SNAPSHOT_TARGET,
      ANALYSIS_SNAPSHOT_PROFILE.provider,
      { operation: "historical", parameters: {}, result: { observed: true } },
    );
    const snapshot = {
      target: snapshotTarget(ANALYSIS_SNAPSHOT_TARGET),
      binding: snapshotBinding(ANALYSIS_SNAPSHOT_PROFILE),
      entries: [],
      workflow_entries: [],
      evidence_bundle: createEvidenceBundle([evidence]),
    };
    const encoded = JSON.stringify(snapshot);
    await writeFile(join(root, path), encoded);

    const wrong = await cli.run({
      arguments: ["evidence-import", path, "--json"],
      cwd: root,
    });
    expect(wrong.exitCode).toBe(1);
    expect(wrong.json).toMatchObject({
      details: { detected_kind: "analysis-snapshot" },
      remediation: { action: expect.stringContaining("--snapshot") },
    });
    const imported = await cli.run({
      arguments: ["evidence-import", path, "--snapshot", "--json"],
      cwd: root,
    });
    expect(imported.exitCode, imported.stderr).toBe(0);
    expect(imported.json).toEqual({ imported: 1, unknowns_added: 0, total: 1 });
    expect(await readFile(join(root, path), "utf8")).toBe(encoded);
    expect(await readdir(root)).toEqual([path]);
  },
);

const hostileText =
  '</ScRiPt><img src="https://invalid.test" onerror="alert(1)"> & 🧭';
const htmlBundle = (rawResult: string | null = null) => {
  const history = revisionBundle();
  const [source] = history.records;
  if (!source) throw new Error("Missing linked record");
  const derived = createEvidence(
    { path: "data/example.json", format: "file", sha256: "1".repeat(64) },
    { id: "reader", name: "Example reader", version: null },
    {
      operation: "summarize",
      confidence: "derived",
      parameters: {},
      result: { label: hostileText },
      rawResult,
      limitations: ["Only one file"],
      evidenceLinks: [source.evidence_id, "ev_" + "a".repeat(64)],
    },
  );
  return createEvidenceBundle([...history.records, derived], history.unknowns);
};

cliTest(
  "publishes deterministic, inert HTML with an authenticated bundle and a byte receipt",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-html-");
    const bundle = htmlBundle("🧭".repeat(40_000) + hostileText);
    const source = join(root, "bundle.json");
    await writeFile(source, JSON.stringify(bundle));
    const render = async (name: string) => {
      const output = join(root, name);
      const result = await cli.run({
        arguments: ["evidence-html", source, output, "--json"],
      });
      expect(result.exitCode, result.stderr).toBe(0);
      const html = await readFile(output, "utf8");
      expect(result.json).toMatchObject({
        path: output,
        bytes: Buffer.byteLength(html),
        records: 3,
        unknowns: 2,
      });
      return html;
    };
    const html = await render("one.html");
    expect(await render("two.html")).toBe(html);
    const payload =
      /<script type="application\/json" id="bundle">([^<]*)<\/script>/u.exec(
        html,
      )?.[1];
    expect(JSON.parse(payload ?? "")).toEqual(bundle);
    expect(html).not.toContain(hostileText);
    expect(html).toContain("default-src 'none'");
    for (const tag of ["style", "script"]) {
      const body = html.split("<" + tag + ">")[1]?.split("</" + tag + ">")[0];
      if (!body) throw new Error("Missing " + tag);
      const digest = createHash("sha256").update(body).digest("base64");
      expect(html).toContain(tag + "-src 'sha256-" + digest + "'");
    }
  },
);

cliTest(
  "refuses altered Evidence, incompatible output formats and existing report destinations",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-html-refused-");
    const source = join(root, "bundle.json");
    const output = join(root, "report.html");
    const bundle = htmlBundle();
    const render = (path: string, ...flags: string[]) =>
      cli.run({ arguments: ["evidence-html", source, path, ...flags] });
    await writeFile(
      source,
      JSON.stringify({
        ...bundle,
        records: bundle.records.map((record) => ({
          ...record,
          normalized_result: null,
        })),
      }),
    );
    const altered = await render(output, "--json");
    expect(altered.exitCode).toBe(1);
    expect(altered.json).toMatchObject({ code: "evidence_integrity_mismatch" });
    await expect(access(output)).rejects.toMatchObject({ code: "ENOENT" });
    const encoded = JSON.stringify(bundle);
    await writeFile(source, encoded);
    expect((await render(output, "--format=jsonl")).exitCode).toBe(1);
    await expect(access(output)).rejects.toMatchObject({ code: "ENOENT" });
    await writeFile(output, "previous");
    for (const path of [source, output]) {
      const collision = await render(path, "--json");
      expect(collision.exitCode).toBe(1);
      expect(collision.json).toMatchObject({
        details: { reason: "exists", path },
        message: expect.not.stringContaining("overwrite"),
      });
    }
    expect(await readFile(source, "utf8")).toBe(encoded);
    expect(await readFile(output, "utf8")).toBe("previous");
    expect((await readdir(root)).sort()).toEqual([
      "bundle.json",
      "report.html",
    ]);
  },
);

cliTest.for(["staging", "publication", "cleanup"] as const)(
  "reports only committed HTML on cancellation during %s",
  async (phase, { cli }) => {
    const root = await createTestTempDirectory("rea-html-interrupt-");
    const source = join(root, "bundle.json");
    const output = join(root, "report.html");
    await writeFile(source, JSON.stringify(createEvidenceBundle([])));
    const result = await cli.run({
      arguments: ["evidence-html", source, output, "--json"],
      environment: {
        NODE_OPTIONS: `--import=${pathToFileURL(resolve("tests/fixtures/evidencePublicationPreload.mjs")).href}`,
        REA_TEST_EVIDENCE_PUBLICATION: JSON.stringify({
          prefix: join(await realpath(root), ".rea-write-"),
          marker: join(root, "signal.json"),
          phase,
          signal: "SIGINT",
          delivery: process.platform === "win32" ? "event" : "os",
        }),
      },
    });
    expect(result.exitCode).toBe(130);
    expect(result.json).toMatchObject({
      code: "cancelled",
      details: { operation: "evidence_html", cleanup: "complete" },
    });
    const files = await readdir(root);
    expect(files.filter((name) => name.startsWith(".rea-write-"))).toEqual([]);
    if (phase === "staging") {
      expect(files).not.toContain("report.html");
      expect(result.json).not.toHaveProperty("details.diagnostics");
    } else {
      const bytes = await readFile(output);
      expect(bytes.toString("utf8")).toContain("</html>");
      expect(result.json).toMatchObject({
        details: {
          diagnostics: { html_report: { path: output, bytes: bytes.length } },
        },
      });
    }
  },
);

const executablePath = process.env.REA_BROWSER_EXECUTABLE ?? "";
cliTest.runIf(Boolean(executablePath))(
  "explores linked records and revisions from a local HTML file offline",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-html-browser-");
    const source = join(root, "bundle.json");
    const output = join(root, "report.html");
    const bundle = htmlBundle();
    const extra = Array.from({ length: 25 }, (_, index) =>
      createEvidence(
        unknownTarget("not-observed"),
        { id: "sample", name: "Sample", version: null },
        { operation: "read", parameters: { index }, result: index },
      ),
    );
    await writeFile(
      source,
      JSON.stringify(
        createEvidenceBundle([...bundle.records, ...extra], bundle.unknowns),
      ),
    );
    const result = await cli.run({
      arguments: ["evidence-html", source, output],
    });
    expect(result.exitCode, result.stderr).toBe(0);
    const { chromium } = await import("playwright-core");
    const browser = await chromium.launch({
      executablePath,
    });
    try {
      const page = await browser.newPage({
        offline: true,
        colorScheme: "light",
      });
      page.setDefaultTimeout(5000);
      const url = pathToFileURL(output).href;
      const failures: string[] = [];
      page.on("request", (request) => {
        if (request.url() !== url) failures.push(request.url());
      });
      page.on("pageerror", (error) => failures.push(error.message));
      page.on("console", (message) => {
        if (message.type() === "error") failures.push(message.text());
      });
      await page.goto(url);
      const detail = page.locator("article");
      await page.getByRole("button", { name: "Next page" }).click();
      expect(await page.getByRole("status").innerText()).toBe("26–28 of 28");
      await page.getByLabel("Confidence").selectOption("derived");
      expect(await detail.innerText()).toContain(JSON.stringify(hostileText));
      expect(await page.locator("img").count()).toBe(0);
      expect(await detail.innerText()).toContain("Missing from bundle");
      await detail.locator(".jump").click();
      expect(await detail.locator(".jump").textContent()).toContain(
        "summarize",
      );
      await page.getByText("Return to selection", { exact: false }).click();
      expect(await detail.locator("h2").innerText()).toBe("summarize");
      await page.getByRole("button", { name: "Reset" }).click();
      await page.getByLabel("Subject", { exact: true }).selectOption({
        label: await page
          .locator("#subject option")
          .filter({ hasText: "example.json" })
          .innerText(),
      });
      expect(await page.getByRole("status").innerText()).toBe("1–1 of 1");
      await page.getByRole("searchbox").fill("impossible-match");
      await page.getByText("No matches", { exact: true }).waitFor();
      await page.getByRole("searchbox").fill("INVALID.TEST");
      await detail.getByText("summarize", { exact: true }).waitFor();
      await page.getByRole("button", { name: /Questions/u }).click();
      expect(await page.getByRole("status").innerText()).toBe("1–1 of 1");
      expect(await detail.locator(".badge").textContent()).toBe(
        "investigating",
      );
      await detail.getByText("Revision history").click();
      await detail
        .locator("pre")
        .filter({ hasText: /"revision": 1/u })
        .waitFor();
      await page.getByRole("button", { name: "Dark mode" }).click();
      expect(await page.locator("html").getAttribute("class")).toBe("dark");
      expect(failures).toEqual([]);
    } finally {
      await browser.close();
    }
  },
);

cliTest(
  "explains whole-bundle export and rejects JSON Lines before overwriting",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-export-report-");
    const source = join(root, "bundle.json");
    const output = join(root, "export.json");
    await writeFile(source, JSON.stringify(revisionBundle()));
    await writeFile(output, "previous export");
    const result = await cli.run({
      arguments: [
        "evidence-export",
        source,
        output,
        "--overwrite",
        "--format=jsonl",
      ],
      cwd: root,
    });
    expect(result.exitCode).toBe(1);
    expect(await readFile(output, "utf8")).toBe("previous export");
    expect(JSON.parse(result.stdout)).toMatchObject({
      type: "error",
      result: { error: { code: "UNSUPPORTED_OUTPUT_COMBINATION" } },
    });

    const help = await cli.run({ arguments: ["evidence-export", "--help"] });
    expect(help.exitCode, help.stderr).toBe(0);
    expect(help.stdout).toMatch(/whole bundle/iu);
    expect(help.stdout).toMatch(/cannot split.*convert.*older readers/isu);
    expect(help.stdout).not.toMatch(/--format\s+<[^>]*\bjsonl\b/iu);
  },
);

cliTest(
  "rejects empty Evidence path arguments before filesystem selection",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-empty-evidence-path-");
    const encoded = JSON.stringify(revisionBundle());
    await writeFile(join(root, "bundle.json"), encoded);
    for (const [args, field] of [
      [["evidence-import", ""], "path"],
      [["evidence-html", "", "refused.html"], "source"],
      [["evidence-html", "bundle.json", ""], "output"],
      [["evidence-export", "", "refused.json"], "source"],
      [["evidence-export", "bundle.json", ""], "output"],
      [["compare", "", "bundle.json"], "left"],
      [["compare", "bundle.json", ""], "right"],
      [["evidence-export", "missing.json", ""], "output"],
    ] as const) {
      const result = await cli.run({
        arguments: [...args, "--json"],
        cwd: root,
      });
      expect(result.exitCode, JSON.stringify(args)).toBe(1);
      expect(result.stderr).toBe("");
      expect(result.json).toMatchObject({
        code: "VALIDATION_ERROR",
        fieldErrors: [{ path: field, code: "too_small", missing: false }],
      });
      expect(result.json).not.toHaveProperty("details.path");
    }
    expect(await readdir(root)).toEqual(["bundle.json"]);
    expect(await readFile(join(root, "bundle.json"), "utf8")).toBe(encoded);
  },
);

cliTest(
  "exports canonical Evidence to the exact selected filename with accurate receipts and overwrite",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-evidence-spaced-path-");
    const source = " bundle name.json";
    const output = " exported bundle.json";
    const outputPath = join(root, output);
    const history = revisionBundle();
    const extra = createEvidence(
      unknownTarget("not-observed"),
      { id: "fixture", name: "Fixture", version: "1" },
      { operation: "observe", parameters: {}, result: { observed: true } },
    );
    const bundle = createEvidenceBundle(
      [...history.records, extra],
      history.unknowns,
    );
    const encoded = JSON.stringify(bundle, null, 2);
    await writeFile(join(root, source), encoded);
    const imported = await cli.run({
      arguments: ["evidence-import", source, "--json"],
      cwd: root,
    });
    expect(imported.exitCode, imported.stderr).toBe(0);
    expect(imported.json).toEqual({ imported: 3, unknowns_added: 2, total: 3 });

    const args = ["evidence-export", source, output, "--json"];
    const exported = await cli.run({ arguments: args, cwd: root });
    expect(exported.exitCode, exported.stderr).toBe(0);
    const bytes = await readFile(outputPath);
    const receipt = {
      path: outputPath,
      bytes: bytes.length,
      records: 3,
      unknowns: 2,
    };
    expect(exported.json).toMatchObject(receipt);
    expect(JSON.parse(bytes.toString("utf8"))).toEqual(bundle);

    const digest = createHash("sha256").update(bytes).digest("hex");
    const compared = await cli.run({
      arguments: ["compare", source, output, "--json"],
      cwd: root,
    });
    expect(compared.exitCode, compared.stderr).toBe(0);
    expect(compared.json).toMatchObject({
      status: "unchanged",
      left_bundle_sha256: digest,
      right_bundle_sha256: digest,
    });

    const previous = "previous output\n";
    await writeFile(outputPath, previous);
    const collision = await cli.run({ arguments: args, cwd: root });
    expect(collision.exitCode).toBe(1);
    expect(collision.json).toMatchObject({
      code: "invalid_request",
      details: { operation: "write", reason: "exists", path: outputPath },
      message: expect.stringContaining("allow overwrite"),
    });
    expect(await readFile(outputPath, "utf8")).toBe(previous);

    const replaced = await cli.run({
      arguments: [...args, "--full-output", "--overwrite"],
      cwd: root,
    });
    expect(replaced.exitCode, replaced.stderr).toBe(0);
    expect(replaced.json).toMatchObject({ data: receipt });
    expect((await readFile(outputPath)).equals(bytes)).toBe(true);
    expect(await readFile(join(root, source), "utf8")).toBe(encoded);
    expect((await readdir(root)).sort()).toEqual([source, output].sort());
  },
);

cliTest(
  "advertises the same nonempty path constraints to schema clients",
  async ({ cli }) => {
    const ajv = new Ajv2020({ strict: false, validateFormats: false });
    for (const [command, valid] of [
      ["evidence-import", { path: " bundle.json" }],
      ["evidence-html", { source: " bundle.json", output: " report.html" }],
      ["evidence-export", { source: " bundle.json", output: " exported.json" }],
      ["compare", { left: " bundle.json", right: " other.json" }],
    ] as const) {
      const result = await cli.run({
        arguments: [command, "--schema", "--json"],
      });
      expect(result.exitCode, result.stderr).toBe(0);
      expect(result.stderr).toBe("");
      const { args } = z
        .object({ args: z.record(z.string(), z.unknown()) })
        .parse(result.json);
      expect(ajv.validateSchema(args), ajv.errorsText()).toBe(true);
      const validate = ajv.compile(args);
      expect(validate(valid), command).toBe(true);
      for (const field of Object.keys(valid))
        expect(validate({ ...valid, [field]: "" }), `${command}.${field}`).toBe(
          false,
        );
    }
  },
);

const expectDirectoryExportRefusal = async (
  cli: TestCli,
  source: string,
  path: string,
  flags: readonly string[],
) => {
  const result = await cli.run({
    arguments: ["evidence-export", source, path, ...flags, "--json"],
    environment: { REA_LOG_LEVEL: "silent" },
  });
  expect(result.exitCode).toBe(1);
  expect(result.stderr).toBe("");
  expect(result.json).toMatchObject({
    code: "invalid_request",
    category: "invalid_input",
    details: { operation: "write", reason: "not-file", path },
    message: expect.stringContaining("regular file"),
    remediation: { action: expect.stringContaining("regular file") },
  });
};

cliTest.runIf(process.platform === "win32")(
  "preserves existing exports when Windows folds mixed separators and trailing dot segments",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-export-windows-");
    const source = join(root, "source.json");
    const file = join(root, "export.json");
    await writeFile(source, JSON.stringify(createEvidenceBundle([])));
    await writeFile(file, "keep");
    for (const suffix of ["\\.", "/missing\\.."]) {
      await expectDirectoryExportRefusal(cli, source, file + suffix, [
        "--overwrite",
      ]);
      expect(await readFile(file, "utf8")).toBe("keep");
    }
    expect((await readdir(root)).sort()).toEqual([
      "export.json",
      "source.json",
    ]);
  },
);

cliTest(
  "rejects directory exports with file-path recovery in both overwrite modes",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-export-directory-cli-");
    const source = join(root, "bundle.json");
    const output = join(root, "output");
    const sentinel = join(output, "keep.txt");
    const emptyBundle = createEvidenceBundle([]);
    const sourceBytes = JSON.stringify(emptyBundle);
    await writeFile(source, sourceBytes);
    await mkdir(output);
    await writeFile(sentinel, "keep\n");

    for (const [path, flags] of [
      [output, []],
      [output, ["--overwrite"]],
      [sentinel + sep, ["--overwrite"]],
    ] as const) {
      await expectDirectoryExportRefusal(cli, source, path, flags);
      expect((await lstat(output)).isDirectory()).toBe(true);
      expect(await readdir(output)).toEqual(["keep.txt"]);
      expect(await readFile(sentinel, "utf8")).toBe("keep\n");
      expect((await readdir(root)).sort()).toEqual(["bundle.json", "output"]);
    }

    const file = join(root, "fresh.json");
    const fresh = await cli.run({
      arguments: ["evidence-export", source, file, "--json"],
    });
    expect(fresh.exitCode, fresh.stderr).toBe(0);
    const bytes = await readFile(file);
    expect(fresh.json).toMatchObject({
      path: file,
      bytes: bytes.length,
      records: 0,
      unknowns: 0,
    });
    expect(JSON.parse(bytes.toString("utf8"))).toEqual(emptyBundle);
    expect(await readFile(source, "utf8")).toBe(sourceBytes);
    expect((await readdir(root)).sort()).toEqual([
      "bundle.json",
      "fresh.json",
      "output",
    ]);
  },
);

cliTest(
  "refuses BOM-prefixed bundle export with the JSON format recovery",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-bundle-bom-cli-");
    const path = join(root, "bundle.json");
    const output = join(root, "exported.json");
    const bom = `\uFEFF${JSON.stringify(revisionBundle())}`;
    await writeFile(path, bom);
    const result = await cli.run({
      arguments: ["evidence-export", path, output, "--json"],
      environment: { REA_LOG_LEVEL: "silent" },
    });
    expect(result.exitCode).toBe(1);
    expect(result.json).toMatchObject({
      code: "evidence_integrity_mismatch",
      details: {
        path,
        reason: "invalid-json",
        content_issues: [{ reason: "invalid_format" }],
      },
      remediation: {
        action: expect.stringMatching(
          /byte-order mark.*UTF-8 without a byte-order mark/iu,
        ),
      },
    });
    expect(await readFile(path, "utf8")).toBe(bom);
    await expect(access(output)).rejects.toMatchObject({ code: "ENOENT" });
  },
);

cliTest.for([
  "export_evidence_bundle",
  "compare_bundles",
  "get_evidence_bundle",
])("attributes an early heap refusal to $0", async (operation, { cli }) => {
  const root = await createTestTempDirectory("rea-bundle-operation-");
  const path = join(root, "parent.json");
  const output = join(root, "output.json");
  await writeFile(path, JSON.stringify(revisionBundle()));
  const preload =
    "import v8 from 'node:v8';import {syncBuiltinESMExports} from 'node:module';const read=v8.getHeapStatistics;v8.getHeapStatistics=()=>({...read(),total_available_size:0});syncBuiltinESMExports();";
  const arguments_ =
    operation === "export_evidence_bundle"
      ? ["evidence-export", path, output]
      : operation === "compare_bundles"
        ? ["compare", path, path]
        : ["inspect-evidence-bundle", JSON.stringify({ path })];
  const result = await cli.run({
    arguments: [...arguments_, "--json"],
    environment: {
      REA_LOG_LEVEL: "silent",
      NODE_OPTIONS: `--max-old-space-size=2048 --import=data:text/javascript;base64,${Buffer.from(preload).toString("base64")}`,
    },
  });
  expect(result.exitCode).toBe(1);
  expect(result.json).toMatchObject({
    code: "resource_constraint",
    details: { operation },
  });
  expect(await readdir(root)).toEqual(["parent.json"]);
});

cliTest(
  "distinguishes wrong-kind input, altered Evidence and incomplete Unknown history",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-evidence-import-invalid-");
    const path = join(root, "bundle.json");
    const bundle = revisionBundle();
    const [record, ...otherRecords] = bundle.records;
    const firstUnknown = bundle.unknowns[0];
    if (record === undefined || firstUnknown === undefined)
      throw new Error("Fixture needs one Evidence record and Unknown history");
    for (const [input, failure] of [
      [
        record,
        {
          code: "invalid_request",
          category: "invalid_input",
          details: {
            path,
            operation: "read",
            reason: "wrong-kind",
            detected_kind: "evidence-record",
          },
        },
      ],
      [
        {
          ...bundle,
          records: [
            { ...record, normalized_result: "altered" },
            ...otherRecords,
          ],
        },
        {
          code: "evidence_integrity_mismatch",
          message: expect.stringContaining("records.0.evidence_id"),
        },
      ],
      [
        { ...bundle, unknowns: bundle.unknowns.slice(1) },
        {
          code: "evidence_integrity_mismatch",
          message: expect.stringContaining(
            `${firstUnknown.unknown_id} revision history has a gap`,
          ),
        },
      ],
    ] as const) {
      await writeFile(path, JSON.stringify(input));
      const result = await cli.run({
        arguments: ["evidence-import", path, "--json"],
      });
      expect(result.exitCode).toBe(1);
      expect(result.json).toMatchObject(failure);
      expect(result.json).not.toHaveProperty("imported");
    }
  },
);

cliTest(
  "preserves a selected own __proto__ member from complete bundle data",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-evidence-filter-proto-");
    const path = join(root, "bundle.json");
    const result = jsonValueSchema.parse(
      JSON.parse('{"__proto__":{"answer":7},"normal":{"answer":7}}'),
    );
    const record = createEvidence(
      unknownTarget("not-observed"),
      { id: "fixture", name: "Fixture", version: "1" },
      { operation: "ordinary-json", parameters: {}, result },
    );
    await writeFile(path, JSON.stringify(createEvidenceBundle([record])));

    const output = await cli.run({
      arguments: [
        "inspect-evidence-bundle",
        JSON.stringify({ path, detail: "complete" }),
        "--json",
        "--filter-output",
        "records[0,1].normalized_result.__proto__.answer",
      ],
    });

    expect(output.exitCode).toBe(0);
    const records = (
      output.json as {
        records: Array<{ normalized_result: unknown }>;
      }
    ).records;
    expect(Object.keys(records)).toEqual(["0"]);
    const normalizedResult = records[0]?.normalized_result;
    expect(Object.keys(normalizedResult as object)).toEqual(["__proto__"]);
    expect(Object.hasOwn(normalizedResult as object, "__proto__")).toBe(true);
    expect((normalizedResult as Record<string, unknown>)["__proto__"]).toEqual({
      answer: 7,
    });
  },
);

cliTest(
  "distinguishes unfamiliar targets and selections from changed records in both readers",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-bundle-selection-");
    const path = join(root, "bundle.json");
    const record = createEvidence(
      {
        path: "/fixture/flash.bin",
        sha256: "a".repeat(64),
        format: "esp-flash-image",
        selection: {
          kind: "esp-flash",
          flash_offset: 0,
          partition_table_offset: 0x8000,
        },
      },
      { id: "fixture", name: "Fixture", version: "1" },
      { operation: "observe", parameters: {}, result: { observed: true } },
    );
    const bundle = createEvidenceBundle([record]);
    const subject = {
      ...record.subject,
      identity: {
        ...record.subject.identity,
        selection: { kind: "future-flash-selection" },
      },
    };
    const call = await cli.sharedMcpCall?.();
    if (call === undefined) throw new Error("Expected shared MCP session");
    for (const [change, field, recovery, misleading] of [
      [
        {
          artifacts: bundle.artifacts.map((artifact) => ({
            ...artifact,
            format: "future-format",
          })),
        },
        'artifacts.0.format: Unexpected format "future-format"',
        "reader that supports",
        "Recreate observations",
      ],
      [
        { records: [{ ...record, subject }] },
        "records.0.subject",
        "reader that supports",
        "Recreate observations",
      ],
      [
        { records: [{ ...record, normalized_result: "altered" }] },
        "records.0.evidence_id",
        "unmodified copy",
        "reader that supports",
      ],
    ] as const) {
      const input = JSON.stringify({ ...bundle, ...change });
      await writeFile(path, input);
      const imported = await cli.run({
        arguments: ["evidence-import", path, "--json"],
      });
      expect(imported.exitCode).toBe(1);
      const response = await call("import_evidence_bundle", { path });
      for (const error of [imported.json, parseMcpToolError(response).error]) {
        expect(error).toMatchObject({
          code: "evidence_integrity_mismatch",
          retry_class: "never",
          message: expect.stringContaining(field),
          remediation: { action: expect.stringContaining(recovery) },
        });
        expect(error).not.toMatchObject({
          message: expect.stringContaining(misleading),
        });
      }
      expect(await readFile(path, "utf8")).toBe(input);
    }
    await writeFile(path, JSON.stringify(bundle));
    const accepted = await call("import_evidence_bundle", { path });
    expect(accepted.structuredContent).toMatchObject({
      result: { imported: 1 },
    });
  },
);

cliTest(
  "refuses an earlier-format record inside a current bundle",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-legacy-coverage-identity-");
    const path = join(root, "legacy.json");
    await writeFile(
      path,
      JSON.stringify({
        ...createEvidenceBundle([]),
        records: [PRE_66_NULL_COVERAGE_EVIDENCE],
      }),
    );
    const refusal = {
      code: "evidence_integrity_mismatch",
      retryable: false,
      message: expect.stringContaining(
        "Evidence record predates format revision",
      ),
    };
    const imported = await cli.run({
      arguments: ["evidence-import", path, "--json"],
    });
    expect(imported.exitCode).toBe(1);
    const call = await cli.sharedMcpCall?.();
    if (call === undefined) throw new Error("Expected shared MCP session");
    const response = await call("import_evidence_bundle", { path });
    expect(response.isError).toBe(true);
    for (const error of [imported.json, parseMcpToolError(response).error]) {
      expect(error).toMatchObject(refusal);
      expect(error).toMatchObject({
        message: expect.stringContaining(RECREATE_EVIDENCE_GUIDANCE),
      });
    }
  },
);
