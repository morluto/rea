import { expect, it } from "vitest";

import { analyzeJavaScriptSemantics } from "./javascriptSemanticAnalysis.js";

const spawnsFor = (source: string) =>
  analyzeJavaScriptSemantics(
    `import { spawn, exec, execFile, fork } from "node:child_process"; ${source};`,
  ).childProcessSpawns;

it.each([
  ["a string args slot", `spawn("git", "status")`],
  ["a numeric args slot", `spawn("git", 1)`],
  ["a string options slot", `spawn("git", [], "pipe")`],
  ["a null options slot", `spawn("git", [], null)`],
  ["an array options slot", `spawn("git", [], [])`],
  ["a numeric options slot", `spawn("git", [], 5)`],
  ["a string execFile args slot", `execFile("git", "status")`],
  ["a string fork args slot", `fork("worker.js", "status")`],
  ["a string fork options slot", `fork("worker.js", [], "pipe")`],
  ["a BigInt options slot", `spawn("git", [], 0n)`],
  ["a negated-zero options slot", `spawn("git", [], -0)`],
  ["an overflowing numeric options slot", `spawn("git", [], 1e400)`],
  ["a negated numeric options slot", `spawn("git", [], -5)`],
  ["a BigInt args slot", `spawn("git", 0n)`],
] as const)("emits no child-process fact for %s", (_name, call) => {
  expect(spawnsFor(call)).toEqual([]);
});

it.each([
  ["an object options slot", `spawn("tool", [], { stdio: "pipe" })`],
  ["an omitted options slot", `spawn("tool", [], undefined)`],
  ["options in the second slot", `spawn("tool", { stdio: "pipe" })`],
  ["an unresolved options value", `spawn("tool", [], options)`],
  ["a void options slot", `spawn("tool", [], void 0)`],
  ["a void expression with an operand", `spawn("tool", [], void 5)`],
] as const)("keeps the spawn for %s", (_name, call) => {
  expect(spawnsFor(call)).toHaveLength(1);
});

it.each([
  ["fork with null options", `fork("worker.js", [], null)`],
  ["fork with a void options slot", `fork("worker.js", [], void 0)`],
  ["execFile with null options", `execFile("tool", [], null)`],
  ["execFile with a void options slot", `execFile("tool", [], void 0)`],
  ["exec with a string second argument", `exec("tool", "inherit")`],
] as const)("keeps %s", (_name, call) => {
  expect(spawnsFor(call)).toHaveLength(1);
});

it.each([
  ["a logical-not options slot", `spawn("tool", [], !0)`],
  ["a bitwise-not options slot", `spawn("tool", [], ~5)`],
  ["a unary-plus options slot", `spawn("tool", [], +5)`],
] as const)("emits no child-process fact for %s", (_name, call) => {
  expect(spawnsFor(call)).toEqual([]);
});

it.each([
  ["a NaN options slot for spawn", `spawn("tool", NaN)`],
  ["an Infinity options slot for spawn", `spawn("tool", Infinity)`],
  ["a NaN third-slot options for spawn", `spawn("tool", [], NaN)`],
  ["a NaN options slot for execFile", `execFile("tool", NaN)`],
  ["an Infinity options slot for execFile", `execFile("tool", Infinity)`],
  ["a NaN options slot for fork", `fork("tool.js", NaN)`],
  ["an Infinity options slot for fork", `fork("tool.js", Infinity)`],
] as const)("emits no child-process fact for %s", (_name, call) => {
  expect(spawnsFor(call)).toEqual([]);
});

it.each([
  ["exec not validating its NaN options", `exec("tool", NaN)`, "exec"],
  [
    "exec not validating its Infinity options",
    `exec("tool", Infinity)`,
    "exec",
  ],
  ["spawn accepting undefined", `spawn("tool", undefined)`, "spawn"],
  ["spawn accepting an object first slot", `spawn("tool", {})`, "spawn"],
  ["spawn accepting an array", `spawn("tool", [])`, "spawn"],
] as const)("keeps the child-process fact for %s", (_name, call, method) => {
  expect(spawnsFor(call).map(({ method: actual }) => actual)).toEqual([method]);
});

it("keeps the fact when a local binding shadows NaN", () => {
  expect(
    spawnsFor(`const NaN = {}; spawn("tool", NaN)`).map(({ method }) => method),
  ).toEqual(["spawn"]);
});
