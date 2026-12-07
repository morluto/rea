import { createHash } from "node:crypto";
import { access, mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";
import { createTestTempDirectory } from "../../tests/fixtures/temporaryDirectory.js";
import { createAnalysisProfile } from "../domain/analysisProfile.js";
import {
  snapshotBinding,
  snapshotBindingMismatch,
  snapshotTarget,
} from "../domain/analysisSnapshot.js";
import { ANALYSIS_SNAPSHOT_TARGET } from "../domain/analysisSnapshot.fixture.js";
import { jsonValueSchema } from "../domain/jsonValue.js";
import { ArtifactResourceScope } from "../resources/index.js";
import {
  GhidraCheckpoint,
  resolveGhidraCheckpoint,
} from "./GhidraCheckpoint.js";
import * as progress from "./GhidraProgress.js";
import { ghidraHeadlessArguments } from "./GhidraLauncher.js";

const sha = (bytes: string) => createHash("sha256").update(bytes).digest("hex");

it.skipIf(process.platform === "win32")(
  "replays snapshots after restoring an intact queue and publishing its first completed Program",
  async () => {
    const root = await createTestTempDirectory("rea-queue-checkpoint-");
    const profile = createAnalysisProfile(
      { id: "ghidra", name: "Ghidra", version: "12.4" },
      {},
    );
    const resources = new ArtifactResourceScope();
    const options = { queueBuild: sha("Ghidra build") };
    const target = ANALYSIS_SNAPSHOT_TARGET;
    const select = () =>
      resolveGhidraCheckpoint(
        root,
        target.sha256,
        profile,
        resources,
        undefined,
        options,
      );
    const bind = (selection: Awaited<ReturnType<typeof select>>) =>
      createAnalysisProfile(profile.provider, {
        owned_checkpoint: jsonValueSchema.parse(selection),
      });
    const initial = await select();
    const legacy = await resolveGhidraCheckpoint(
      root,
      target.sha256,
      profile,
      resources,
    );
    expect(initial.directory).not.toBe(legacy.directory);
    const writer = new GhidraCheckpoint(initial, resources);
    try {
      expect(await writer.admit("first")).toBeUndefined();
      const attempt = await writer.beginQueueAttempt("first");
      for (const [time, queue] of [
        ["1000000000000", "original queue"],
        ["1000000000001", "corrupt queue"],
        ["1000000000002", "oversized checksum"],
        ["1000000000003", "invalid queue file"],
      ] as const) {
        const generation = join(
          attempt!.snapshots,
          "checkpoint-" + time + "-00000000-0000-0000-0000-000000000000",
        );
        await mkdir(generation);
        await writeFile(join(generation, "target.bin.gzf"), "packed");
        if (queue === "invalid queue file")
          await mkdir(join(generation, "queue.gz"));
        else await writeFile(join(generation, "queue.gz"), queue);
        await writeFile(
          join(generation, "sha256"),
          queue === "oversized checksum"
            ? "x".repeat(257)
            : sha("packed") + "\n" + sha("original queue") + "\n",
        );
      }
    } finally {
      await writer.close();
    }
    const resolved = await select();
    const snapshot = {
      target: snapshotTarget(target),
      binding: snapshotBinding(bind(resolved)),
    };
    const reader = new GhidraCheckpoint(resolved, resources);
    try {
      expect(await reader.admit("retry")).toMatchObject({
        sha256: sha("packed"),
        queue: {
          sha256: sha("original queue"),
          path: expect.stringContaining("1000000000000"),
        },
      });
      const attempt = await reader.beginQueueAttempt("retry");
      const completed = join(root, "completed.gzf");
      await writeFile(completed, "completed");
      await reader.publish(completed);

      expect(
        snapshotBindingMismatch(snapshot, target, bind(await select())),
      ).toBeUndefined();
      expect(resolved.state).toEqual(initial.state);
      const restoredQueue = {
        kind: "interrupted",
        sha256: sha("packed"),
        queue_sha256: sha("original queue"),
      };
      expect(reader.observation).toMatchObject({
        state: initial.state,
        restore_provenance: restoredQueue,
        source: { kind: "initial-analysis", sha256: sha("completed") },
      });
      expect(
        JSON.parse(await readFile(join(attempt!.directory, "run.json"), "utf8"))
          .source,
      ).toEqual(restoredQueue);

      const edited = join(root, "edited.gzf");
      await writeFile(edited, "edited");
      await reader.publish(edited);
      expect(
        snapshotBindingMismatch(snapshot, target, bind(await select())),
      ).toMatchObject({ profile_digest: expect.anything() });
    } finally {
      await reader.close();
    }
  },
);

it("asks Ghidra to analyze a restored queue and preserves packed-only restore semantics", () => {
  const opts = {
    platform: "linux" as const,
    projectRoot: "/tmp/project",
    targetPath: "/tmp/target",
    packedProgramPath: "/tmp/packed.gzf",
    bridgeScriptPath: "/tmp/ReaGhidraBridge.java",
    descriptorPath: "/tmp/session.json",
    ghidraLogPath: "/tmp/ghidra.log",
    scriptLogPath: "/tmp/script.log",
  };
  const resumed = ghidraHeadlessArguments({
    ...opts,
    restoringAnalysisQueue: true,
  });
  expect(resumed).not.toContain("-noanalysis");
  expect(resumed).toContain("/tmp/ReaGhidraNoReturnFix.java");
  const completed = ghidraHeadlessArguments(opts);
  expect(completed).toContain("-noanalysis");
  expect(completed).not.toContain("/tmp/ReaGhidraNoReturnFix.java");
});

it("reports real phase counts without interpreting heartbeats as forward progress", () => {
  expect(
    progress.parseGhidraProgress(
      "2026-12-05 10:01:02 INFO  (AnalysisProgressMonitor) Import a active for 30s, thread=RUNNABLE, sampled at X, Fixing up chained pointers..., phase 338109/2213324 (15.3%), phase ETA 107.5s, last counter change 0.0s ago",
    ),
  ).toMatchObject({
    phase: "ghidra_import",
    completed: 338109,
    total: 2213324,
  });
  expect(
    progress.parseGhidraProgress(
      "2026-12-05 10:01:02 INFO  (AnalysisProgressMonitor) Call Fixup active for 30s, phase progress unknown",
    ),
  ).toMatchObject({ phase: "ghidra_analysis", completed: 0, total: null });
  expect(
    progress.parseGhidraProgress("INFO  Loaded unrelated library"),
  ).toBeUndefined();
});

it("requires the installed protocol and binds generation identity to installed analyzers, extensions and processor data", async () => {
  const { resolveGhidraQueueBuild } = await import("./GhidraQueueBuild.js");
  const root = await createTestTempDirectory("rea-queue-build-");
  const resources = new ArtifactResourceScope();
  const paths = [
    "Ghidra/Framework/Generic/lib/Generic.jar",
    "Ghidra/Features/Base/lib/Base.jar",
    "Ghidra/Features/Decompiler/lib/Decompiler.jar",
    "Ghidra/Features/Objective-C/lib/Objective-C.jar",
    "Ghidra/Features/Swift/lib/Swift.jar",
    "Ghidra/Extensions/Example/lib/Example.jar",
    "Ghidra/Processors/ARM/data/languages/ARM.pspec",
    "Ghidra/Processors/ARM/data/languages/ARM.sla",
  ];
  await expect(resolveGhidraQueueBuild(root, resources)).rejects.toThrow(
    /protocol 1/u,
  );
  await mkdir(join(root, "support/checkpoint"), { recursive: true });
  await writeFile(
    join(root, "support/checkpoint/capabilities.json"),
    '{"queue_checkpoint_protocol":1}',
  );
  for (const file of paths) {
    await mkdir(join(root, file, ".."), { recursive: true });
    await writeFile(join(root, file), file);
  }
  await expect(
    resolveGhidraQueueBuild(
      root,
      resources,
      AbortSignal.abort("stop queue admission"),
    ),
  ).rejects.toMatchObject({
    _tag: "AnalysisCancelledError",
    cause: "stop queue admission",
  });
  const old = await resolveGhidraQueueBuild(root, resources);
  await writeFile(
    join(root, "Ghidra/Processors/ARM/data/languages/ARM.sla.lock"),
    "",
  );
  expect(await resolveGhidraQueueBuild(root, resources)).toBe(old);
  for (const file of paths.slice(3)) {
    await writeFile(join(root, file), "changed only " + file);
    expect(await resolveGhidraQueueBuild(root, resources)).not.toBe(old);
    await writeFile(join(root, file), file);
    expect(await resolveGhidraQueueBuild(root, resources)).toBe(old);
  }
});

it.each([
  ["fresh_analysis", undefined],
  [
    "completed_cache",
    { path: "/checkpoint/program.gzf", sha256: sha("packed") },
  ],
  [
    "pending_queue",
    {
      path: "/checkpoint/program.gzf",
      sha256: sha("packed"),
      queue: { path: "/checkpoint/queue.gz", sha256: sha("queue") },
    },
  ],
] as const)(
  "reports readiness and preserves %s provenance for a fast startup",
  async (kind, source) => {
    const updates: unknown[] = [];
    const reporter = {
      report: async (update: unknown) => {
        updates.push(update);
      },
    };
    await progress.reportGhidraQueueBoundary(reporter, "run", "starting");
    await progress.reportGhidraQueueBoundary(reporter, "run", "ready", source);
    expect(updates).toEqual([
      expect.objectContaining({
        phase: "ghidra_startup",
        runId: "run",
        total: null,
      }),
      expect.objectContaining({
        phase: "ghidra_ready",
        terminal: true,
        runId: "run",
        completed: 1,
        total: 1,
        checkpointSource: kind,
        ...(source === undefined ? {} : { checkpointSha256: source.sha256 }),
      }),
    ]);
  },
);

it.skipIf(process.platform === "win32")(
  "allocates a durable warm-cache attempt without a writable scheduler queue",
  async () => {
    const root = await createTestTempDirectory("rea-queue-cache-");
    const profile = createAnalysisProfile(
      { id: "ghidra", name: "Ghidra", version: "12.4" },
      {},
    );
    const resources = new ArtifactResourceScope();
    const options = { queueBuild: sha("Ghidra build") };
    const target = sha("target");
    const initial = await resolveGhidraCheckpoint(
      root,
      target,
      profile,
      resources,
      undefined,
      options,
    );
    const writer = new GhidraCheckpoint(initial, resources);
    const packed = join(root, "completed.gzf");
    await writeFile(packed, "completed");
    try {
      await writer.admit("first");
      await writer.publish(packed);
    } finally {
      await writer.close();
    }
    const selected = await resolveGhidraCheckpoint(
      root,
      target,
      profile,
      resources,
      undefined,
      options,
    );
    const reader = new GhidraCheckpoint(selected, resources);
    try {
      expect(await reader.admit("warm")).toMatchObject({
        sha256: sha("completed"),
      });
      const attempt = await reader.beginQueueAttempt("warm");
      expect(attempt).toBeDefined();
      if (attempt === undefined) return;
      expect(
        JSON.parse(await readFile(join(attempt.directory, "run.json"), "utf8")),
      ).toMatchObject({ run_id: "warm" });
      await expect(access(attempt.snapshots)).rejects.toMatchObject({
        code: "ENOENT",
      });
    } finally {
      await reader.close();
    }
  },
);

it("correlates an unknown-work startup heartbeat only when a queue run ID is available", () => {
  const legacy = progress.ghidraStartupHeartbeat(2);
  expect(legacy).not.toHaveProperty("runId");
  expect(legacy).toMatchObject({
    phase: "ghidra_startup",
    completed: 0,
    total: null,
  });
  expect(progress.ghidraStartupHeartbeat(2, "queue-run")).toEqual({
    ...legacy,
    runId: "queue-run",
  });
});
