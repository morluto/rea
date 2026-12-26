import { expect, it } from "vitest";
import { analyzeAndAdoptJavaScriptArtifactFiles } from "./JavaScriptArtifactAnalysis.js";
import { createJavaScriptSemanticGraphProjection } from "./JavaScriptSemanticGraphBuilder.js";
import { analyzeJavaScriptStaticSource } from "../../../tests/fixtures/javascriptStaticAnalysis.js";
import type {
  JavaScriptArtifactFile,
  JavaScriptUnanalyzedArtifactFile,
} from "../../domain/javascript/javascriptArtifactFiles.js";
import type { JavaScriptPackageType } from "../../domain/javascript/javascriptSourceParser.js";
import { ok } from "../../domain/result.js";
import { inventorySource } from "../../../tests/fixtures/javascriptWorkerSource.js";

const manifest = (path: string, type: string): JavaScriptArtifactFile => {
  const value = JSON.stringify({ type });
  return {
    ...inventorySource(path),
    kind: "package-json",
    bytes: Buffer.byteLength(value),
    text: { included: true, value },
  };
};

it.each(["complete", "unknown"] as const)(
  "keeps nearer package scope unknown when unavailable or unobserved (%s inventory)",
  async (status) => {
    const root = manifest("package.json", "module");
    const files = [
      root,
      inventorySource("main.js"),
      inventorySource("missing/main.js"),
      inventorySource("node_modules/dep/main.js"),
      inventorySource("nested/main.js"),
      manifest("nested/inner/package.json", "commonjs"),
      inventorySource("nested/inner/main.js"),
    ];
    const unavailable: JavaScriptUnanalyzedArtifactFile = {
      path: "nested/package.json",
      container_sha256: root.container_sha256,
      sha256: null,
      bytes: null,
      inventory_artifact_id: null,
      kind: "package-json",
      limitations: ["Inventoried package bytes are unavailable."],
    };
    const observed = new Map<string, JavaScriptPackageType | undefined>();
    const javascript = analyzeJavaScriptStaticSource("export const x = 1;");
    await analyzeAndAdoptJavaScriptArtifactFiles(
      {
        files,
        unavailable_relevant_files: [unavailable],
        containers: [],
        text_bytes_read: files.reduce((sum, file) => sum + file.bytes, 0),
        invalid_utf8_files: 0,
        unanalyzed_files: {
          coverage: { scope: "container-entries", status },
          get: () => undefined,
          hasDirectory: () => false,
        },
      },
      {
        analyze: async (...[file, , , , packageType]) => {
          observed.set(file.path, packageType);
          return ok({ javascript, module: null, projection: null });
        },
      },
      createJavaScriptSemanticGraphProjection(),
      async () => {},
    );
    expect(Object.fromEntries(observed)).toEqual({
      "main.js": "module",
      "missing/main.js": status === "complete" ? "module" : "unknown",
      "node_modules/dep/main.js": "unknown",
      "nested/main.js": "unknown",
      "nested/inner/main.js": "commonjs",
    });
  },
);
