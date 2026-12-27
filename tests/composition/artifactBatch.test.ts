import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";
import { createDeferred } from "../fixtures/deferred.js";
import { createTestTempDirectory } from "../fixtures/temporaryDirectory.js";
import { createSingleEntryZip } from "../fixtures/zipNames.js";
import { createDirectAnalysis } from "../../src/composition/directAnalysis.js";
import { directFailureProjection } from "../../src/cli/directAnalysisFailure.js";
import {
  artifactBatchConcurrencySchema,
  artifactBatchManifestSchema,
} from "../../src/domain/artifactBatchManifest.js";
import { err } from "../../src/domain/result.js";
import { runArtifactBatch } from "../../src/application/artifacts/ArtifactBatch.js";

it("bounds independent inspections and keeps the manifest order across faster failures", async () => {
  const root = await createTestTempDirectory("rea-artifact-batch-");
  const archive = join(root, "valid.zip");
  const missing = join(root, "missing.zip");
  const invalid = join(root, "invalid.zip");
  await writeFile(archive, await createSingleEntryZip("member.txt"));
  await writeFile(invalid, "not an archive");
  const items = [
    { id: "slow", path: archive },
    { id: "missing", path: missing },
    { id: "invalid", path: invalid },
  ];
  const analysis = createDirectAnalysis({});
  const gate = createDeferred<void>();
  const finished: string[] = [];
  let active = 0;
  let peak = 0;
  const report = await runArtifactBatch(
    artifactBatchManifestSchema.parse({ items }),
    artifactBatchConcurrencySchema.parse(2),
    new AbortController().signal,
    async (path, parameters, signal, selection) => {
      peak = Math.max(peak, ++active);
      try {
        if (path === archive) await gate.promise;
        const result = await analysis.runProviderAnalysis(
          path,
          "inspect_artifact",
          parameters,
          undefined,
          signal,
          selection,
        );
        return result.ok ? result : err(directFailureProjection(result));
      } finally {
        active--;
        finished.push(path);
        if (path === invalid) gate.resolve();
      }
    },
  );
  expect(peak).toBe(2);
  expect(active).toBe(0);
  expect(finished).toEqual([missing, invalid, archive]);
  expect(report).toMatchObject({
    summary: { total: 3, succeeded: 1, failed: 2 },
    items: [
      { ...items[0], status: "ok", result: { operation: "inspect_artifact" } },
      {
        ...items[1],
        status: "error",
        error: { code: "target_unavailable", category: "unavailable" },
      },
      {
        ...items[2],
        status: "error",
        error: { category: "unsupported_target" },
      },
    ],
  });
});

it("reports rejected and cancelled inspections without dispatching pending items", async () => {
  const controller = new AbortController();
  const paths: string[] = [];
  const report = await runArtifactBatch(
    artifactBatchManifestSchema.parse({
      items: ["a", "b", "c"].map((path) => ({ id: path, path })),
    }),
    artifactBatchConcurrencySchema.parse(1),
    controller.signal,
    async (path) => {
      paths.push(path);
      if (path === "b") controller.abort();
      throw new Error("reader failed");
    },
  );
  expect(paths).toEqual(["a", "b"]);
  expect(report.summary).toEqual({ total: 3, succeeded: 0, failed: 3 });
  expect(report.items[2]).toMatchObject({
    id: "c",
    status: "error",
    error: { code: "cancelled" },
  });
});
