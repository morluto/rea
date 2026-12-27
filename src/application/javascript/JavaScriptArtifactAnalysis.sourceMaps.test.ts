import { expect, it } from "vitest";

import { analyzeArtifactFiles } from "../../../tests/fixtures/javascriptArtifactAnalysis.js";
import { inventorySource } from "../../../tests/fixtures/javascriptWorkerSource.js";

it("retains resolved source declarations, Unicode spelling and null source positions", async () => {
  const sourceMapText = JSON.stringify({
    version: 3,
    file: "main.js",
    sourceRoot: "../src/",
    sources: ["cafe\u0301.ts", null, "other.ts"],
    sourcesContent: ["export const value = 1;", null, "export {};"],
    names: [],
    mappings: "",
  });
  const { analysis } = await analyzeArtifactFiles({
    files: [
      {
        ...inventorySource("dist/main.js.map"),
        bytes: Buffer.byteLength(sourceMapText),
        kind: "source-map",
        text: { included: true, value: sourceMapText },
      },
    ],
    unavailable_relevant_files: [],
    containers: [],
    text_bytes_read: Buffer.byteLength(sourceMapText),
    invalid_utf8_files: 0,
  });
  expect(analysis.source_maps[0]?.sources).toMatchObject([
    {
      source_index: 0,
      reference: {
        source_name: "cafe\u0301.ts",
        source_root: "../src/",
        map_path: "dist/main.js.map",
        resolution: { kind: "artifact-relative", path: "src/cafe\u0301.ts" },
      },
    },
    { source_index: 1, reference: null, content: null },
    {
      source_index: 2,
      reference: {
        resolution: { kind: "artifact-relative", path: "src/other.ts" },
      },
    },
  ]);
});
