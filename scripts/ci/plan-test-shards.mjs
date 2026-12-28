import { appendFileSync } from "node:fs";
import { relative } from "node:path";

import { createVitest } from "vitest/node";

import { compareTestDiscovery } from "../lib/test-discovery.mjs";
import {
  BUILT_TEST_PROJECTS,
  LINUX_X64_BUILT_TEST_FILES,
  projectForTest,
} from "../lib/test-projects.mjs";
import { gitRepository } from "./git-repository.mjs";
import {
  isCheckoutTest,
  planFastBuiltShard,
  testShards,
  workflowCheckoutTests,
} from "./test-selection.mjs";

export async function planTestShardInputs(vitest) {
  const root = vitest.config.root;
  const repository = gitRepository(root);
  const tests = repository
    .listFiles("HEAD", ["src", "tests"])
    .filter((path) => path.endsWith(".test.ts"));
  if (!tests.every(isCheckoutTest) || !repository.regularFilesAtHead(tests))
    return;
  const pathOf = (spec) => relative(root, spec.moduleId).replaceAll("\\", "/");
  const onArm = (path) => !LINUX_X64_BUILT_TEST_FILES.includes(path);
  const expected = tests.filter(
    (path) => projectForTest(path).group === "built" && onArm(path),
  );
  const specs = (await vitest.globTestSpecifications()).filter((spec) =>
    onArm(pathOf(spec)),
  );
  const ids = testShards("fast", { mode: "full" }).filter(
    (id) => planFastBuiltShard(id).architecture === "arm64",
  );
  const sequencer = new vitest.config.sequence.sequencer(vitest);
  const shards = await sequencer.planShards(specs, ids.length);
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
  const inputs = {};
  for (const [index, shard] of shards.entries()) {
    const files = shard.map(pathOf);
    const additional = workflowCheckoutTests(files, () => tests);
    inputs[ids[index]] = {
      files: files.join("\n"),
      inputs: additional.filter((path) => !files.includes(path)).join("\n"),
    };
  }
  const encoded = JSON.stringify(inputs);
  if (Buffer.byteLength(encoded, "utf16le") <= 1024 * 1024) return encoded;
}

if (import.meta.main) {
  const vitest = await createVitest({
    watch: false,
    project: BUILT_TEST_PROJECTS.map(({ name }) => name),
  });
  try {
    const inputs = await planTestShardInputs(vitest);
    if (inputs)
      appendFileSync(process.env.GITHUB_OUTPUT, "inputs=" + inputs + "\n");
  } finally {
    await vitest.close();
  }
}
