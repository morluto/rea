import { LINUX_X64_BUILT_TEST_FILES } from "../lib/test-projects.mjs";

export const SELECTION_CAP = 400;
export const MAX_SHARDS = 8;
export const TEST_SUFFIX = ".test.ts";
export const isTest = (path) => path.endsWith(TEST_SUFFIX);

export function parseTestSelection(value) {
  const plan = typeof value === "string" ? JSON.parse(value) : value;
  const files = plan?.files;
  const valid =
    plan?.version === 3 &&
    typeof plan.reason === "string" &&
    (plan.mode === "full"
      ? files === undefined && plan.shards === undefined
      : plan.mode === "selected" &&
        Array.isArray(files) &&
        files.length > 0 &&
        files.length <= SELECTION_CAP &&
        new Set(files).size === files.length &&
        files.every(
          (path) =>
            typeof path === "string" &&
            isTest(path) &&
            /^(src|tests)\//u.test(path) &&
            !path.split("/").some((part) => ["", ".", ".."].includes(part)),
        ) &&
        Number.isInteger(plan.shards) &&
        plan.shards >= 1 &&
        plan.shards <= Math.min(MAX_SHARDS, files.length));
  if (!valid) throw new Error("Invalid portable test selection plan");
  return plan;
}

export function linuxX64TestShards(tier, plan) {
  if (tier !== "fast") return [];
  const shards = testShards(tier, plan);
  if (plan.mode === "full") return shards.slice(-1);
  return plan.files.some((path) => LINUX_X64_BUILT_TEST_FILES.includes(path))
    ? shards
    : [];
}

export function planFastBuiltShard(shard) {
  const selection = { mode: "full" };
  const shards = testShards("fast", selection);
  const index = shards.indexOf(shard);
  if (index < 0) throw new Error(`Invalid fast built shard: ${shard ?? ""}`);
  if (linuxX64TestShards("fast", selection).includes(shard))
    return { architecture: "x64" };
  return { architecture: "arm64", shard: `${index + 1}/${shards.length - 1}` };
}

const shardsOf = (count) =>
  Array.from({ length: count }, (_, index) => `${index + 1}/${count}`);

export function testShards(tier, plan) {
  if (plan.mode === "selected") return shardsOf(plan.shards);
  return shardsOf(tier === "fast" ? 10 : 12);
}
