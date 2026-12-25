import { expect, it } from "vitest";

import { analyzeCommonJsSemanticFixture } from "../../../tests/fixtures/javascriptCommonJsAnalysis.js";

import { analyzeJavaScriptSemantics } from "./javascriptSemanticAnalysis.js";

const nodeTimersCalls = (call: string) =>
  analyzeJavaScriptSemantics(
    `import { setTimeout, setInterval, setImmediate } from "node:timers"; function g(fn) { ${call}; }`,
  ).timerOperations.map(({ kind, method }) => ({ kind, method }));

const globalTimerCalls = (call: string) =>
  analyzeJavaScriptSemantics(`function g(fn) { ${call}; }`).timerOperations.map(
    ({ kind, method }) => ({ kind, method }),
  );

it.each([
  ["a string callback", `setTimeout("code", 0)`],
  ["a template-literal callback", "setTimeout(`code`, 0)"],
  ["a numeric callback", `setTimeout(1, 0)`],
  ["a BigInt callback", `setTimeout(1n, 0)`],
  ["a boolean callback", `setTimeout(true, 0)`],
  ["a null callback", `setTimeout(null, 0)`],
  ["a void callback", `setTimeout(void 0, 0)`],
  ["an array callback", `setTimeout([], 0)`],
  ["an object callback", `setTimeout({}, 0)`],
  ["a regexp callback", `setTimeout(/x/, 0)`],
  ["no arguments at all", `setTimeout()`],
  ["a setImmediate string callback", `setImmediate("code")`],
  ["a setImmediate regexp callback", `setImmediate(/q/)`],
  ["a setInterval string callback", `setInterval("code", 0)`],
  ["a setInterval regexp callback", `setInterval(/re/, 0)`],
] as const)("emits no node timers schedule for %s", (_name, call) => {
  expect(nodeTimersCalls(call)).toEqual([]);
});

it.each([
  [
    "a bound string callback",
    `const callback = "code"; setTimeout(callback, 0)`,
  ],
  ["a bound numeric callback", `const callback = 1; setTimeout(callback, 0)`],
  ["a bound BigInt callback", `const callback = 1n; setTimeout(callback, 0)`],
  ["a bound regexp callback", `const callback = /re/; setTimeout(callback, 0)`],
  [
    "a callback captured before direct eval changes the original",
    `let original = "code"; const callback = original; eval("original = () => {}"); setTimeout(callback, 0)`,
  ],
  [
    "a callback bound to another binding",
    `const literal = "code"; const callback = literal; setTimeout(callback, 0)`,
  ],
  [
    "a bound string setInterval callback",
    `const callback = "code"; setInterval(callback, 0)`,
  ],
  [
    "a bound string setImmediate callback",
    `const callback = "code"; setImmediate(callback)`,
  ],
] as const)("emits no node timers schedule for %s", (_name, call) => {
  expect(nodeTimersCalls(call)).toEqual([]);
});

it.each([
  [
    "a bound function",
    `const callback = function () {}; setTimeout(callback, 0)`,
  ],
  [
    "a reassigned callback",
    `let callback = "code"; callback = () => {}; setTimeout(callback, 0)`,
  ],
  [
    "a callback reassigned by direct eval",
    `let callback = "code"; eval("callback = () => {}"); setTimeout(callback, 0)`,
  ],
  [
    "an alias of a callback reassigned before capture by direct eval",
    `let original = "code"; eval("original = () => {}"); const callback = original; setTimeout(callback, 0)`,
  ],
  ["a bound class", `const callback = class {}; setTimeout(callback, 0)`],
] as const)("keeps the node timers schedule for %s", (_name, call) => {
  expect(nodeTimersCalls(call)).toEqual([
    { kind: "schedule", method: "setTimeout" },
  ]);
});

it.each([
  ["a function expression", `setTimeout(function () {}, 0)`, "setTimeout"],
  ["an arrow function", `setTimeout(() => {}, 0)`, "setTimeout"],
  ["an identifier", `setTimeout(fn, 0)`, "setTimeout"],
  ["an identifier without a delay", `setTimeout(fn)`, "setTimeout"],
  ["a call result", `setTimeout(select(), 0)`, "setTimeout"],
  ["a class expression", `setTimeout(class {}, 0)`, "setTimeout"],
  ["a resolved setImmediate", `setImmediate(fn)`, "setImmediate"],
  ["a resolved setInterval", `setInterval(fn, 10)`, "setInterval"],
] as const)("keeps the node timers schedule for %s", (_name, call, method) => {
  expect(nodeTimersCalls(call)).toEqual([{ kind: "schedule", method }]);
});

it.each([
  ["a string callback", `setTimeout("code", 0)`],
  ["a string setInterval callback", `setInterval("code", 0)`],
  ["a null callback", `setTimeout(null, 0)`],
] as const)("keeps the bare global timer for %s", (_name, call) => {
  expect(globalTimerCalls(call)).toHaveLength(1);
});

it("keeps a cancellation whose handle is a real timer", () => {
  const operations = analyzeJavaScriptSemantics(`
    import { setTimeout } from "node:timers";
    const handle = setTimeout(() => {}, 10);
    clearTimeout(handle);
  `).timerOperations;
  expect(operations.map(({ kind }) => kind)).toEqual(["schedule", "cancel"]);
  expect(operations[1]?.resolution).toBe("complete");
});

it.each([
  ["an undefined callback", `setTimeout(undefined)`],
  ["a NaN callback", `setTimeout(NaN)`],
  ["an Infinity callback", `setTimeout(Infinity)`],
  ["a void callback", `setTimeout(void 0)`],
  ["a logical-not callback", `setTimeout(!0)`],
  ["a bitwise-not callback", `setTimeout(~0)`],
  ["a negated callback", `setTimeout(-1)`],
  ["a unary-plus callback", `setTimeout(+"1")`],
  ["a typeof callback", `setTimeout(typeof 1)`],
  ["a NaN immediate callback", `setImmediate(NaN)`],
  ["an Infinity interval callback", `setInterval(Infinity)`],
] as const)("emits no timer for %s", (_name, call) => {
  expect(nodeTimersCalls(call)).toEqual([]);
});

it.each([
  ["an arrow callback", `setTimeout(() => {})`, "setTimeout"],
  ["an identifier callback", `setTimeout(handler)`, "setTimeout"],
  ["a class callback", `setTimeout(class {})`, "setTimeout"],
  ["an immediate arrow callback", `setImmediate(() => {})`, "setImmediate"],
] as const)("keeps the timer for %s", (_name, call, method) => {
  expect(nodeTimersCalls(call)).toEqual([{ kind: "schedule", method }]);
});

it("keeps the timer when a local binding shadows the global", () => {
  expect(nodeTimersCalls(`const NaN = () => {}; setTimeout(NaN)`)).toEqual([
    { kind: "schedule", method: "setTimeout" },
  ]);
  expect(
    nodeTimersCalls(`const undefined = () => {}; setTimeout(undefined)`),
  ).toEqual([{ kind: "schedule", method: "setTimeout" }]);
});

const sloppyTimersCalls = (call: string) =>
  analyzeJavaScriptSemantics(
    `const { setTimeout } = require("node:timers"); function g() { ${call}; }`,
  ).timerOperations.map(({ kind, method }) => ({ kind, method }));

it.each([
  [
    "an eval-introduced undefined",
    `eval('var undefined = () => {}'); setTimeout(undefined, 0)`,
  ],
  ["an eval-introduced NaN", `eval('var NaN = () => {}'); setTimeout(NaN, 0)`],
  [
    "an eval-introduced Infinity",
    `eval('var Infinity = () => {}'); setTimeout(Infinity, 0)`,
  ],
] as const)("keeps the timer after %s", (_name, call) => {
  expect(sloppyTimersCalls(call)).toEqual([
    { kind: "schedule", method: "setTimeout" },
  ]);
});

it("still drops a global callback when no eval can shadow it", () => {
  expect(sloppyTimersCalls(`setTimeout(undefined, 0)`)).toEqual([]);
  expect(sloppyTimersCalls(`setTimeout(NaN, 0)`)).toEqual([]);
});

it("keeps a Node timer when its callback captures the CommonJS wrapper require", () => {
  const calls = (alias: string) =>
    analyzeCommonJsSemanticFixture(`
      const { setTimeout } = require("node:timers");
      ${alias}
      setTimeout(callback, 0, "node:path");
    `).timerOperations.map(({ kind, method }) => ({ kind, method }));
  expect(calls('const callback = require; var require = "code";')).toEqual([
    { kind: "schedule", method: "setTimeout" },
  ]);
  expect(calls('var require = "code"; const callback = require;')).toEqual([]);
});

it.each([
  ["Object.assign", "Object.assign(arguments, { 1: () => {} });"],
  ["Reflect.set", "Reflect.set(arguments, 1, () => {});"],
] as const)("keeps a wrapper callback changed through %s", (_name, write) => {
  const calls = (directive: string) =>
    analyzeCommonJsSemanticFixture(`
      ${directive}
      const { setTimeout } = require("node:timers");
      var require = "code";
      ${write}
      setTimeout(require, 0);
    `).timerOperations.map(({ kind, method }) => ({ kind, method }));

  expect(calls("")).toEqual([{ kind: "schedule", method: "setTimeout" }]);
  expect(calls('"use strict";')).toEqual([]);
});

it.each([
  ["indirect eval", 'const run = eval; run("callback = () => {}");'],
  ["a Function call", 'Function("callback = () => {}")();'],
  [
    "current-context VM execution",
    'require("node:vm").runInThisContext("callback = () => {}");',
  ],
] as const)(
  "keeps a mutable classic-script callback after %s",
  (_name, write) => {
    const operations = analyzeJavaScriptSemantics(`
    const { setTimeout } = require("node:timers");
    let callback = "code";
    ${write}
    setTimeout(callback, 0);
  `).timerOperations.map(({ kind, method }) => ({ kind, method }));
    expect(operations).toEqual([{ kind: "schedule", method: "setTimeout" }]);
  },
);

it("keeps a Node timer when a classic script can change its global var", () => {
  const calls = (decl: string) =>
    analyzeJavaScriptSemantics(`
      const { setTimeout } = require("node:timers");
      ${decl} callback = "code";
      globalThis.callback = () => {};
      setTimeout(callback, 0);
    `).timerOperations.map(({ kind, method }) => ({ kind, method }));
  expect(calls("var")).toEqual([{ kind: "schedule", method: "setTimeout" }]);
  expect(calls("const")).toEqual([]);
});

it("keeps a callback that eval may rebind across a with environment", () => {
  const timers = (body: string) =>
    analyzeCommonJsSemanticFixture(`
      function run() {
        const { setTimeout } = require("node:timers");
        let callback = "code";
        with ({}) { ${body} }
        setTimeout(callback, 0);
      }
      run();
    `).timerOperations.map(({ kind, method }) => ({ kind, method }));
  const rebind = 'eval("callback = () => {}");';
  expect(timers(rebind)).toEqual([{ kind: "schedule", method: "setTimeout" }]);
  expect(timers(`let callback; ${rebind}`)).toEqual([]);
});

it("keeps a mapped wrapper callback changed by eval beneath a shadowed name", () => {
  const timers = (directive: string) =>
    analyzeCommonJsSemanticFixture(`
      ${directive}
      const { setTimeout } = require("node:timers");
      var require = "code";
      { let require; eval("arguments[1] = () => {}"); }
      setTimeout(require, 0);
    `).timerOperations.map(({ kind, method }) => ({ kind, method }));
  expect(timers("")).toEqual([{ kind: "schedule", method: "setTimeout" }]);
  expect(timers('"use strict";')).toEqual([]);
});

it("keeps a timer after removing a with capture and assigning the outer callback", () => {
  const timers = (body: string) =>
    analyzeCommonJsSemanticFixture(`
      const { setTimeout } = require("node:timers");
      function run() {
        let require = "code";
        with ({ __proto__: null, require: 0 }) { ${body} }
        setTimeout(require, 0);
      }
      run();
    `).timerOperations.map(({ kind, method }) => ({ kind, method }));
  expect(timers("void require;")).toEqual([]);
  expect(timers('eval("delete require; require = () => {}");')).toEqual([
    { kind: "schedule", method: "setTimeout" },
  ]);
  expect(timers("delete require; require = () => {};")).toEqual([
    { kind: "schedule", method: "setTimeout" },
  ]);
  expect(timers('{ let require = "code"; require = () => {}; }')).toEqual([]);
});

it("keeps a timer when a with object gains a callable property", () => {
  const timers = (schedule: string) =>
    analyzeCommonJsSemanticFixture(`
      with ({
        __proto__: null,
        install() { Object.setPrototypeOf(this, { require() {} }); },
      }) {
        const { setTimeout } = require("node:timers");
        var require = "code";
        install();
        ${schedule}
      }
    `).timerOperations.map(({ kind, method }) => ({ kind, method }));
  expect(timers("setTimeout(require, 0);")).toEqual([
    { kind: "schedule", method: "setTimeout" },
  ]);
  expect(timers('{ const require = "code"; setTimeout(require, 0); }')).toEqual(
    [],
  );
});
