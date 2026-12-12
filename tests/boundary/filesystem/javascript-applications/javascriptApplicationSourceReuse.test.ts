import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";

import { analyzeJavaScriptApplication } from "../../../../src/application/javascript/JavaScriptApplicationService.js";
import { javascriptSourceAnalysis } from "../../../../src/composition/javascriptSourceAnalysis.js";
import { JavaScriptAnalysisWorker } from "../../../../src/javascript/analysis/JavaScriptAnalysisWorker.js";
import { ArtifactResourceScope } from "../../../../src/resources/index.js";
import { createTestTempDirectory } from "../../../fixtures/temporaryDirectory.js";

describe("JavaScript application per-source reuse across calls", () => {
  it("reuses disk-cached per-source analyses across narrowed and widened calls with identical evidence_id", async () => {
    const root = await createTestTempDirectory("rea-js-app-source-reuse-");
    await writeFile(
      join(root, "package.json"),
      JSON.stringify({
        name: "reuse-fixture",
        version: "1.0.0",
        main: "a.mjs",
        type: "module",
      }),
    );
    await writeFile(
      join(root, "a.mjs"),
      'import { helper } from "./b.mjs"; export function run(x) { return helper(x); }\n',
    );
    await writeFile(
      join(root, "b.mjs"),
      "export function helper(v) { return JSON.parse(String(v)); }\n",
    );

    const scope = new ArtifactResourceScope();
    const analyzeSpy = vi.spyOn(JavaScriptAnalysisWorker.prototype, "analyze");
    try {
      const coldFull = await analyzeJavaScriptApplication(
        { input_path: root, max_heap_mb: 256 },
        scope,
        { sourceAnalysis: javascriptSourceAnalysis },
      );
      if (!coldFull.ok) throw coldFull.error;
      const coldCalls = analyzeSpy.mock.calls.length;
      expect(coldCalls).toBeGreaterThanOrEqual(2);
      analyzeSpy.mockClear();

      const warmNarrow = await analyzeJavaScriptApplication(
        { input_path: root, source_paths: ["a.mjs"], max_heap_mb: 256 },
        scope,
        { sourceAnalysis: javascriptSourceAnalysis },
      );
      if (!warmNarrow.ok) throw warmNarrow.error;
      expect(analyzeSpy).not.toHaveBeenCalled();

      const warmFull = await analyzeJavaScriptApplication(
        { input_path: root, max_heap_mb: 256 },
        scope,
        { sourceAnalysis: javascriptSourceAnalysis },
      );
      if (!warmFull.ok) throw warmFull.error;
      expect(analyzeSpy).not.toHaveBeenCalled();
      expect(warmFull.value.evidence_id).toBe(coldFull.value.evidence_id);
    } finally {
      analyzeSpy.mockRestore();
      await scope.close();
    }
  });
});
