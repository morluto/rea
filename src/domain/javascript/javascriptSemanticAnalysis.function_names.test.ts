import { expect, it } from "vitest";

import { analyzeJavaScriptSemantics } from "./javascriptSemanticAnalysis.js";

it.each(["execute", "{execute}", "...execute", "execute = () => 'DEFAULT'"])(
  "lets %s parameters shadow a named function expression",
  (parameter) => {
    const ir = analyzeJavaScriptSemantics(
      `const task = function execute(${parameter}) { return execute(); };`,
    );
    const call = ir.callSites[0];
    expect(call?.calleeCallableIds).toEqual([]);
    expect(call?.resolution).toBe("unresolved");
    const bindings = ir.bindings.filter(({ name }) => name === "execute");
    expect(bindings).toHaveLength(2);
    expect(bindings.map(({ kind }) => kind).sort()).toEqual([
      "function",
      "parameter",
    ]);
  },
);

it.each(["var", "let", "const"])(
  "lets body %s declarations shadow a named function expression",
  (kind) => {
    const ir = analyzeJavaScriptSemantics(`const task = function execute() {
    ${kind} execute = () => 'LOCAL';
    return execute();
  };`);
    const local = ir.callables.find(
      ({ location }) => location.start.line === 2,
    );
    expect(ir.callSites[0]?.calleeCallableIds).toEqual([local?.callableId]);
    expect(ir.callSites[0]?.resolution).toBe("exact");
  },
);

it("preserves recursive function-name resolution without leaking the name", () => {
  const ir = analyzeJavaScriptSemantics(`const task = function execute(depth) {
    return depth === 0 ? 'DONE' : execute(depth - 1);
  };
  execute();`);
  const own = ir.callables.find(({ name }) => name === "execute");
  expect(ir.callSites[0]?.calleeCallableIds).toEqual([own?.callableId]);
  expect(ir.callSites[1]?.calleeCallableIds).toEqual([]);
});

it("retains an unshadowed function name in parameter defaults", () => {
  const ir = analyzeJavaScriptSemantics(
    `const task = function execute(value = execute()) { return value; };`,
  );
  const own = ir.callables.find(({ name }) => name === "execute");
  expect(ir.callSites[0]?.calleeCallableIds).toEqual([own?.callableId]);
});

it.each([
  ["Foo.prototype.run = function () {};", "run"],
  ["obj[''] = () => {};", ""],
  ["obj[42] = () => {};", "42"],
  ["const obj = { task: function () {} };", "task"],
  ["const obj = { ['fixed']: () => {} };", "fixed"],
  ["obj.task = function explicit() {};", "explicit"],
  ["obj[key] = () => {};", null],
  ["const obj = { [key]: function () {} };", null],
  ["const obj = { [() => {}]: 1 };", null],
  ["obj.task = wrap(() => {});", null],
  ["obj.task += function () {};", null],
  ["export default function () {};", null],
] as const)(
  "uses the directly assigned static key in %s",
  (source, expected) => {
    const { callables } = analyzeJavaScriptSemantics(source);
    expect(callables.map(({ name }) => name)).toEqual([expected]);
  },
);

it.each([
  ["let task; task = () => {};", [{ kind: "function", name: "task" }]],
  [
    "class Holder { task = () => {}; #privateTask = function () {}; }",
    [
      { kind: "class", name: "Holder" },
      { kind: "function", name: "task" },
      { kind: "function", name: "#privateTask" },
    ],
  ],
  [
    "class Holder { [''] = () => {}; [dynamic] = () => {}; }",
    [
      { kind: "class", name: "Holder" },
      { kind: "function", name: "" },
      { kind: "function", name: null },
    ],
  ],
  [
    "class Holder { #task; reset() { this.#task = () => {}; } }",
    [
      { kind: "class", name: "Holder" },
      { kind: "method", name: "reset" },
      { kind: "function", name: "#task" },
    ],
  ],
  [
    "let task; task = function explicit() {};",
    [{ kind: "function", name: "explicit" }],
  ],
  [
    "class Holder { task = function explicit() {}; }",
    [
      { kind: "class", name: "Holder" },
      { kind: "function", name: "explicit" },
    ],
  ],
  ["let task; task += function () {};", [{ kind: "function", name: null }]],
] as const)(
  "projects callable kind and the known name in %s",
  (source, expected) => {
    const { callables } = analyzeJavaScriptSemantics(source);
    expect(callables.map(({ kind, name }) => ({ kind, name }))).toEqual(
      expected,
    );
  },
);
