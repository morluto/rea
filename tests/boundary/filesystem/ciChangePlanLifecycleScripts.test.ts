import { expect, it } from "vitest";
import { planChanges } from "../../../scripts/ci/change-plan.mjs";

const base = "a".repeat(40);
const head = "b".repeat(40);

const classifyScript = (name: string, before: string, after: string) =>
  planChanges(
    { event: "pull_request", full: false, skipFull: false, base, head },
    {
      mergeBase: () => base,
      isAncestor: () => true,
      changedFiles: () => ["package.json"],
      listFiles: () => [],
      readFiles: () => new Map(),
      readFile: (revision) =>
        JSON.stringify({
          name: "fixture",
          scripts: { [name]: revision === base ? before : after },
        }),
    },
  );

it.each(["pretest:boundary", "posttest:boundary", "pretest:mcp"])(
  "treats a changed %s lifecycle hook like its test script",
  (name) => {
    const plan = classifyScript(
      name,
      "npm run test:prepare",
      "npm run test:prepare -- --workers=2",
    );
    expect(plan).toMatchObject({ code: true, runtime: false });
    expect(plan.reasons).toEqual([]);
  },
);

it.each([
  "pretest",
  "posttest",
  "precheck",
  "postcheck",
  "prelint",
  "postlint",
  "preformat",
  "postformat",
  "preknip",
  "postknip",
  "prejscpd",
  "postjscpd",
])("treats a changed bare %s hook like its target script", (name) => {
  const plan = classifyScript(name, "node old-hook.mjs", "node new-hook.mjs");
  expect(plan).toMatchObject({ code: true, runtime: false });
  expect(plan.reasons).toEqual([]);
});

it.each(["jscpd:details", "prejscpd:details", "postjscpd:details"])(
  "selects code checks without the runtime matrix for %s",
  (name) => {
    const plan = classifyScript(
      name,
      "jscpd src/ tests/ --no-tips",
      "jscpd src/ tests/ --no-tips --verbose",
    );
    expect(plan).toMatchObject({ code: true, runtime: false });
    expect(plan.reasons).toEqual([]);
  },
);

it.each([
  "jscpd:details:unknown",
  "prejscpd:unknown",
  "postjscpd:unknown",
  "prebuild:termux:unknown",
  "postcompile:termux:run",
])("keeps the runtime fallback for an unknown script %s", (name) => {
  const plan = classifyScript(name, "node old-hook.mjs", "node new-hook.mjs");
  expect(plan).toMatchObject({ code: true, runtime: true });
  expect(plan.reasons).toContain(`Shared or unknown package script: ${name}`);
});

it("keeps routing a test lifecycle hook that selects its own lane", () => {
  expect(
    classifyScript("pretest:python", "python -m pytest", "python -m pytest -q"),
  ).toMatchObject({ code: true, python: true, runtime: false });
});

it.each([
  "precompile:termux",
  "postcompile:termux",
  "prebuild:termux",
  "postbuild:termux",
  "prebuild:termux:run",
  "postbuild:termux:run",
])("keeps %s with the Android build workflow", (name) => {
  const plan = classifyScript(name, "node old-hook.mjs", "node new-hook.mjs");
  expect(plan).toMatchObject({ code: true, workflows: true, runtime: false });
  expect(plan.reasons).toContain(
    `Android build script changed; real Android verification remains manual: ${name}`,
  );
});
