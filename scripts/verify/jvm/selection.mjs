import assert from "node:assert/strict";
import { join } from "node:path";
import { digest } from "./fixtures.mjs";

export async function selectIntactClass({ call, runCli, directory, fixture }) {
  const { damagedPath, java8Path } = fixture;
  const cliRoot = join(directory, "selected-cli");
  const mcpRoot = join(directory, "selected-mcp");
  const selector = { internal_name: "Plain", java_release: 8 };
  const cliSelection = await runCli("extract_artifact", [
    "extract-artifact",
    damagedPath,
    "--jar-class",
    JSON.stringify(selector),
    "--output-root",
    cliRoot,
  ]);
  await call("open_binary", { path: damagedPath });
  const mcpSelection = await call("extract_artifact", {
    jar_class: selector,
    output_root: mcpRoot,
  });
  const expected = await digest(java8Path);
  const inputs = [...fixture.inputs];
  for (const [evidence, root] of [
    [cliSelection, cliRoot],
    [mcpSelection, mcpRoot],
  ]) {
    const { artifacts, extraction_manifest } = evidence.normalized_result;
    assert.equal(artifacts.length, 1);
    assert.equal(artifacts[0].relative_path, "Plain.class");
    assert.equal(artifacts[0].sha256, expected);
    const path = join(root, artifacts[0].relative_path);
    assert.equal(await digest(path), expected);
    inputs.push({ path, sha256: expected });
    assert.equal(extraction_manifest.selected_occurrence_ids.length, 1);
  }
  assert.deepEqual(
    cliSelection.normalized_result.extraction_manifest.selected_occurrence_ids,
    mcpSelection.normalized_result.extraction_manifest.selected_occurrence_ids,
  );
  return { ...fixture, java8Path: join(cliRoot, "Plain.class"), inputs };
}
