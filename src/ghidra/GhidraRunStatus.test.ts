import { chmod, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";
import { createTestTempDirectory } from "../../tests/fixtures/temporaryDirectory.js";

import * as status from "./GhidraRunStatus.js";
const sha256 = "a".repeat(64);

it.each([
  ["fresh_analysis", undefined],
  ["completed_cache", { sha256, path: "/verified/complete.gzf" }],
  [
    "pending_queue",
    {
      sha256,
      path: "/verified/partial.gzf",
      queue: {
        sha256: "b".repeat(64),
        path: "/verified/queue.gz",
      },
    },
  ],
] as const)(
  "durably publishes the latest measured phase and %s terminal provenance",
  async (kind, input) => {
    const directory = await createTestTempDirectory("rea-run-status-");
    const progress = new status.GhidraRunStatus(
      directory,
      "test-run",
      input,
      () => {},
    );
    await progress.start();
    expect(
      JSON.parse(await readFile(join(directory, "status.json"), "utf8")),
    ).toMatchObject({
      status: "starting",
      source: { kind },
      runId: "test-run",
    });
    await writeFile(
      join(directory, "ghidra.log"),
      "2026-12-05 11:39:39 INFO  (AnalysisProgressMonitor) Import sample active for 8s, Fixing up chained pointers..., phase 1209808/2213324 (54.7%), phase ETA 64.8s, last counter change 0.0s ago\n",
    );
    await progress.finish("ready", { completedProgramSha256: sha256 });
    expect(
      JSON.parse(await readFile(join(directory, "status.json"), "utf8")),
    ).toMatchObject({
      status: "ready",
      source: { kind },
      runId: "test-run",
      completedProgramSha256: sha256,
      progress: { phase: "ghidra_import", pending: 1003516, etaSeconds: 64.8 },
    });
  },
);

it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
  "keeps the prior receipt if terminal publication cannot write",
  async () => {
    const directory = await createTestTempDirectory("rea-status-locked-");
    const failures: unknown[] = [];
    const progress = new status.GhidraRunStatus(
      directory,
      "failure-run",
      undefined,
      (cause: unknown) => failures.push(cause),
    );
    await progress.start();
    const path = join(directory, "status.json");
    const first = await readFile(path, "utf8");
    await chmod(directory, 0o500);
    try {
      await expect(
        progress.finish("failed", { failureKind: "process" }),
      ).resolves.toBeUndefined();
      expect(await readFile(path, "utf8")).toBe(first);
      expect(failures.length).toBeGreaterThan(0);
    } finally {
      await chmod(directory, 0o700);
    }
  },
);
