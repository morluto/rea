import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import { join, relative } from "node:path";
import { toolContract } from "../../../dist/contracts/toolContracts.js";
import { digest } from "./fixtures.mjs";

export function verifyExportSummary(evidence, bundle) {
  const view = evidence.normalized_result;
  assert.equal(view.kind, "summary");
  assert.equal(view.parent_operation, "decompile_jvm_artifact");
  assert.deepEqual(evidence.evidence_links, [view.parent_evidence_id]);
  const record = bundle.records.find(
    (candidate) => candidate.evidence_id === view.parent_evidence_id,
  );
  assert.equal(record?.operation, view.parent_operation);
  const parent = toolContract("decompile_jvm_artifact").outputSchema.parse(
    record,
  );
  const report = parent.normalized_result;
  const { summary } = view;
  assert.equal(view.artifact.sha256, report.target.sha256);
  assert.equal(view.artifact.path, report.target.path);
  assert.equal(summary.target_bytes, report.target.bytes);
  assert.deepEqual(summary.client, report.client);
  assert.equal(
    summary.source_inventory_complete,
    report.source_inventory_complete,
  );
  assert.deepEqual(new Set(view.limitations), new Set(report.limitations));
  assert.equal(summary.diagnostics.exit_code, report.diagnostics.exit_code);
  assert.equal(summary.diagnostics.truncated, report.diagnostics.truncated);
  assert.deepEqual(summary.manifest, report.manifest);
  assert.equal(summary.source_count, report.sources.length);
  assert.equal(summary.dependency_count, report.dependencies.length);
  assert.equal(summary.class_prefix, report.class_prefix);
  assert.equal(summary.source_confidence, "inferred");
  assert.equal(summary.runtime_equivalence, "unknown");
  assert.equal(summary.compilation_status, "not_attempted");
  for (const key of ["sources", "dependencies"])
    assert.ok(!Object.hasOwn(summary, key));
  for (const stream of ["stdout", "stderr"]) {
    assert.ok(!Object.hasOwn(summary.diagnostics, stream));
    assert.equal(
      summary.diagnostics[`${stream}_code_units`],
      report.diagnostics[stream].length,
    );
  }
  return parent;
}

export async function verifyOutput(result, scenario, output) {
  assert.equal(result.target.path, scenario.path);
  assert.equal(result.target.sha256, await digest(scenario.path));
  assert.equal(result.target.bytes, (await readFile(scenario.path)).length);
  assert.equal(result.class_prefix, scenario.class_prefix ?? null);
  assert.deepEqual(
    result.dependencies.map(({ path }) => path),
    scenario.classpath,
  );
  for (const dependency of result.dependencies) {
    assert.equal(dependency.sha256, await digest(dependency.path));
    assert.equal(dependency.bytes, (await readFile(dependency.path)).length);
  }
  assert.equal(result.source_confidence, "inferred");
  assert.equal(result.compilation_status, "not_attempted");
  assert.equal(result.runtime_equivalence, "unknown");
  assert.equal(result.source_inventory_complete, true);
  assert.equal(result.diagnostics.exit_code, 0);
  assert.equal(result.diagnostics.truncated, false);
  assert.ok(
    result.sources.length > 0,
    `${scenario.name}: Vineflower produced no Java sources: ${JSON.stringify(result.diagnostics)}`,
  );
  const onDisk = (await readdir(output, { recursive: true }))
    .filter((path) => path.endsWith(".java"))
    .sort();
  assert.deepEqual(
    result.sources.map(({ relative_path }) => relative_path).sort(),
    onDisk.map((path) => path.replaceAll("\\", "/")),
  );
  let text = "";
  for (const source of result.sources) {
    assert.equal(
      relative(output, source.path).replaceAll("\\", "/"),
      source.relative_path,
    );
    const bytes = await readFile(source.path);
    assert.equal(source.bytes, bytes.length);
    assert.equal(source.sha256, await digest(source.path));
    text += bytes.toString("utf8");
  }
  assert.ok(
    text.includes("REA_JVM_FIXTURE"),
    "Derived source omitted the authored marker",
  );
  if (scenario.overrides !== undefined) {
    assert.match(text, /String read\(String /u);
    assert.match(text, /int read\(int /u);
    assert.equal(
      (text.match(/@Override/gu) ?? []).length,
      Number(scenario.overrides),
      scenario.name,
    );
    if (scenario.overrides)
      assert.match(text, /@Override\s+public String read\(String /u);
  }
  if (scenario.class_prefix !== undefined) {
    assert.ok(
      result.sources.every(({ relative_path }) =>
        relative_path.startsWith("sources/fixture/Probe"),
      ),
    );
    assert.ok(
      !text.includes("UNSELECTED_FIXTURE"),
      "Class prefix included an unrelated class",
    );
    assert.ok(
      text.includes("Nested"),
      "Archive decompilation lost the nested class",
    );
    assert.ok(text.includes("->"), "Archive decompilation lost the lambda");
  }
  if (scenario.name === "case") {
    assert.deepEqual(
      result.sources.map(({ relative_path }) => relative_path).sort(),
      ["sources/fixture/CaseProbe.java", "sources/fixture/caseprobe.java"],
    );
    assert.ok(text.includes("REA_JVM_FIXTURE_UPPER"));
    assert.ok(text.includes("REA_JVM_FIXTURE_LOWER"));
  }
  assert.equal(result.manifest.sha256, await digest(result.manifest.path));
  assert.equal(
    result.manifest.bytes,
    (await readFile(result.manifest.path)).length,
  );
  const manifest = JSON.parse(await readFile(result.manifest.path, "utf8"));
  const { manifest: identity, ...expectedManifest } = result;
  assert.equal(identity.path, join(output, "manifest.json"));
  assert.deepEqual(
    manifest,
    expectedManifest,
    "Durable manifest differs from inline decompilation facts",
  );
}

export function semanticResult(result) {
  return {
    client: result.client,
    target: result.target,
    dependencies: result.dependencies,
    class_prefix: result.class_prefix,
    sources: result.sources.map(({ relative_path, sha256, bytes }) => ({
      relative_path,
      sha256,
      bytes,
    })),
    source_inventory_complete: result.source_inventory_complete,
    source_confidence: result.source_confidence,
    compilation_status: result.compilation_status,
    runtime_equivalence: result.runtime_equivalence,
    limitations: result.limitations,
  };
}
