import { relative } from "node:path";

import { createVitest } from "vitest/node";

import { compareTestDiscovery } from "../lib/test-discovery.mjs";
import {
  BUILT_TEST_PROJECTS,
  LINUX_X64_BUILT_TEST_FILES,
  projectForTest,
} from "../lib/test-projects.mjs";
import { gitRepository } from "./git-repository.mjs";
import { historyDirectory, writeTestHistory } from "./test-history-file.mjs";
import {
  additionalCheckoutTests,
  builtPublicationCheckoutRules,
  isCheckoutTest,
  planFastBuiltShard,
  publicationCheckoutRules,
  testShards,
} from "./test-selection.mjs";

export async function planTestShardInputs(vitest, tier, historyOutput) {
  if (tier !== "fast" && tier !== "full") return;
  const sequencer = new vitest.config.sequence.sequencer(vitest);
  const durations = await sequencer.readHistory();
  if (!durations) return;
  if (historyOutput)
    await writeTestHistory(
      historyOutput,
      Array.from(durations, ([name, durationMs]) => ({ name, durationMs })),
    );
  const full = tier === "full";
  const root = vitest.config.root;
  const repository = gitRepository(root);
  const tests = repository
    .listFiles("HEAD", ["src", "tests"])
    .filter((path) => path.endsWith(".test.ts"));
  if (!tests.every(isCheckoutTest) || !repository.regularFilesAtHead(tests))
    return;
  const pathOf = (spec) => relative(root, spec.moduleId).replaceAll("\\", "/");
  const onArm = (path) => !LINUX_X64_BUILT_TEST_FILES.includes(path);
  const expected = full
    ? tests
    : tests.filter(
        (path) => projectForTest(path).group === "built" && onArm(path),
      );
  const discovered = await vitest.globTestSpecifications();
  const specs = full
    ? discovered
    : discovered.filter((spec) => onArm(pathOf(spec)));
  const ids = testShards(tier, { mode: "full" }).filter(
    (id) => full || planFastBuiltShard(id).architecture === "arm64",
  );
  const shards = sequencer.planShards(specs, ids.length, durations);
  if (
    !shards ||
    shards.length !== ids.length ||
    shards.some((group) => group.length < ids.length)
  )
    return;
  const report = compareTestDiscovery(
    expected,
    shards.flat().map(({ moduleId, project }) => ({
      file: moduleId,
      projectName: project.name,
    })),
    root,
  );
  if (
    report.missing.length ||
    report.unexpected.length ||
    report.duplicates.length ||
    report.wrongProjects.length
  )
    return;
  const inherited = full ? [] : builtPublicationCheckoutRules();
  const tracked = new Set(tests);
  const inputs = {};
  for (const [index, shard] of shards.entries()) {
    const files = shard.map(pathOf);
    const additional = await additionalCheckoutTests(files, () => tests);
    if (additional.some((path) => !tracked.has(path))) return;
    const rules = publicationCheckoutRules(
      (test) => files.includes(test),
      inherited,
    );
    inputs[ids[index]] = {
      files: files.join("\n"),
      inputs: [...additional, ...rules].join("\n"),
    };
  }
  const encoded = JSON.stringify(inputs);
  if (Buffer.byteLength(encoded, "utf16le") <= 1024 * 1024) return encoded;
}

if (import.meta.main) {
  const tier = process.env.CI_TIMING_TIER;
  const vitest = await createVitest({
    watch: false,
    ...(tier === "full"
      ? {}
      : { project: BUILT_TEST_PROJECTS.map(({ name }) => name) }),
  });
  try {
    const inputs = await planTestShardInputs(vitest, tier, historyDirectory);
    if (inputs) process.stdout.write("inputs=" + inputs + "\n");
  } finally {
    await vitest.close();
  }
}
