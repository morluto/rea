import { describe, expect, it } from "vitest";

import {
  analyzeJavaScriptSemantics,
  analyzeParsedJavaScriptSemantics,
} from "./javascriptSemanticAnalysis.js";
import { parseJavaScriptSource } from "./javascriptSourceParser.js";

const operations = (source: string) =>
  analyzeJavaScriptSemantics(source).eventOperations.map(
    ({ kind, method, eventName }) => ({ kind, method, eventName }),
  );

const esm = 'import { EventEmitter } from "node:events";\n';

it.each([
  ["./custom", 1],
  ["node:events", 0],
])(
  "requires the native module identity in CommonJS: %s",
  (specifier, count) => {
    const file = parseJavaScriptSource(
      `
    const {EventEmitter} = require("${specifier}");
    const emitter = new EventEmitter();
    emitter.on("ready");
  `,
      "fixture.cjs",
    );
    if (file === null) throw new Error("CommonJS fixture did not parse");
    expect(analyzeParsedJavaScriptSemantics(file).eventOperations).toHaveLength(
      count,
    );
  },
);

it.each([
  ["./custom", 1],
  ["node:events", 0],
])(
  "checks the module of inline CommonJS constructors: %s",
  (specifier, count) => {
    const file = parseJavaScriptSource(
      `
    const emitter = new (require("${specifier}").EventEmitter)();
    emitter.on("ready");
  `,
      "fixture.cjs",
    );
    if (file === null) throw new Error("CommonJS fixture did not parse");
    expect(analyzeParsedJavaScriptSemantics(file).eventOperations).toHaveLength(
      count,
    );
  },
);

it("retains an operation after a namespace constructor escapes", () => {
  expect(
    operations(`
    import * as events from "node:events";
    configure(events.EventEmitter);
    const emitter = new events.EventEmitter();
    emitter.on("ready");
  `),
  ).toHaveLength(1);
});

it("retains an operation after the ChildProcess prototype changes", () => {
  expect(
    operations(`
    import {spawn, ChildProcess} from "node:child_process";
    ChildProcess.prototype.on = function(event, listener = () => {}) {};
    const child = spawn("worker");
    child.on("exit");
  `),
  ).toHaveLength(1);
});

it.each([
  `${esm}configure(EventEmitter.prototype.constructor);
   const emitter = new EventEmitter(); emitter.on("ready");`,
  `${esm}configure(EventEmitter.init);
   const emitter = new EventEmitter(); emitter.on("ready");`,
  `${esm}configure(EventEmitter.init.prototype.constructor);
   const emitter = new EventEmitter(); emitter.on("ready");`,
  `import {spawn, ChildProcess} from "node:child_process";
   configure(ChildProcess.prototype.constructor);
   const child = spawn("worker"); child.on("exit");`,
])("retains operations after a prototype constructor escapes: %s", (source) => {
  expect(operations(source)).toHaveLength(1);
});

it("retains a local emitter operation after outer dynamic code", () => {
  expect(
    operations(`${esm}
    eval('EventEmitter.prototype.on = function(event, listener = () => {}) {}');
    function run() { const emitter = new EventEmitter(); emitter.on("ready"); }
    run();
  `),
  ).toHaveLength(1);
});

it.each([
  'process.getBuiltinModule("events").EventEmitter.prototype.on = replacement;',
  'process[`getBuiltinModule`]("events").EventEmitter.prototype.on = replacement;',
  'const {[`getBuiltinModule`]: get} = process; get("events").EventEmitter.prototype.on = replacement;',
  '(await import("node:events")).EventEmitter.prototype.on = replacement;',
  'const pending = import("node:events"); const ns = await pending; ns.EventEmitter.init = replacement;',
  'const {getBuiltinModule} = process; getBuiltinModule("events").EventEmitter.prototype.on = replacement;',
  'process.getBuiltinModule.call(null, "events").EventEmitter.prototype.on = replacement;',
  'const proc = process; const get = proc.getBuiltinModule; get("events").EventEmitter.prototype.on = replacement;',
  'import {getBuiltinModule as get} from "node:process"; get("events").EventEmitter.prototype.on = replacement;',
  'const {pending} = {pending: import("node:events")}; const ns = await pending; ns.EventEmitter.prototype.on = replacement;',
  'function acquire() { return process.getBuiltinModule("events"); } acquire().EventEmitter.prototype.on = replacement;',
  'async function acquire() { return import("node:events"); } (await acquire()).EventEmitter.prototype.on = replacement;',
  'const box = {ns: await import("node:events")}; box.ns.EventEmitter.prototype.on = replacement;',
  'consume({ns: await import("node:events")});',
  'const ns = process.getBuiltinModule("events"); ns.EventEmitter.prototype.on = replacement;',
  'function acquire() { return process.getBuiltinModule("events"); } const ns = acquire(); ns.EventEmitter.prototype.on = replacement;',
  'async function acquire() { return import("node:events"); } const ns = await acquire(); ns.EventEmitter.prototype.on = replacement;',
  'const [ns] = [await import("node:events")]; ns.EventEmitter.prototype.on = replacement;',
  'for (const ns of [await import("node:events")]) ns.EventEmitter.prototype.on = replacement;',
])(
  "retains operations after a shared-module acquisition writes the method: %s",
  (write) => {
    expect(
      operations(`${esm}
    import replacement from "./replacement.js";
    ${write}
    const emitter = new EventEmitter(); emitter.on("ready");
  `),
    ).toHaveLength(1);
  },
);

it.each([
  'const pending = import("node:events"); pending.EventEmitter.prototype.on = replacement;',
  'const box = await {pending: import("node:events")}; box.pending.EventEmitter.prototype.on = replacement;',
  'consume(await (flag ? {pending: import("node:events")} : {}));',
  'consume(await (flag ? [import("node:events")] : []));',
  'const [pending] = await [import("node:events")]; pending.EventEmitter.prototype.on = replacement;',
  'for (const pending of await [import("node:events")]) pending.EventEmitter.prototype.on = replacement;',
  'const process = {getBuiltinModule() {return {};}}; process.getBuiltinModule("events").EventEmitter = replacement;',
  'process.getBuiltinModule("fs").EventEmitter = replacement;',
  'const process = {[`getBuiltinModule`]() {return {};}}; process[`getBuiltinModule`]("events").EventEmitter = replacement;',
])(
  "does not confuse unrelated values with an acquired events namespace: %s",
  (write) => {
    expect(
      operations(`${esm}
    import replacement from "./replacement.js";
    ${write}
    const emitter = new EventEmitter(); emitter.on("ready");
  `),
    ).toEqual([]);
  },
);

/**
 * Node's `EventEmitter` validates argument 1 with `checkListener` before it
 * registers or removes anything, so a call that passes no listener throws and
 * produces no event operation. Only that class is bound by the rule: an
 * EventEmitter-style API may define a one-argument form, such as Socket.IO's
 * `socket.off("x")`, which removes every listener for the event. A receiver that
 * is not proven to be Node's class therefore keeps its operation as an
 * unresolved candidate, as it did before the missing argument was considered.
 */
describe("missing listener argument", () => {
  it.each([
    ["a named import", 'import { EventEmitter } from "node:events";'],
    ["a default import", 'import EventEmitter from "node:events";'],
    ["the node: prefix", 'import { EventEmitter } from "events";'],
  ])(
    "drops the operation for a receiver built from %s",
    (_label, importLine) => {
      expect(
        operations(`${importLine}
const emitter = new EventEmitter();
emitter.on("ready");`),
      ).toEqual([]);
    },
  );

  it("drops the operation for a namespace member construction", () => {
    expect(
      operations(`import * as events from "node:events";
const emitter = new events.EventEmitter();
emitter.off("ready");`),
    ).toEqual([]);
  });

  it("drops the operation inside a later activation", () => {
    expect(
      operations(`${esm}const emitter = new EventEmitter();
function start() {
  emitter.once("ready");
}`),
    ).toEqual([]);
  });

  it("drops the operation for a child process Node creates", () => {
    expect(
      operations(`import { spawn } from "node:child_process";
const child = spawn("worker");
child.on("exit");`),
    ).toEqual([]);
  });

  it.each([
    [
      "an unknown receiver",
      'function forward(target) {\n  target.on("ready");\n}',
    ],
    [
      "an object that defines its own listener method",
      'const target = { on(event) {\n  return event;\n} };\ntarget.on("ready");',
    ],
    [
      "a Socket.IO style removal",
      'function clear(socket) {\n  socket.off("ready");\n}',
    ],
    [
      "a commonjs member require",
      'const { EventEmitter } = require("events");\nconst emitter = new EventEmitter();\nemitter.on("ready");',
    ],
  ])("keeps the operation for %s", (_label, source) => {
    expect(operations(source)).toHaveLength(1);
  });

  it.each([
    [
      "the receiver method is replaced",
      `${esm}const emitter = new EventEmitter();
emitter.on = function listen() {};
emitter.on("ready");`,
    ],
    [
      "the shared prototype method is replaced",
      `${esm}EventEmitter.prototype.on = function listen() {};
const emitter = new EventEmitter();
emitter.on("ready");`,
    ],
    [
      "the constructor init hook is replaced",
      `${esm}EventEmitter.init = replacement;
const emitter = new EventEmitter();
emitter.on("ready");`,
    ],
    [
      "the class is handed to another call",
      `${esm}configure(EventEmitter);
const emitter = new EventEmitter();
emitter.on("ready");`,
    ],
    [
      "the prototype is handed to another call",
      `${esm}configure(EventEmitter.prototype);
const emitter = new EventEmitter();
emitter.on("ready");`,
    ],
    [
      "the receiver is handed to an earlier call",
      `${esm}const emitter = new EventEmitter();
configure(emitter);
emitter.on("ready");`,
    ],
    [
      "spread arguments may still supply a listener",
      `${esm}const emitter = new EventEmitter();
const arguments_ = ["ready", listen];
emitter.on(...arguments_);`,
    ],
  ])("keeps the operation when %s", (_label, source) => {
    expect(operations(source)).toHaveLength(1);
  });

  it("drops the operation when only the method value is handed out", () => {
    expect(
      operations(`${esm}configure(EventEmitter.prototype.on);
const emitter = new EventEmitter();
emitter.on("ready");`),
    ).toEqual([]);
  });

  it("drops the operation when the receiver escapes after the call", () => {
    expect(
      operations(`${esm}const emitter = new EventEmitter();
emitter.on("ready");
configure(emitter);`),
    ).toEqual([]);
  });
});
