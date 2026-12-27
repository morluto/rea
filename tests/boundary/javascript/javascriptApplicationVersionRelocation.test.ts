import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";
import { javascriptApplicationAnalysisResultSchema } from "../../../src/domain/javascript/javascriptApplicationAnalysis.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { compareApplicationVersions } from "../../support/javascriptApplicationVersions.js";
import { analyzeJavaScriptFixture } from "../../support/javascriptApplicationScope.js";

it("retains exact factory bytes and relocation while exposing unresolved chunk alignment", async () => {
  const root = await createTestTempDirectory("rea-version-relocation-");
  const bundle =
    "globalThis.webpackChunkApp.push([[1], {11(module,exports){exports.value=11;},22(module,exports){exports.value=22;}}]);";
  const versions = [];
  for (const side of [1, 2]) {
    const application = join(root, String(side));
    await mkdir(application);
    await writeFile(
      join(application, "main.js"),
      `${side === 1 ? "" : "/* earlier bundle edit */\n"}${bundle}`,
    );
    versions.push(await analyzeJavaScriptFixture(application));
  }
  const [left, right] = versions;
  if (left === undefined || right === undefined)
    throw new Error("Missing analyzed versions");
  const analyses = versions.map((value) =>
    javascriptApplicationAnalysisResultSchema.parse(value.normalized_result),
  );
  const modules = analyses.map((value) =>
    value.graph.nodes.filter(
      (node) =>
        node.kind === "javascript-module" &&
        node.observations.some(
          ({ properties }) => properties.module_key !== undefined,
        ),
    ),
  );
  expect(modules[0]).toHaveLength(2);
  expect(modules[1]).toHaveLength(2);
  const result = compareApplicationVersions({
    left,
    right,
  });
  expect(result.coverage.status).toBe("complete-within-inputs");
  const moduleItems = result.items.filter((item) =>
    modules[0]?.some((node) => node.node_id === item.left_node_id),
  );
  expect(moduleItems).toHaveLength(2);
  for (const item of moduleItems) {
    expect(item).toMatchObject({
      status: "unknown",
      dimensions: ["location"],
      match: { basis: "exact-module-source-digest" },
    });
    expect(item.limitations.join(" ")).toMatch(
      /relationship.*identity.*unresolved/iu,
    );
    const a = modules[0]?.find((node) => node.node_id === item.left_node_id),
      b = modules[1]?.find((node) => node.node_id === item.right_node_id);
    expect(typeof a?.observations[0]?.properties.source_sha256).toBe("string");
    expect(a?.observations[0]?.properties.source_sha256).toBe(
      b?.observations[0]?.properties.source_sha256,
    );
    expect(a?.observations[0]?.evidence.location).not.toEqual(
      b?.observations[0]?.evidence.location,
    );
    expect(
      result.graph.nodes.find((node) => node.node_id === item.left_node_id),
    ).toEqual(a);
    expect(
      result.graph.nodes.find((node) => node.node_id === item.right_node_id),
    ).toEqual(b);
  }
  expect(result.summary.unknown).toBeGreaterThanOrEqual(2);
  expect(
    result.items.find((item) => item.node_kind === "javascript-asset"),
  ).toMatchObject({
    status: "changed",
    dimensions: expect.arrayContaining(["content"]),
  });
});

it("preserves ambiguous imported factory identity through public version comparison", async () => {
  const root = await createTestTempDirectory("rea-version-ambiguous-import-");
  const bundle =
    "globalThis.webpackChunkApp.push([[1], {11:function(module,exports,__webpack_require__){exports.value=__webpack_require__(22).value;},22:function(module,exports){exports.value=1;},33:function(module,exports){exports.value=1;}}]);";
  const versions = [];
  for (const side of [1, 2]) {
    const application = join(root, String(side));
    await mkdir(application);
    await writeFile(
      join(application, "main.js"),
      `${side === 1 ? "" : "/* shifted */\n"}${bundle}`,
    );
    versions.push(await analyzeJavaScriptFixture(application));
  }
  const [left, right] = versions;
  if (left === undefined || right === undefined)
    throw new Error("Missing versions");
  const analyses = versions.map((e) =>
    javascriptApplicationAnalysisResultSchema.parse(e.normalized_result),
  );
  const main = analyses[0]?.graph.nodes.find(
    (n) =>
      n.kind === "javascript-module" &&
      n.observations.some((o) => o.properties.module_key === "11"),
  );
  const peer = analyses[0]?.graph.nodes.find(
    (n) =>
      n.kind === "javascript-module" &&
      n.observations.some((o) => o.properties.module_key === "22"),
  );
  if (main === undefined || peer === undefined)
    throw new Error("Missing fixture factories");
  expect(analyses[0]?.graph.edges).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        source_node_id: main.node_id,
        target_node_id: peer.node_id,
        relation: "imports",
      }),
    ]),
  );
  const result = compareApplicationVersions({
    left,
    right,
  });
  const item = result.items.find((i) => i.left_node_id === main.node_id),
    target = result.items.find((i) => i.left_node_id === peer.node_id);
  expect(result.coverage.status).toBe("complete-within-inputs");
  expect(item).toMatchObject({
    status: "unknown",
    match: { basis: "exact-module-source-digest", confidence: "exact" },
  });
  expect(item?.limitations.join(" ")).toMatch(
    /relationship.*identity.*unresolved/iu,
  );
  expect(target?.match).toMatchObject({ status: "ambiguous" });
  expect(target?.match.candidate_right_node_ids).toHaveLength(2);
});
