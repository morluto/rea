import { expect, it } from "vitest";

import { analyzeJavaScriptSemantics } from "./javascriptSemanticAnalysis.js";

const spawnsFor = (body: string) =>
  analyzeJavaScriptSemantics(
    `import cp from "node:child_process";\nfunction g() { ${body}; }`,
  ).childProcessSpawns;

it.each([
  [`cp.spawn("x", [], { stdio: "bad" })`],
  [`cp.spawn("x", [], { stdio: "PIPE" })`],
  [`cp.spawn("x", [], { stdio: "pipe " })`],
  [`cp.spawn("x", [], { stdio: "ipc" })`],
  [`cp.spawn("x", [], { stdio: "pipeline" })`],
  [`cp.spawn("x", [], { stdio: "stdio" })`],
  [`cp.fork("x", [], { stdio: "bad" })`],
  [`cp.fork("x", [], { stdio: "" })`],
  ['cp.spawn("x", [], { stdio: `ipc` })'],
] as const)("emits no spawn for a rejected stdio string: %s", (call) => {
  expect(spawnsFor(call)).toEqual([]);
});

it.each([
  [`cp.spawn("x", [], { stdio: "pipe" })`],
  [`cp.spawn("x", [], { stdio: "overlapped" })`],
  [`cp.spawn("x", [], { stdio: "inherit" })`],
  [`cp.spawn("x", [], { stdio: "ignore" })`],
  [`cp.spawn("x", [], { stdio: "" })`],
  [`cp.fork("x", [], { stdio: "pipe" })`],
  ['cp.spawn("x", [], { stdio: `pipe` })'],
  [`cp.exec("x", { stdio: "bad" })`],
  [`cp.execFile("x", [], { stdio: "bad" })`],
] as const)("keeps the spawn for an accepted stdio string: %s", (call) => {
  expect(spawnsFor(call)).toHaveLength(1);
});

it.each([
  [`const s = "bad"; cp.spawn("x", [], { stdio: s })`],
  [`cp.spawn("x", [], { stdio: ["pipe"] })`],
] as const)("leaves an undecided stdio undecided: %s", (call) => {
  expect(spawnsFor(call)).toHaveLength(1);
});

it.each([
  [`cp.spawn("x", [], { cwd: 5 })`],
  [`cp.spawn("x", [], { cwd: true })`],
  [`cp.spawn("x", [], { cwd: {} })`],
  [`cp.spawn("x", [], { cwd: [] })`],
  [`cp.spawn("x", [], { cwd: 0 })`],
  [`cp.spawn("x", [], { argv0: 5 })`],
  [`cp.fork("x", [], { cwd: 5 })`],
  [`cp.exec("x", { cwd: 5 })`],
  [`cp.execFile("x", [], { cwd: 5 })`],
  [`cp.spawn("x", [], { cwd: 1n })`],
  [`cp.spawn("x", [], { cwd: /x/ })`],
  [`cp.spawn("x", [], { cwd: () => {} })`],
  [`cp.spawn("x", [], { cwd: class {} })`],
  [`cp.spawn("x", [], { argv0: 1n })`],
] as const)("emits no spawn for a non-string cwd or argv0: %s", (call) => {
  expect(spawnsFor(call)).toEqual([]);
});

it.each([
  [`cp.spawn("x", [], { cwd: "/tmp" })`],
  [`cp.spawn("x", [], { cwd: null })`],
  [`cp.spawn("x", [], { cwd: "" })`],
  [`cp.spawn("x", [], { argv0: "x" })`],
  [`cp.spawn("x", [], { argv0: null })`],
  [`cp.spawn("x", [], { env: 5 })`],
  [`const c = "/tmp"; cp.spawn("x", [], { cwd: c })`],
  ['cp.spawn("x", [], { cwd: `/tmp` })'],
  ['cp.spawn("x", [], { argv0: `x` })'],
] as const)("keeps the spawn for an accepted cwd or argv0: %s", (call) => {
  expect(spawnsFor(call)).toHaveLength(1);
});

it.each([
  [`cp.spawn("x", [], { cwd: new Uint8Array([47, 116, 109, 112]) })`],
  [`cp.spawn("x", [], { cwd: new Buffer("/tmp") })`],
  [`cp.spawn("x", [], { cwd: new URL("file:///C:/tmp/") })`],
  [`cp.spawn("x", [], { cwd: new globalThis.URL("file:///tmp/") })`],
  [
    `class DirectoryURL { constructor() { return new URL("file:///tmp/"); } }; cp.spawn("x", [], { cwd: new DirectoryURL() })`,
  ],
  [`cp.spawn("x", [], { cwd: new Foo("/tmp") })`],
] as const)("keeps unresolved cwd constructor candidates: %s", (call) => {
  expect(spawnsFor(call)).toHaveLength(1);
});

it.each([
  [`cp.spawn("x", [], { argv0: new Uint8Array([120]) })`],
  [`cp.spawn("x", [], { argv0: new URL("file:///C:/t/") })`],
] as const)("emits no spawn for a constructor Node refuses: %s", (call) => {
  expect(spawnsFor(call)).toEqual([]);
});
