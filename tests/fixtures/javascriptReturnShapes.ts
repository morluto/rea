import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect } from "vitest";

import { javascriptApplicationAnalysisResultSchema } from "../../src/domain/javascript/javascriptApplicationAnalysis.js";
import { projectedExportReturnShapesSchema } from "../../src/domain/javascript/javascriptExportShapeComparisonSchemas.js";
import { analyzeJavaScriptFixture } from "../support/javascriptApplicationScope.js";
import { createTestTempDirectory } from "./temporaryDirectory.js";

export const exportedReturnFields = (value: unknown) => {
  const analysis = javascriptApplicationAnalysisResultSchema.parse(value);
  const projections = analysis.graph.nodes
    .flatMap(({ observations }) => observations)
    .filter(
      ({ properties }) => properties.semantic_role === "export-return-shapes",
    )
    .map(({ properties }) =>
      projectedExportReturnShapesSchema.parse(properties),
    );
  return (name: string) => {
    const projection = projections.find(
      ({ exported_name }) => exported_name === name,
    );
    if (projection === undefined) throw new Error(`Missing export ${name}`);
    expect(projection.return_shape_coverage).toMatchObject({
      status: "complete",
      projection_complete: true,
    });
    return projection.static_return_shapes.flatMap(({ fields }) => fields);
  };
};

export type JavaScriptReturnFields = ReturnType<typeof exportedReturnFields>;

export const verifyJavaScriptReturnShapes = async (
  source: string,
  check: (fields: JavaScriptReturnFields) => void,
  fileName = "app.js",
): Promise<void> => {
  const root = await createTestTempDirectory("rea-return-shapes-");
  await writeFile(join(root, fileName), source);
  const evidence = await analyzeJavaScriptFixture(root);
  check(exportedReturnFields(evidence.normalized_result));
};
