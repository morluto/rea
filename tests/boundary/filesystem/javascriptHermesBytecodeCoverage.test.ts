import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";

import { scanArtifactInventory } from "../../fixtures/artifactInventory.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { analyzeJavaScriptApplication } from "../../support/javascriptApplicationScope.js";
import { javascriptApplicationAnalysisResultSchema } from "../../../src/domain/javascript/javascriptApplicationAnalysis.js";
import { hermesBytecodeLimitation } from "../../../src/domain/javascript/javascriptArtifactFiles.js";
import { HERMES_BYTECODE_MAGIC } from "../../../src/domain/javascript/hermesBytecode.js";

/** The Hermes magic, a version word, then bytes that are not valid UTF-8. */
const hermesBytecode = (): Buffer =>
  Buffer.concat([
    HERMES_BYTECODE_MAGIC,
    Buffer.from([0x60, 0x00, 0x00, 0x00]),
    Buffer.from([0xff, 0xfe, 0x80, 0x81, 0x00, 0x9f]),
  ]);

const analyze = async (root: string) => {
  const analyzed = await analyzeJavaScriptApplication({ input_path: root });
  if (!analyzed.ok) throw analyzed.error;
  return javascriptApplicationAnalysisResultSchema.parse(
    analyzed.value.normalized_result,
  );
};

const fileObservation = (
  result: Awaited<ReturnType<typeof analyze>>,
  path: string,
) =>
  result.graph.nodes
    .flatMap(({ observations }) => observations)
    .find(
      ({ properties }) =>
        properties.path === path && properties.file_kind !== undefined,
    );

it.each([
  { label: "the React Native bundle name", path: "main.jsbundle" },
  {
    label: "a name without a JavaScript suffix",
    path: "assets/index.android.bundle",
  },
])(
  "reports Hermes bytecode under $label as present but unanalyzed",
  async ({ path }) => {
    const root = await createTestTempDirectory("rea-js-hermes-");
    await mkdir(join(root, "assets"));
    await writeFile(join(root, "index.js"), "export const answer = 42;");
    await writeFile(join(root, path), hermesBytecode());

    const inventory = await scanArtifactInventory(root);
    expect(
      inventory.occurrences.find(({ logical_path }) => logical_path === path),
    ).toMatchObject({
      artifact_format: "hermes-bytecode",
      artifact_kind: "resource",
    });

    const result = await analyze(root);
    expect(result.graph.coverage.status).toBe("partial");
    expect(result.graph.limitations).toContain(hermesBytecodeLimitation(path));
    expect(fileObservation(result, path)).toMatchObject({
      properties: {
        file_kind: "hermes-bytecode",
        text_status: "not-applicable",
      },
      evidence: {
        coverage: { status: "partial" },
        limitations: [hermesBytecodeLimitation(path)],
      },
    });
    expect(result.statistics.invalid_utf8_files).toBe(0);
    expect(
      result.semantic_graph.nodes.some(
        ({ identity }) => identity.module_path === "index.js",
      ),
    ).toBe(true);
  },
);

it("analyzes a plain-text .jsbundle as JavaScript with complete coverage", async () => {
  const root = await createTestTempDirectory("rea-js-jsbundle-text-");
  await writeFile(
    join(root, "main.jsbundle"),
    'var __BUNDLE_START_TIME__ = Date.now(); fetch("https://api.example.test/v1/items");',
  );

  const result = await analyze(root);
  expect(result.graph.coverage.status).toBe("complete");
  expect(fileObservation(result, "main.jsbundle")).toMatchObject({
    properties: { file_kind: "javascript", parse_status: "complete" },
  });
  expect(result.statistics.parsed_javascript_files).toBe(1);
});
