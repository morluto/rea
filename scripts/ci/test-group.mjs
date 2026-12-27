import { spawn } from "node:child_process";
import { resolve } from "node:path";

import {
  BUILT_TEST_PROJECTS,
  LINUX_X64_BUILT_TEST_FILES,
  SOURCE_TEST_PROJECTS,
} from "../lib/test-projects.mjs";
import {
  parseTestSelection,
  planFastBuiltShard,
  testShards,
} from "./test-selection.mjs";

const [group, ...arguments_] = process.argv.slice(2);
if (
  arguments_.some((argument) => /^--(?:project|exclude)(?:=|$)/u.test(argument))
)
  throw new Error("Test groups cannot override their project inventory");
// Only the outer built runner owns the job deadline. A test can itself
// launch another group, which must not install a competing deadline.
const deadline =
  group === "built" || group === "fast-built"
    ? process.env.REA_SHARD_DEADLINE_SECONDS
    : undefined;
delete process.env.REA_SHARD_DEADLINE_SECONDS;
let runner;
let environment = process.env;
if (group === "selected" || group === "windows-selected") {
  const [shard, ...rest] = arguments_;
  const plan = parseTestSelection(process.env.CI_TEST_SELECTION ?? "");
  const validShard =
    plan.mode === "selected"
      ? testShards("fast", plan).includes(shard)
      : group === "windows-selected" && shard === "1/1";
  if (!validShard)
    throw new Error(`No selected test group ${shard ?? ""} in this plan`);
  if (rest.some((argument) => /^--shard(?:=|$)/u.test(argument)))
    throw new Error("Selected test groups are already sharded");
  runner = [
    resolve("scripts/run-exact-tests.mjs"),
    plan.mode === "full" ? "ci-windows-gated" : "ci-selected",
    `--shard=${shard}`,
    ...rest,
    ...(plan.mode === "selected" ? plan.files : []),
  ];
  environment = {
    ...process.env,
    VITEST_BLOB_LABEL: `selected-${shard.split("/")[0]}`,
  };
} else if (group === "focused-selected") {
  const plan = parseTestSelection(process.env.CI_TEST_SELECTION ?? "");
  if (plan.mode !== "selected" || arguments_.length !== 0)
    throw new Error(
      "Focused tests require a selected inventory and no arguments",
    );
  runner = [
    resolve("scripts/run-development-tests.mjs"),
    "focused",
    ...plan.files,
  ];
} else if (group === "fast-built") {
  const [shard, ...rest] = arguments_;
  if (rest.some((argument) => /^--shard(?:=|$)/u.test(argument)))
    throw new Error("Fast built test groups are already sharded");
  const plan = planFastBuiltShard(shard);
  if (process.platform !== "linux" || process.arch !== plan.architecture)
    throw new Error(
      `Fast built shard ${shard} requires Linux ${plan.architecture}`,
    );
  runner = [
    resolve("scripts/run-exact-tests.mjs"),
    ...(plan.architecture === "x64"
      ? ["ci-selected", ...rest, ...LINUX_X64_BUILT_TEST_FILES]
      : [
          "ci-fast-built",
          ...BUILT_TEST_PROJECTS.flatMap(({ name }) => ["--project", name]),
          `--shard=${plan.shard}`,
          ...rest,
        ]),
  ];
} else {
  const projects = {
    source: SOURCE_TEST_PROJECTS,
    built: BUILT_TEST_PROJECTS,
  }[group];
  if (!projects)
    throw new Error(
      "Expected source, built, fast-built, selected, windows-selected or focused-selected tests",
    );
  runner = [
    resolve("node_modules/vitest/vitest.mjs"),
    "run",
    ...projects.flatMap(({ name }) => ["--project", name]),
    ...arguments_,
  ];
}
const remaining =
  deadline === undefined ? undefined : Number(deadline) * 1000 - Date.now();
if (
  remaining !== undefined &&
  (!Number.isSafeInteger(remaining) ||
    remaining <= 0 ||
    remaining > 2 ** 31 - 1)
)
  throw new Error(
    "Built shard deadline expired or outside the Node timer range",
  );
const child = spawn(
  process.execPath,
  [
    ...(process.platform === "win32"
      ? []
      : [resolve("scripts/run-exclusive.mjs"), "--unlocked", process.execPath]),
    ...runner,
  ],
  { stdio: "inherit", env: environment },
);
let shutdownSignal;
const stop = (signal) => {
  shutdownSignal ??= signal;
  child.kill(signal);
};
const timer =
  remaining === undefined
    ? undefined
    : setTimeout(() => {
        console.error(
          "[test-shard] Deadline reached, stopping built tests for cleanup",
        );
        stop("SIGTERM");
      }, remaining);
for (const signal of ["SIGINT", "SIGTERM"])
  process.on(signal, () => stop(signal));
child.once("error", (error) => {
  console.error(error.message);
  process.exitCode = 1;
});
child.once("close", (code) => {
  clearTimeout(timer);
  process.exitCode =
    shutdownSignal === "SIGINT"
      ? 130
      : shutdownSignal === "SIGTERM"
        ? 143
        : (code ?? 1);
});
