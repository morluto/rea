import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import assert from "node:assert/strict";
import { toolContract } from "../../../dist/contracts/toolContracts.js";
import { assertJavaScriptApplicationInputPaths } from "../../lib/javascript-application-paths.mjs";

export const CLIENT_JAVASCRIPT_FIXTURE_SOURCE =
  'export function result() { return { clientCompatibility: "REA_CLIENT_FIXTURE", count: 7 }; }\n';

/** Write the ordinary JavaScript fixture at its Unicode test path. */
export async function createClientJavaScriptFixture(lab) {
  const target = join(lab, "fixture α测试");
  await mkdir(target);
  await writeFile(join(target, "app.js"), CLIENT_JAVASCRIPT_FIXTURE_SOURCE);
  return target;
}

/** Validate the same analyst result across native client transports. */
export const assertClientJavaScriptFixtureEvidence = async (
  value,
  inputPath,
  readContract = toolContract,
) => {
  const evidence = readContract(
    "analyze_javascript_application",
  ).outputSchema.parse(value);
  assert(
    Array.isArray(evidence.normalized_result.graph?.nodes),
    "Client must return the full application graph",
  );
  await assertJavaScriptApplicationInputPaths(evidence, inputPath);
  const shapes = evidence.normalized_result.graph.nodes
    .flatMap((node) => node.observations)
    .map((observation) => observation.properties)
    .filter(
      (properties) =>
        properties.semantic_role === "export-return-shapes" &&
        properties.exported_name === "result",
    );
  assert(shapes.length > 0, "Client must return the fixture's result export");
  assert(
    shapes.every((shape) => shape.return_shape_coverage?.projection_complete),
    "Every fixture result observation must have complete return-shape coverage",
  );
  for (const shape of shapes) {
    const fields = shape.static_return_shapes.flatMap((item) => item.fields);
    for (const [path, expected, label] of [
      ["/clientCompatibility", "REA_CLIENT_FIXTURE", "compatibility"],
      ["/count", 7, "count"],
    ]) {
      assert(
        fields.some(
          (field) =>
            field.path === path &&
            field.state === "literal" &&
            field.value === expected,
        ),
        "Client must return the fixture's " + label + " literal",
      );
    }
  }
  return { evidence, shapes };
};
