import { expect, it, vi } from "vitest";
import * as t from "@babel/types";
import { parseJavaScriptSource } from "./javascriptSourceParser.js";
import { indexJavaScriptBindingsSteps } from "../../../tests/fixtures/javascriptSemanticIndex.js";
import {
  completeSemanticSteps,
  traverseJavaScriptAst,
} from "./javascriptSemanticTraversal.js";
import { JavaScriptSymbolicBindings } from "./javascriptSymbolicBindings.js";
import { analyzeJavaScriptStaticSource } from "../../../tests/fixtures/javascriptStaticAnalysis.js";
import {
  symbolicTruth,
  symbolicVariants,
  type SymbolicValue,
} from "./javascriptSymbolicValues.js";

const externalCandidate = (...path: string[]) =>
  ({ kind: "external", loaderAuthority: "candidate", path }) as const;

const resolverFor = (source: string, indexMemberMutationFacts?: () => void) => {
  const parsed = parseJavaScriptSource(source);
  if (parsed === null) throw new Error("symbolic source fixture did not parse");
  const state = completeSemanticSteps(
    indexJavaScriptBindingsSteps(parsed.program),
  );
  const resolver = new JavaScriptSymbolicBindings(
    state,
    parsed.program,
    undefined,
    indexMemberMutationFacts,
  );
  completeSemanticSteps(resolver.prepareSteps());
  return { parsed, resolver };
};

/** Parse a fixture and collect the first argument of each inspect call. */
const inspectFixture = (
  source: string,
  evaluate: (
    resolver: JavaScriptSymbolicBindings,
    node: t.CallExpression,
  ) => SymbolicValue = (resolver, node) => resolver.evaluate(node.arguments[0]),
  indexMemberMutationFacts?: () => void,
) => {
  const { parsed, resolver } = resolverFor(source, indexMemberMutationFacts);
  const values: SymbolicValue[] = [];
  traverseJavaScriptAst(parsed.program, {
    enter: (node) => {
      if (
        t.isCallExpression(node) &&
        t.isIdentifier(node.callee, { name: "inspect" })
      ) {
        values.push(evaluate(resolver, node));
      }
    },
  });
  return { parsed, resolver, values };
};

it("requests member-mutation facts only for a late initializer proof", () => {
  const indexMemberMutationFacts = vi.fn();
  inspectFixture(
    `function run() { inspect(format("value")); }
    var format = value => value;
    run();`,
    undefined,
    indexMemberMutationFacts,
  );
  expect(indexMemberMutationFacts).toHaveBeenCalledOnce();

  indexMemberMutationFacts.mockClear();
  inspectFixture(
    `const value = "ready"; inspect(value);`,
    undefined,
    indexMemberMutationFacts,
  );
  expect(indexMemberMutationFacts).not.toHaveBeenCalled();
});

const inspectedValues = (source: string): SymbolicValue[] =>
  inspectFixture(source).values;

const inspectOne = (source: string): SymbolicValue => {
  const values = inspectedValues(source);
  expect(values).toHaveLength(1);
  const value = values[0];
  if (value === undefined) throw new Error("inspect call result missing");
  return value;
};

it("bounds a late loader proof across 15,000 aliases", () => {
  const aliases = Array.from({ length: 15_000 }, (_, index) =>
    index === 0 ? "var a0 = require;" : `var a${index} = a${index - 1};`,
  ).join("\n");
  const { resolver, values } = inspectFixture(`
    function run() { inspect(load); }
    ${aliases}
    var load = a14999;
  `);

  expect(values).toEqual([expect.objectContaining({ kind: "unknown" })]);
  expect(resolver.unresolvedLoader).toBe(true);
  expect(resolver.truncated).toBe(true);
});

it("bounds a late loader proof across 15,000 expression nodes", () => {
  // Build the accepted AST directly so this tests the resolver's depth bound
  // independently of the source parser's own stack capacity.
  let initializer: t.Expression = t.identifier("value0");
  for (let index = 1; index < 15_000; index += 1)
    initializer = t.binaryExpression(
      "+",
      initializer,
      t.identifier(`value${index}`),
    );
  const read = t.identifier("load");
  const program = t.program([
    t.functionDeclaration(
      t.identifier("run"),
      [],
      t.blockStatement([
        t.expressionStatement(
          t.callExpression(t.identifier("inspect"), [read]),
        ),
      ]),
    ),
    t.variableDeclaration("var", [
      t.variableDeclarator(t.identifier("load"), initializer),
    ]),
  ]);
  const state = completeSemanticSteps(indexJavaScriptBindingsSteps(program));
  const resolver = new JavaScriptSymbolicBindings(state, program);

  expect(resolver.evaluate(read)).toMatchObject({ kind: "unknown" });
  expect(resolver.unresolvedLoader).toBe(true);
  expect(resolver.truncated).toBe(true);
});

it("substitutes numeric modules, named exports and captured wrapper arguments", () => {
  const { resolver, values } = inspectFixture(`(() => {
    const modules = {
      4(module) { module.exports = require("electron"); },
      8(module, exports, load) {
        const electron = load(4);
        exports.sender = function(channel) { return (...args) => electron.ipcRenderer.send(channel,...args); };
      },
      12(module, exports, load) { const helpers = load(8); const api = {copy: helpers.sender("test:copy")}; inspect(api.copy); }
    };
    function load(id) { const m = {exports:{}}; modules[id](m,m.exports,load); return m.exports; }
    load(12);
  })();`);
  expect(values).toHaveLength(1);
  const value = values[0];
  if (value === undefined) throw new Error("inspect call result missing");
  const fn = symbolicVariants(value).find((v) => v.kind === "function");
  expect(fn?.kind).toBe("function");
  if (fn?.kind !== "function" || !t.isCallExpression(fn.node.body))
    throw new Error("closure missing");
  const env = resolver.bind(fn, []);
  expect(resolver.evaluate(fn.node.body.callee, env)).toEqual(
    externalCandidate("electron", "ipcRenderer", "send"),
  );
  expect(resolver.arguments(fn.node.body, env)[0]).toEqual({
    kind: "literal",
    value: "test:copy",
  });
});

it("checks block lexical initializers against their containing function call", () => {
  const { parsed, resolver } = resolverFor(`run();
    function run() { { const value = require("electron"); inspect(value); } }`);
  let resolved: SymbolicValue | undefined;
  traverseJavaScriptAst(parsed.program, {
    enter: (node) => {
      if (
        !t.isCallExpression(node) ||
        !t.isIdentifier(node.callee, { name: "inspect" })
      )
        return;
      const fn = parsed.program.body.find(
        (statement): statement is t.FunctionDeclaration =>
          t.isFunctionDeclaration(statement) && statement.id?.name === "run",
      );
      if (!fn) throw new Error("run declaration missing");
      const call = parsed.program.body[0];
      if (
        !t.isExpressionStatement(call) ||
        !t.isCallExpression(call.expression)
      )
        throw new Error("run invocation missing");
      resolved = resolver.evaluate(
        node.arguments[0],
        resolver.bind(
          {
            kind: "function",
            node: fn,
            environment: { values: new Map() },
            origins: [],
          },
          [],
          call.expression,
        ),
      );
    },
  });
  expect(resolved).toEqual(externalCandidate("electron"));
});

it("keeps same-factory reads before initialization unresolved", () => {
  const { values, resolver } = inspectFixture(
    `(() => {
    const modules = { 9(module) { inspect(value); const value = require("electron"); } };
    function load(id) { const m={exports:{}}; modules[id](m); return m.exports; }
    load(9);
  })();`,
    (bindings, node) =>
      bindings.evaluate(node.arguments[0], bindings.environmentAt(node)),
  );
  expect(values).toHaveLength(1);
  const resolved = values[0];
  if (resolved === undefined) throw new Error("inspect call result missing");
  expect(resolved).toEqual({
    kind: "unknown",
    reason: "initializer not available at this read",
  });
  expect(resolver.unresolved).toBe(true);
});

it("invalidates a bootstrap module slot mutated through an alias", () => {
  const values = inspectedValues(`(() => {
    const modules = {
      1(module) { module.exports = require("electron"); },
      2(module, exports, load) { inspect(load(1)); inspect(load(3)); },
      3(module) { module.exports = require("electron"); }
    };
    const table = modules;
    function load(id) { const m = {exports:{}}; modules[id](m,m.exports,load); return m.exports; }
    table[1] = function(module) { module.exports = require("other"); };
    delete table[3];
    load(2);
  })();`);
  expect(values).toHaveLength(2);
  expect(values).toEqual([
    expect.objectContaining({ kind: "unknown" }),
    expect.objectContaining({ kind: "unknown" }),
  ]);
});

it.each([
  [
    "destructuring assignment",
    `[table[1]] = [function(module) { module.exports = require("other"); }];`,
  ],
  ["for-of head", `for (table[1] of replacements) {}`],
  [
    "wrapped assignment",
    `(table as never)[1] = function(module) { module.exports = require("other"); };`,
  ],
])(
  "invalidates a bootstrap module slot overwritten through %s",
  (_name, write) => {
    const values = inspectedValues(`(() => {
    const modules = {
      1(module) { module.exports = require("electron"); },
      2(module, exports, load) { inspect(load(1)); }
    };
    const table = modules;
    function load(id) { const m = {exports:{}}; modules[id](m,m.exports,load); return m.exports; }
    ${write}
    load(2);
  })();`);
    expect(values).toHaveLength(1);
    expect(values[0]).toEqual(expect.objectContaining({ kind: "unknown" }));
  },
);

it.each([
  `const electron=require("electron"); const ipc=electron.ipcMain; ipc.handle=()=>null; inspect(electron.ipcMain.handle);`,
  `require("electron").ipcMain.handle=()=>null; inspect(require("electron").ipcMain.handle);`,
  `const electron=require("electron"); ({ipcMain:electron.ipcMain}=replacement); inspect(electron.ipcMain);`,
  `const electron=require("electron"); for(electron.ipcMain of replacements){} inspect(electron.ipcMain);`,
])("invalidates visibly overwritten Electron members: %s", (source) => {
  const values = inspectedValues(source);
  expect(values).toHaveLength(1);
  expect(values[0]?.kind).toBe("unknown");
});

it.each([
  [
    "a direct read",
    `function f(o){o.channel="real";return o.channel} inspect(f({channel:"stale"}));`,
  ],
  [
    "destructuring",
    `function f(o){o.channel="real";const {channel}=o;return channel} inspect(f({channel:"stale"}));`,
  ],
  [
    "an alias",
    `function f(o){o.channel="real";const alias=o;return alias.channel} inspect(f({channel:"stale"}));`,
  ],
  [
    "a returned parameter",
    `function f(o){o.channel="real";return o} inspect(f({channel:"stale"}).channel);`,
  ],
  [
    "a forwarded parameter",
    `function g(p){return p.channel} function f(o){o.channel="real";return g(o)} inspect(f({channel:"stale"}));`,
  ],
  [
    "a spread of an added member",
    `function f(o){o.channel="real";return {channel:"stale",...o}.channel} inspect(f({}));`,
  ],
  [
    "a nested member",
    `function f(o){o.options.channel="real";return o.options.channel} inspect(f({options:{channel:"stale"}}));`,
  ],
])("keeps a written parameter member unresolved for %s", (_name, source) => {
  expect(inspectOne(source).kind).toBe("unknown");
});

it.each([
  'o.channel+="!"',
  "delete o.channel",
  'Object.defineProperty(o,"channel",{value:"real"})',
])("treats %s as a parameter member write", (write) => {
  expect(
    inspectOne(
      `function f(o){${write};return o.channel} inspect(f({channel:"stale"}));`,
    ),
  ).toEqual({ kind: "unknown", reason: "overwritten object members" });
});

it("keeps parameter members its function does not write", () => {
  expect(
    inspectOne(
      `function f(o){o.handled=true;return o.channel} inspect(f({channel:"kept"}));`,
    ),
  ).toEqual({ kind: "literal", value: "kept" });
  expect(
    inspectOne(
      `function f(o){o.extra=1;return {channel:"kept",...o}.channel} inspect(f({}));`,
    ),
  ).toEqual({ kind: "literal", value: "kept" });
});

it("enumerates a member a parameter's function adds without resolving it", () => {
  const { values } = inspectFixture(
    `function f(o){o.extra="added";return o} inspect(f({keep:"kept"}));`,
    (bindings, node) => {
      const value = bindings.evaluate(node.arguments[0]);
      expect([...bindings.members(value)].sort()).toEqual(["extra", "keep"]);
      expect(bindings.unknownMembers(value)).toBe(0);
      expect(bindings.property(value, "extra").kind).toBe("unknown");
      expect(bindings.property(value, "keep")).toEqual({
        kind: "literal",
        value: "kept",
      });
      return value;
    },
  );
  expect(values).toHaveLength(1);
});

it.each([
  { write: "delete o.missing", members: ["keep"], unknown: 0 },
  { write: "delete o.keep", members: [], unknown: 0 },
  { write: "if (flag) o.extra = 1", members: ["keep"], unknown: 1 },
  {
    write: 'Object.defineProperty(o, "hidden", { value: 1 })',
    members: ["keep"],
    unknown: 0,
  },
  {
    write:
      'Object.defineProperty(o, "hidden", { value: 1, enumerable: false })',
    members: ["keep"],
    unknown: 0,
  },
  {
    write: 'Object.defineProperty(o, "extra", { value: 1, enumerable: true })',
    members: ["extra", "keep"],
    unknown: 0,
  },
])(
  "keeps enumerable membership separate from $write",
  ({ write, members, unknown }) => {
    inspectFixture(
      `function f(o) { ${write}; return o; } inspect(f({ keep: 1 }));`,
      (bindings, node) => {
        const value = bindings.evaluate(node.arguments[0]);
        expect([...bindings.members(value)].sort()).toEqual(members);
        expect(bindings.unknownMembers(value)).toBe(unknown);
        return value;
      },
    );
  },
);

it("keeps membership at the read where a parameter is spread", () => {
  const { resolver, values } = inspectFixture(`
    function f(o) {
      const before = { ...o };
      o.extra = 1;
      return { before, after: { ...o } };
    }
    const result = f({ keep: 1 });
    inspect(result.before);
    inspect(result.after);
  `);
  expect(values.map((value) => [...resolver.members(value)].sort())).toEqual([
    ["keep"],
    ["extra", "keep"],
  ]);
});

it("does not invent a member from a short-circuited assignment", () => {
  inspectFixture(
    `function f(o) { o.extra &&= 1; return o; } inspect(f({}));`,
    (bindings, node) => {
      const value = bindings.evaluate(node.arguments[0]);
      expect(bindings.members(value)).not.toContain("extra");
      expect(bindings.unknownMembers(value)).toBe(1);
      return value;
    },
  );
});

it("keeps rest-array membership in a snapshot before a length write", () => {
  inspectFixture(
    `function f(...a) {
    const before = {...a}; a.length = 0; return before;
  } inspect(f(1, 2));`,
    (bindings, node) => {
      const value = bindings.evaluate(node.arguments[0]);
      expect(bindings.members(value)).toEqual(["0", "1"]);
      expect(bindings.unknownMembers(value)).toBe(0);
      return value;
    },
  );
});

it("invalidates added indices on length writes while retaining named members", () => {
  inspectFixture(
    `function f(...a) {
    a.extra = 1; a[2] = 1; a.length = 0; return {...a};
  } inspect(f(1, 2));`,
    (bindings, node) => {
      const value = bindings.evaluate(node.arguments[0]);
      expect(bindings.members(value)).toEqual(["extra"]);
      expect(bindings.unknownMembers(value)).toBeGreaterThan(0);
      return value;
    },
  );
});

it("preserves value facts across enumeration-only changes", () => {
  expect(
    inspectOne(`function f(o) {
    Object.defineProperty(o, "keep", { enumerable: false });
    return o.keep;
  } inspect(f({ keep: 1 }));`),
  ).toMatchObject({ kind: "literal", value: 1 });
});

it.each([
  'Object.defineProperty(o, key, { value: "real" })',
  'o[key] = "real"',
])("invalidates a parameter when its written key is unknown: %s", (write) => {
  expect(
    inspectOne(`function f(o, key) {
    ${write}; return o.channel;
  } inspect(f({ channel: "stale" }, "channel"));`).kind,
  ).toBe("unknown");
});

it.each(["7", "`7`"])("reads the static defineProperty key %s", (key) => {
  expect(
    inspectOne(`function f(o) {
    Object.defineProperty(o, ${key}, { value: 2 }); return o[7];
  } inspect(f({ 7: 1 }));`).kind,
  ).toBe("unknown");
});

it.each(["o.options", "o?.options"])(
  "invalidates nested defineProperty target %s through its owning parameter",
  (target) => {
    expect(
      inspectOne(`function f(o) {
    Object.defineProperty(${target}, "channel", { value: "real" });
    return o.options.channel;
  } inspect(f({ options: { channel: "stale" } }));`).kind,
    ).toBe("unknown");
  },
);

it("invalidates a nested object whose descriptor changes", () => {
  expect(
    inspectOne(`function f(o) {
    Object.defineProperty(o.options, "channel", { enumerable: false });
    return o.options;
  } inspect(f({ options: { channel: "value" } }));`).kind,
  ).toBe("unknown");
});

it("retains definite member additions through forwarded arguments", () => {
  inspectFixture(
    `
    function g(p) { p.second = 2; return p; }
    function f(o) { o.first = 1; return g(o); }
    inspect(f({ keep: 1 }));
  `,
    (bindings, node) => {
      const value = bindings.evaluate(node.arguments[0]);
      expect([...bindings.members(value)].sort()).toEqual([
        "first",
        "keep",
        "second",
      ]);
      expect(bindings.unknownMembers(value)).toBe(0);
      return value;
    },
  );
});

it.each([
  "delete a[0]",
  'Object.defineProperty(a, "0", { enumerable: false })',
])("preserves enumerable rest indices after %s", (write) => {
  inspectFixture(
    `function f(...a) { ${write}; return {...a}; } inspect(f(1, 2));`,
    (bindings, node) => {
      const value = bindings.evaluate(node.arguments[0]);
      expect(bindings.members(value)).toEqual(["1"]);
      expect(bindings.unknownMembers(value)).toBe(0);
      return value;
    },
  );
});

it("does not extend a rest array for a nested member write", () => {
  expect(
    inspectOne(`
      function third(a, b, c) { return c; }
      function f(...a) {
        if (a[2]) a[2].x = 1;
        return third(...a, "fallback");
      }
      inspect(f({}, {}));
    `),
  ).toMatchObject({ kind: "literal", value: "fallback" });
});

it("does not apply a future prototype write to an earlier spread", () => {
  inspectFixture(
    `function f(o) {
      o.extra = 1;
      const before = {...o};
      o.__proto__ = prototype;
      return before;
    } inspect(f({keep: 1}));`,
    (bindings, node) => {
      const value = bindings.evaluate(node.arguments[0]);
      expect([...bindings.members(value)].sort()).toEqual(["extra", "keep"]);
      expect(bindings.unknownMembers(value)).toBe(0);
      return value;
    },
  );
});

it("loads modules through a loader parameter whose members a module writes", () => {
  expect(
    inspectOne(`(() => {
    const modules = {
      1(module) { module.exports = require("electron"); },
      2(module, exports, load) { load.p = "/"; inspect(load(1).ipcMain); }
    };
    function load(id) { const m = {exports:{}}; modules[id](m,m.exports,load); return m.exports; }
    load(2);
  })();`),
  ).toEqual(externalCandidate("electron", "ipcMain"));
});

it.each([
  [
    "a spread of a written element",
    `function g(a){return a} function f(...args){args[0]="real";return g(...args)} inspect(f("stale"));`,
  ],
  [
    "a spread after a written length",
    `function g(a,b){return b} function f(...args){args.length=1;return g(...args)} inspect(f("first","stale"));`,
  ],
  [
    "an index read after a written length",
    `function f(...args){args.length=0;return args[0]} inspect(f("stale"));`,
  ],
  [
    "an argument after a spread written past its end",
    `function g(a,b,c){return c} function f(...args){args[2]="added";return g(...args,"after")} inspect(f("first","second"));`,
  ],
])(
  "keeps a written rest parameter element unresolved for %s",
  (_name, source) => {
    expect(inspectOne(source).kind).toBe("unknown");
  },
);

it.each(['args[0]="real"', 'args[2]="added"', "args.handled=true"])(
  "spreads the rest parameter elements %s does not write",
  (write) => {
    expect(
      inspectOne(
        `function g(a,b){return b} function f(...args){${write};return g(...args)} inspect(f("first","kept"));`,
      ),
    ).toEqual({ kind: "literal", value: "kept" });
  },
);

// `delete` neither creates an element nor changes the array's length.
it.each([
  ["an index deleted past its end", "delete args[2]"],
  ["an index both deleted and read past its end", "delete args[5]; args[5]"],
])("positions an argument after a spread of %s", (_name, statement) => {
  expect(
    inspectOne(
      `function g(a,b,c){return c} function f(...args){${statement};return g(...args,"fallback")} inspect(f("first","second"));`,
    ),
  ).toEqual({ kind: "literal", value: "fallback" });
});

it("keeps an argument after a spread unresolved when an index is deleted and written past its end", () => {
  expect(
    inspectOne(
      `function g(a,b,c){return c} function f(...args){delete args[2];args[2]="added";return g(...args,"fallback")} inspect(f("first","second"));`,
    ).kind,
  ).toBe("unknown");
});

it.each([
  [
    "a written length",
    `function g(a,b){return b} function f(...args){args.length=2;return g(...args,"fallback")} inspect(f("first","second"));`,
  ],
  [
    "an index written past its end",
    `function g(a,b,c,d){return d} function f(...args){args[2]="added";return g(...args,"after")} inspect(f("first","second"));`,
  ],
  [
    "an unknown value",
    `function g(a,b){return b} function f(x){return g(...x,"fallback")} inspect(f(extraArguments));`,
  ],
  [
    "unknown length through a later rest parameter",
    `function k(a){return a} function h(x,...rest){return k(...rest,"after")} function f(...args){args.length=1;return h(...args)} inspect(f("first","second"));`,
  ],
])("does not position arguments after a spread of %s", (_name, source) => {
  expect(inspectOne(source).kind).toBe("unknown");
});

it("keeps argument positions after a spread of known length", () => {
  expect(
    inspectOne(
      `function g(a,b,c){return c} function f(...args){return g(...args,"after")} inspect(f("first","second"));`,
    ),
  ).toEqual({ kind: "literal", value: "after" });
  expect(
    inspectOne(
      `function g(a,b){return b} function f(x){return g(x,"kept")} inspect(f(extraArguments));`,
    ),
  ).toEqual({ kind: "literal", value: "kept" });
});

it.each([
  [
    "an unknown spread",
    `function k(a){return a} function h(x,...rest){return k(...rest,"app:ping")} function first(x){return x} inspect(h(first(...extraArguments)));`,
    "app:ping",
  ],
  [
    "an array of written length",
    `function pick(a,b){return b} function forward(...r){return pick(...r,"fallback")} function f(...a){a.length=0;return forward(a[0])} inspect(f("stale"));`,
    "fallback",
  ],
])(
  "passes one value selected from %s on as exactly one argument",
  (_name, source, expected) => {
    expect(inspectOne(source)).toEqual({ kind: "literal", value: expected });
  },
);

it("builds a parameter's written members once for every read and call", () => {
  const { parsed, resolver } = resolverFor(
    `function f(o){o.channel="real";o.extra=1;inspect(o);inspect(o)}`,
  );
  const fn = parsed.program.body[0];
  if (!t.isFunctionDeclaration(fn)) throw new Error("f declaration missing");
  const reads: t.Node[] = [];
  traverseJavaScriptAst(fn, {
    enter: (node) => {
      if (
        t.isCallExpression(node) &&
        t.isIdentifier(node.callee, { name: "inspect" }) &&
        node.arguments[0] !== undefined
      )
        reads.push(node.arguments[0]);
    },
  });
  const call = (argument: SymbolicValue) => {
    const env = resolver.bind(
      {
        kind: "function",
        node: fn,
        environment: { values: new Map() },
        origins: [],
      },
      [argument],
    );
    return reads.map((read) => {
      const value = resolver.evaluate(read, env);
      expect(resolver.evaluate(read, env)).toBe(value);
      return value;
    });
  };
  const record = (channel: string): SymbolicValue => ({
    kind: "record",
    values: new Map([["channel", { kind: "literal", value: channel }]]),
  });
  const [first, second] = call(record("stale"));
  const [other] = call(record("other"));
  const [merged, mergedAgain] = call({
    ...record("outer"),
    overwrittenMembers: new Set(["outer"]),
  });
  expect(first?.overwrittenMembers).toEqual(new Set(["channel", "extra"]));
  // Read-specific enumeration shares the same value-invalidation facts.
  expect(second?.overwrittenMembers).toBe(first?.overwrittenMembers);
  expect(other).not.toBe(first);
  expect(other?.overwrittenMembers).toBe(first?.overwrittenMembers);
  expect(merged?.overwrittenMembers).toEqual(
    new Set(["outer", "channel", "extra"]),
  );
  expect(mergedAgain?.overwrittenMembers).toBe(merged?.overwrittenMembers);
  expect(resolver.truncated).toBe(false);
});

it("does not substitute a lexical or var initializer before its source write", () => {
  for (const source of [
    `inspect(value); const value = require("electron");`,
    `function run() { inspect(value); var value = require("electron"); }`,
  ]) {
    const values = inspectedValues(source);
    expect(values).toHaveLength(1);
    const value = values[0];
    if (value === undefined) throw new Error("inspect call result missing");
    expect(value).toMatchObject({ kind: "unknown" });
  }
});

it("keeps function declarations hoisted and checks closures at invocation", () => {
  const inspected = inspectedValues(`
    inspect(read);
    function read() { return value; }
    function localRead() {
      const local = require("electron");
      return local;
    }
    const closure = () => value;
    const value = require("electron");
    inspect(closure());
    inspect(localRead());
  `);
  expect(inspected[0]).toMatchObject({ kind: "function" });
  expect(inspected[1]).toEqual(externalCandidate("electron"));
  expect(inspected[2]).toEqual(externalCandidate("electron"));
});

// Compiled `enum Channel { Ping = "app:ping", Retries = 3 }` from tsc 7.0.2
// (CommonJS), Babel 8.0.7 with its TypeScript and CommonJS transforms, esbuild
// 0.28.2, and esbuild's minifier over tsc and Babel output. Whitespace and the
// minified enum binding's name are normalized.
const tscEnum = `var Channel;
(function (Channel) {
    Channel["Ping"] = "app:ping";
    Channel[Channel["Retries"] = 3] = "Retries";
})(Channel || (Channel = {}));`;
const babelEnum = `var Channel = /*#__PURE__*/function (Channel) {
  Channel["Ping"] = "app:ping";
  Channel[Channel["Retries"] = 3] = "Retries";
  return Channel;
}(Channel || {});`;
// The same enums under `export enum`, stored on the CommonJS exports object.
const exportedTscEnum = tscEnum.replace(
  "(Channel = {})",
  "(exports.Channel = Channel = {})",
);
const exportedBabelEnum = babelEnum
  .replace("var Channel =", "let Channel = exports.Channel =")
  .replace("(Channel || {})", "({})");

it.each([
  ["tsc", tscEnum],
  [
    "minified tsc",
    `var Channel;(function(e){e.Ping="app:ping",e[e.Retries=3]="Retries"})(Channel||(Channel={}));`,
  ],
  ["Babel", babelEnum],
  [
    "minified Babel",
    `var Channel=(function(e){return e.Ping="app:ping",e[e.Retries=3]="Retries",e})(Channel||{});`,
  ],
  [
    "esbuild",
    `var Channel = /* @__PURE__ */ ((Channel2) => {
  Channel2["Ping"] = "app:ping";
  Channel2[Channel2["Retries"] = 3] = "Retries";
  return Channel2;
})(Channel || {});`,
  ],
  [
    "minified esbuild",
    `var Channel=(e=>(e.Ping="app:ping",e[e.Retries=3]="Retries",e))(Channel||{});`,
  ],
])("reads %s enum members after their initializer", (_emitter, source) => {
  const [ping, retries, reverse, missing] = inspectedValues(`${source}
    inspect(Channel.Ping); inspect(Channel.Retries);
    inspect(Channel[3]); inspect(Channel.Missing);`);
  expect(ping).toEqual({ kind: "literal", value: "app:ping" });
  expect(retries).toEqual({ kind: "literal", value: 3 });
  expect(reverse).toEqual({ kind: "literal", value: "Retries" });
  expect(missing).toMatchObject({ kind: "unknown" });
});

it("reads a function-local enum only after its initializer", () => {
  const values = inspectedValues(`function run() {
      inspect(Channel.Ping);
      ${tscEnum}
      return Channel.Ping;
    }
    inspect(run());`);
  expect(values).toEqual([
    expect.objectContaining({ kind: "unknown" }),
    { kind: "literal", value: "app:ping" },
  ]);
});

it("keeps an enum read before its initializer unresolved", () => {
  const { resolver, values } = inspectFixture(`inspect(Channel);\n${tscEnum}`);
  expect(values).toEqual([
    {
      kind: "unknown",
      reason: "initializer not available at this read",
    },
  ]);
  expect(resolver.unresolved).toBe(true);
});

it.each([
  ["a later member write", `${tscEnum}\nChannel.Ping = "app:other";`],
  ["a dynamic member write", `${tscEnum}\nChannel[key] = "app:other";`],
  ["a deleted member", `${babelEnum}\ndelete Channel.Ping;`],
  ["a compound member write", `${babelEnum}\nChannel.Ping += "-other";`],
  [
    "a defined member",
    `${babelEnum}\nObject.defineProperty(Channel, "Ping", { value: "app:other" });`,
  ],
  ["a reassignment", `${babelEnum}\nChannel = other;`],
  [
    "a member write in a function that receives the enum",
    `${tscEnum}\nfunction mutate(value) { value.Ping = "app:other"; }\nmutate(Channel);`,
  ],
  [
    "a member write in a function that receives the Babel enum",
    `${babelEnum}\nfunction mutate(value) { value.Ping = "app:other"; }\nmutate(Channel);`,
  ],
  [
    "an assigning call",
    `${tscEnum}\nObject.assign(Channel, { Ping: "app:other" });`,
  ],
  [
    "a defined member under a dynamic key",
    `${babelEnum}\nObject.defineProperty(Channel, key, { value: "app:other" });`,
  ],
  [
    "a member write through an alias",
    `${tscEnum}\nconst alias = Channel;\nalias.Ping = runtimeChannel;`,
  ],
  [
    "a merged declaration",
    `${tscEnum}\n(function (Channel) { Channel["Other"] = "app:other"; })(Channel || (Channel = {}));`,
  ],
  ["a computed key", tscEnum.replace(`Channel["Ping"]`, "Channel[key]")],
  [
    "a store through a setter around the Babel initializer",
    `const holder = { set E(value) { value.Ping = "app:other"; } };\n${babelEnum
      .replace("var Channel =", "var Channel = holder.E =")
      .replace("(Channel || {})", "({})")}`,
  ],
  [
    "a store through a setter around the tsc object",
    `const holder = { set E(value) { value.Ping = "app:other"; } };\n${tscEnum.replace(
      "(Channel = {})",
      "(holder.E = Channel = {})",
    )}`,
  ],
  ["a tsc export store", exportedTscEnum],
  ["a Babel export store", exportedBabelEnum],
  [
    "a setter on the exports object around the Babel initializer",
    `Object.defineProperty(exports, "Channel", { set(value) { value.Ping = "app:other"; } });\n${exportedBabelEnum}`,
  ],
  [
    "a setter on the exports object around the tsc object",
    `Object.defineProperty(exports, "Channel", { set(value) { Object.defineProperty(value, "Ping", { get: () => "app:other", set() {} }); } });\n${exportedTscEnum}`,
  ],
  [
    "a fixed key whose expression writes a member",
    tscEnum.replace(
      `] = "Retries";`,
      `] = "Retries";\n    Channel[void (Channel.Ping = "app:other")] = "ignored";`,
    ),
  ],
  ["a computed value", babelEnum.replace(`"app:ping"`, `prefix + "ping"`)],
  [
    "another body statement",
    tscEnum.replace(`] = "Retries";`, `] = "Retries"; register(Channel);`),
  ],
  [
    "a write to another object",
    tscEnum.replace(`Channel["Ping"]`, "other.Ping"),
  ],
  ["a supplied object", babelEnum.replace("(Channel || {})", "(base)")],
  [
    "another returned value",
    babelEnum.replace("return Channel;", "return other;"),
  ],
  ["a conditional tsc initializer", `if (flag) {\n${tscEnum}\n}`],
  ["a conditional Babel initializer", `if (flag) {\n${babelEnum}\n}`],
  [
    "an initializer in another function",
    `var Channel;\nfunction init() {\n${tscEnum.replace("var Channel;", "")}\n}\ninit();`,
  ],
])("keeps an enum member unresolved with %s", (_name, source) => {
  const value = inspectOne(`${source}\ninspect(Channel.Ping);`);
  expect(
    symbolicVariants(value).filter(({ kind }) => kind !== "unknown"),
  ).toEqual([]);
});

it.each([
  ["tsc", tscEnum],
  ["Babel", babelEnum],
])(
  "reads %s enum members before a later call receives the enum",
  (_emitter, source) => {
    expect(
      inspectOne(`${source}\ninspect(Channel.Ping);\nregister(Channel);`),
    ).toEqual({ kind: "literal", value: "app:ping" });
  },
);

it("keeps a synchronous cross-function callback before initialization unresolved", () => {
  const { parsed, resolver } = resolverFor(`function outer() {
      const value = require("electron");
      return use(() => value);
    }
    function use(callback) { return callback(); }
    inspect(outer());`);
  const outer = parsed.program.body.find(
    (statement): statement is t.FunctionDeclaration =>
      t.isFunctionDeclaration(statement) && statement.id?.name === "outer",
  );
  const outerCall = parsed.program.body.find(
    (statement): statement is t.ExpressionStatement =>
      t.isExpressionStatement(statement) &&
      t.isCallExpression(statement.expression) &&
      t.isIdentifier(statement.expression.callee, { name: "inspect" }),
  );
  if (!outer || !outerCall || !t.isCallExpression(outerCall.expression))
    throw new Error("outer fixture missing");
  const invocation = outer.body.body.find(
    (statement): statement is t.ReturnStatement =>
      t.isReturnStatement(statement),
  );
  if (!invocation || !t.isCallExpression(invocation.argument))
    throw new Error("synchronous callback call missing");
  const result = resolver.evaluate(
    invocation.argument,
    resolver.bind(
      {
        kind: "function",
        node: outer,
        environment: { values: new Map() },
        origins: [],
      },
      [],
      outerCall.expression,
    ),
  );
  expect(result).toMatchObject({ kind: "unknown" });
});

it("uses completed activation provenance for a returned closure", () => {
  const result = inspectOne(`inspect(use(outer()));
    function use(callback) { return callback(); }
    function outer() {
      const value = require("electron");
      return () => value;
    }`);
  expect(result).toEqual(externalCandidate("electron"));
});

it("does not treat statements after a returned closure as initialized", () => {
  const result = inspectOne(`inspect(outer()());
    function outer() {
      return () => value;
      const value = require("electron");
    }`);
  expect(result).toMatchObject({ kind: "unknown" });
});

it("does not treat statements after a returned module factory as initialized", () => {
  const result = inspectOne(`(() => {
    const modules = {
      5(module, exports) {
        exports.read = () => electron;
        return;
        const electron = require("electron");
      },
      9(module, exports, load) { const helper = load(5); inspect(helper.read()); }
    };
    function load(id) { const m={exports:{}}; modules[id](m,m.exports,load); return m.exports; }
    load(9);
  })();`);
  expect(result).toMatchObject({ kind: "unknown" });
});

it("retains the guard on a factory's completed fallthrough activation", () => {
  const value = inspectOne(`(() => {
    const modules = {
      5(module, exports) {
        { if (flag) return; }
        const electron = require("electron");
        exports.read = () => electron;
      },
      9(module, exports, load) { inspect(load(5).read()); }
    };
    function load(id) { const m={exports:{}}; modules[id](m,m.exports,load); return m.exports; }
    load(9);
  })();`);
  const electron = symbolicVariants(value).filter(
    (variant) => variant.kind === "external",
  );
  expect(electron).toHaveLength(1);
  expect(electron[0]).toMatchObject({
    path: ["electron"],
    conditions: expect.arrayContaining([
      {
        node: expect.objectContaining({ type: "Identifier", name: "flag" }),
        positive: false,
      },
    ]),
  });
  expect(
    symbolicVariants(value).some((variant) => variant.kind === "unknown"),
  ).toBe(true);
});

it("shares completed factory control flow across repeated loads within one analysis", () => {
  const { parsed, resolver } = resolverFor(`(() => {
    const modules = {
      5(module, exports) { if (flag) return; exports.value = 42; },
      9(module, exports, load) { ${"inspect(load(5));".repeat(64)} }
    };
    function load(id) { const m={exports:{}}; modules[id](m,m.exports,load); return m.exports; }
    load(9);
  })();`);
  const evaluated = vi.spyOn(resolver, "evaluate");
  const results: SymbolicValue[] = [];
  traverseJavaScriptAst(parsed.program, {
    enter: (node) => {
      if (
        t.isCallExpression(node) &&
        t.isIdentifier(node.callee, { name: "inspect" })
      )
        results.push(resolver.evaluate(node.arguments[0]));
    },
  });
  expect(results).toHaveLength(64);
  const variants = symbolicVariants(results[0]!);
  expect(variants).toHaveLength(2);
  expect(variants).toEqual(
    expect.arrayContaining(
      [true, false].map((positive) =>
        expect.objectContaining({
          kind: "namespace",
          conditions: expect.arrayContaining([
            {
              node: expect.objectContaining({
                type: "Identifier",
                name: "flag",
              }),
              positive,
            },
          ]),
        }),
      ),
    ),
  );
  for (const result of results) {
    const actual = symbolicVariants(result);
    expect(actual).toHaveLength(variants.length);
    actual.forEach((variant, index) => expect(variant).toBe(variants[index]));
  }
  expect(
    evaluated.mock.calls.filter(([node]) =>
      t.isIdentifier(node, { name: "flag" }),
    ),
  ).toHaveLength(1);
  expect(resolver.truncated).toBe(false);
});

it("bounds predicate expansion across many conditional factory exits", () => {
  const { resolver, values } = inspectFixture(`(() => {
    const modules = {
      5(module, exports) { ${"if (flag) return;".repeat(1_600)} exports.value = 42; },
      9(module, exports, load) { inspect(load(5)); }
    };
    function load(id) { const m={exports:{}}; modules[id](m,m.exports,load); return m.exports; }
    load(9);
  })();`);
  expect(resolver.truncated).toBe(true);
  expect(values.flatMap(symbolicVariants)).toContainEqual(
    expect.objectContaining({
      kind: "unknown",
      reason: expect.stringContaining("resource limit"),
    }),
  );
});

it("does not borrow an unrelated activation's namespace read boundary", () => {
  const { parsed, resolver, values } = inspectFixture(`(() => {
    const modules = {5(module,exports){exports.stop=true;inspect(exports);if(exports.stop)return;}};
    function load(id){const m={exports:{}};modules[id](m,m.exports,load);return m.exports;}
    load(5);
  })();`);
  const namespace = values[0];
  if (namespace?.kind !== "namespace")
    throw new Error("namespace fixture missing");
  let read: t.MemberExpression | undefined;
  traverseJavaScriptAst(parsed.program, {
    enter: (node) => {
      if (t.isIfStatement(node) && t.isMemberExpression(node.test))
        read = node.test;
    },
  });
  if (read === undefined) throw new Error("namespace read fixture missing");
  expect(
    resolver.property(namespace, "stop", {
      node: read,
      environment: namespace.environment,
    }),
  ).toMatchObject({ kind: "literal", value: true });
  expect(
    resolver.property(namespace, "stop", {
      node: read,
      environment: { ...namespace.environment, activation: {} },
    }),
  ).toMatchObject({
    kind: "unknown",
    reason: "module export read boundary is unavailable",
  });
  expect(resolver.truncated).toBe(false);
});

it("treats known symbolic records and loaders as truthy", () => {
  expect(symbolicTruth({ kind: "record", values: new Map() })).toBe(true);
  expect(symbolicTruth({ kind: "loader", modules: new Map() })).toBe(true);
  expect(
    symbolicTruth({
      kind: "union",
      values: [
        { kind: "record", values: new Map() },
        { kind: "loader", modules: new Map() },
      ],
    }),
  ).toBe(true);
});

it("retains branch predicates on conditionally selected wrapper functions", () => {
  const value = inspectOne(`
    const selected = enabled
      ? () => navigator.clipboard.writeText("yes")
      : () => navigator.clipboard.writeText("no");
    inspect(selected);
  `);
  const functions = symbolicVariants(value).filter(
    (candidate) => candidate.kind === "function",
  );
  expect(functions).toHaveLength(2);
  expect(functions.map((fn) => fn.conditions?.[0]?.positive)).toEqual([
    true,
    false,
  ]);
});

it("retains fallthrough return guards after a one-sided early return", () => {
  const value = inspectOne(`
    function choose() {
      if (enabled) return () => navigator.clipboard.writeText("early");
      return () => navigator.clipboard.writeText("late");
    }
    inspect(choose());
  `);
  const functions = symbolicVariants(value).filter(
    (candidate) => candidate.kind === "function",
  );
  expect(functions).toHaveLength(2);
  expect(functions[0]).toMatchObject({ conditions: [{ positive: true }] });
  expect(functions[1]).toMatchObject({ conditions: [{ positive: false }] });
});

it("composes fallthrough guards across successive conditional returns", () => {
  const value = inspectOne(`
    function choose() {
      if (first) return () => navigator.clipboard.writeText("first");
      if (second) return () => navigator.clipboard.writeText("second");
      return () => navigator.clipboard.writeText("last");
    }
    inspect(choose());
  `);
  const functions = symbolicVariants(value).filter(
    (candidate) => candidate.kind === "function",
  );
  expect(functions).toHaveLength(3);
  expect(functions[0]?.conditions?.map(({ positive }) => positive)).toEqual([
    true,
  ]);
  expect(functions[1]?.conditions?.map(({ positive }) => positive)).toEqual([
    false,
    true,
  ]);
  expect(functions[2]?.conditions?.map(({ positive }) => positive)).toEqual([
    false,
    false,
  ]);
});

it.each([
  ["while", 'inspect((() => { while (flag) { return "loop"; } })());'],
  ["for", 'inspect((() => { for (;;) { return "forever"; } })());'],
  ["try", 'inspect((() => { try { return "try"; } finally {} })());'],
  [
    "switch",
    'inspect((() => { switch (x) { default: return "switch"; } })());',
  ],
])(
  "keeps unsupported %s return control flow explicitly unknown",
  (_name, source) => {
    const value = inspectOne(source);
    expect(
      symbolicVariants(value).some((variant) => variant.kind === "unknown"),
    ).toBe(true);
    expect(value).not.toEqual({ kind: "literal", value: undefined });
  },
);

it("preserves later returns with unresolved conditions after unsupported return flow", () => {
  const variants = symbolicVariants(
    inspectOne(`inspect((() => {
      while (flag) { return "inside"; }
      return "after";
    })());`),
  );

  expect(variants.some((variant) => variant.kind === "unknown")).toBe(true);
  expect(variants).toContainEqual(
    expect.objectContaining({
      kind: "literal",
      value: "after",
      conditionUnresolved: true,
    }),
  );
});

it("does not treat loops without owned returns as unknown return flow", () => {
  expect(
    inspectOne(`inspect((() => {
      while (flag) { work(); }
      return "after";
    })());`),
  ).toEqual({ kind: "literal", value: "after" });
});

it("does not treat nested-function returns as wrapper return flow", () => {
  expect(
    inspectOne(`inspect((() => {
      try { function nested() { return "inner"; } }
      catch {}
      return "outer";
    })());`),
  ).toEqual({ kind: "literal", value: "outer" });
});

it("marks return guards unresolved when a nested join cannot be represented", () => {
  const value = inspectOne(`
    function choose() {
      if (enabled) {
        if (other) return () => navigator.clipboard.writeText("early");
      }
      return () => navigator.clipboard.writeText("late");
    }
    inspect(choose());
  `);
  const functions = symbolicVariants(value).filter(
    (candidate) => candidate.kind === "function",
  );
  expect(functions).toHaveLength(2);
  expect(functions[1]).toMatchObject({ conditionUnresolved: true });
});

it.each([
  [
    "duplicate literal keys use the last value",
    `const object = { value: "first", value: "last" }; inspect(object.value);`,
    { kind: "literal", value: "last" },
  ],
  [
    "a final accessor is unknown",
    `const object = { value: "first", get value() { return "accessor"; } }; inspect(object.value);`,
    { kind: "unknown", reason: "accessor property" },
  ],
  [
    "a later literal overwrites an accessor",
    `const object = { get value() { return "accessor"; }, value: "last" }; inspect(object.value);`,
    { kind: "literal", value: "last" },
  ],
  [
    "a later unknown computed key can overwrite an earlier value",
    `const object = { value: "known", [dynamic]: "other" }; inspect(object.value);`,
    { kind: "unknown", reason: "dynamic property overwrite" },
  ],
  [
    "a later static key overrides an earlier unknown computed key",
    `const object = { [dynamic]: "other", value: "last" }; inspect(object.value);`,
    { kind: "literal", value: "last" },
  ],
  [
    "a known spread can override an earlier static value",
    `const replacement = { value: "spread" }; const object = { value: "first", ...replacement }; inspect(object.value);`,
    { kind: "literal", value: "spread" },
  ],
] as const)("resolves object properties when %s", (_case, source, expected) => {
  expect(inspectOne(source)).toEqual(expected);
});

it("propagates branch guards through object properties and function calls", () => {
  const inspected = inspectedValues(`
    const direct = flag
      ? { action: () => navigator.clipboard.writeText("direct-yes") }
      : { action: () => navigator.clipboard.writeText("direct-no") };
    function choose() {
      return flag
        ? () => navigator.clipboard.writeText("call-yes")
        : () => navigator.clipboard.writeText("call-no");
    }
    const called = { action: choose() };
    inspect(direct.action);
    inspect(called.action);
  `);
  expect(inspected).toHaveLength(2);
  for (const value of inspected) {
    const functions = symbolicVariants(value).filter(
      (candidate) => candidate.kind === "function",
    );
    expect(functions).toHaveLength(2);
    expect(functions.map((fn) => fn.conditions?.[0]?.positive)).toEqual([
      true,
      false,
    ]);
  }
});

it("completes a loaded module past a very large array without stack overflow", () => {
  const parsed = parseJavaScriptSource(`(() => {
    const modules = {
      4(module) {
        module.exports = { table: [0] };
        if (module) { return; }
        return;
      },
      8(module, exports, load) { const dep = load(4); inspect(dep); }
    };
    function load(id) { const m = {exports:{}}; modules[id](m,m.exports,load); return m.exports; }
    load(8);
  })();`);
  if (parsed === null) throw new Error("symbolic source fixture did not parse");
  const arrays: t.ArrayExpression[] = [];
  const bareReturns: t.ReturnStatement[] = [];
  let inspectCall: t.CallExpression | undefined;
  traverseJavaScriptAst(parsed.program, {
    enter: (node) => {
      if (t.isArrayExpression(node)) arrays.push(node);
      if (t.isReturnStatement(node) && node.argument == null)
        bareReturns.push(node);
      if (
        t.isCallExpression(node) &&
        t.isIdentifier(node.callee, { name: "inspect" })
      )
        inspectCall = node;
    },
  });
  for (const array of arrays)
    array.elements = Array.from({ length: 1_000_000 }, () =>
      t.numericLiteral(0),
    );
  const earliestReturn = bareReturns.toSorted(
    (left, right) => (left.start ?? 0) - (right.start ?? 0),
  )[0];
  const inspected = inspectCall?.arguments[0];
  if (earliestReturn === undefined || inspected === undefined)
    throw new Error("symbolic source fixture is missing its probes");

  const state = completeSemanticSteps(
    indexJavaScriptBindingsSteps(parsed.program),
  );
  const resolver = new JavaScriptSymbolicBindings(state, parsed.program);
  const namespace = symbolicVariants(resolver.evaluate(inspected)).find(
    (variant) => variant.kind === "namespace",
  );
  if (namespace?.kind !== "namespace")
    throw new Error("loaded module namespace missing");
  expect(namespace.environment.completedAt).toBe(earliestReturn);
});

it("keeps async call objects truthy and unwraps only awaited results", () => {
  const values = inspectedValues(`async function flag(){return false;}
    inspect(flag()); inspect(!flag()); inspect(flag() ?? true);
    inspect(await flag()); inspect(flag() || false);`);
  expect(values[0]).toMatchObject({
    kind: "promise",
    value: { kind: "literal", value: false },
  });
  expect(values[1]).toMatchObject({ kind: "literal", value: false });
  expect(values[2]?.kind).toBe("promise");
  expect(values[3]).toMatchObject({ kind: "literal", value: false });
  expect(values[4]?.kind).toBe("promise");
});

it("does not execute generator bodies to resolve initial calls", () => {
  const { resolver, values } = inspectFixture(`function* flag(){return false;}
    async function* asyncFlag(){return false;}
    inspect(flag()); inspect(!flag()); inspect(asyncFlag()); inspect(flag() ?? false);`);
  expect(values.map((value) => value.kind)).toEqual([
    "iterator",
    "literal",
    "iterator",
    "iterator",
  ]);
  expect(values[1]).toMatchObject({ kind: "literal", value: false });
  expect(resolver.unresolved).toBe(false);
});

it("preserves captured initialization through async and forwarding returns", () => {
  const { resolver, values } = inspectFixture(`function outer(){
    const electron=require("electron");
    async function capture(){return ()=>electron.ipcMain;}
    return capture();
  }
  async function forward(){return outer();}
  inspect(await forward());`);
  const fn = values[0];
  expect(fn?.kind).toBe("function");
  if (fn?.kind !== "function") throw new Error("awaited closure missing");
  expect(resolver.evaluate(fn.node.body, resolver.bind(fn, []))).toMatchObject({
    kind: "external",
    path: ["electron", "ipcMain"],
  });
  expect(fn.origins.length).toBeGreaterThan(0);
});

it.each([
  "function* value(){return false;}",
  "async function value(){return false;}",
])(
  "keeps opaque call-result member access explicitly unresolved: %s",
  (declaration) => {
    const { resolver, values } = inspectFixture(
      `${declaration}inspect(value().next);`,
    );
    expect(values[0]).toMatchObject({
      kind: "unknown",
      reason: expect.stringContaining("members are not modeled"),
    });
    expect(resolver.unresolved).toBe(true);
  },
);

it.each([
  ["unknown spread", `{value:require("electron"),...input}`, "unknown"],
  ["unknown descriptor", `input`, "unknown"],
  ["negative number spread", `{value:require("electron"),...-1}`, "external"],
  ["negative bigint spread", `{value:require("electron"),...-1n}`, "external"],
  [
    "ordinary method value",
    `{value(){return require("electron")}}`,
    "function",
  ],
  ["null prototype", `{__proto__:null,value:require("electron")}`, "external"],
  [
    "ignored primitive prototype",
    `{__proto__:0,value:require("electron")}`,
    "external",
  ],
  [
    "function spread",
    `{value:require("electron"),...function(){}}`,
    "external",
  ],
  ["regexp spread", `{value:require("electron"),.../x/}`, "external"],
  [
    "interpolated string spread",
    '{value:require("electron"),...`x${input}`}',
    "external",
  ],
  ["empty array spread", `{value:require("electron"),...[]}`, "external"],
  ["array spread", `{value:require("electron"),...[1]}`, "external"],
  ["sparse array spread", `{value:require("electron"),...[,1]}`, "external"],
  [
    "unknown iterable array spread",
    `{value:require("electron"),...[...input]}`,
    "external",
  ],
  [
    "patched defineProperty",
    `{get:()=>replacement}`,
    "external",
    "Object.defineProperty=()=>{};",
  ],
  [
    "literal-return no-op replacement",
    `{enumerable:true}`,
    "external",
    "Object.defineProperty=(_target,_key)=>0;",
  ],
  [
    "successive no-op replacements",
    `{enumerable:true}`,
    "external",
    "Object.defineProperty=()=>{};Object.defineProperty=()=>{};",
  ],
  [
    "literal stub with effectful parameter binding",
    `{enumerable:true}`,
    "unknown",
    "Object.defineProperty=(target=mutate())=>0;",
  ],
  [
    "mixed getter and spread value",
    `{get:()=>0,...{value:require("electron")}}`,
    "unknown",
  ],
  [
    "mixed setter and value",
    `{value:require("electron"),set:()=>{}}`,
    "unknown",
  ],
  [
    "erased descriptor assertion",
    `({value:require("electron")} as const)`,
    "external",
  ],
  ["string spread", `{value:require("electron"),..."x"}`, "external"],
  ["accessor getter", `{get(){return replacement}}`, "unknown"],
  ["accessor setter", `{set(value){replacement=value}}`, "unknown"],
  ["absent accessor", `{get:undefined}`, "unknown"],
  ["unknown key", `{value:require("electron"),[key]:replacement}`, "unknown"],
  [
    "getter",
    `{value:require("electron"),get value(){return replacement}}`,
    "unknown",
  ],
  [
    "unknown spread may supply accessors",
    `{...input,value:require("electron")}`,
    "unknown",
  ],
  [
    "known spread before value",
    `{...{enumerable:true},value:require("electron")}`,
    "external",
  ],
  ["null spread", `{value:require("electron"),...null}`, "external"],
  ["undefined spread", `{value:require("electron"),...undefined}`, "external"],
  ["void spread", `{value:require("electron"),...void 0}`, "external"],
  [
    "shadowed undefined",
    `{value:require("electron"),...undefined}`,
    "unknown",
    "const undefined=input;",
  ],
  ["unchanged value", `{enumerable:true}`, "external"],
])(
  "preserves effective descriptor value uncertainty for %s",
  (_name, descriptor, kind, setup = "") => {
    const value = inspectOne(`(() => {
      const modules = {
        1(module,exports) {
          ${setup}
          exports.api = require("electron");
          Object.defineProperty(exports,"api",${descriptor});
        },
        2(module,exports,load) { inspect(load(1).api); }
      };
      function load(id) {const m={exports:{}};modules[id](m,m.exports,load);return m.exports;}
      load(2);
    })();`);
    expect(value.kind).toBe(kind);
    if (kind === "external")
      expect(value).toEqual(externalCandidate("electron"));
  },
);

it("reads a literal prototype only from its actual prototype setter", () => {
  expect(
    inspectOne('inspect(({ordinary:require("electron")}).__proto__);').kind,
  ).toBe("unknown");
  expect(
    inspectOne(
      'inspect(({__proto__:require("electron"),ordinary:1}).__proto__);',
    ),
  ).toEqual(externalCandidate("electron"));
});

it.each(["local", "outer"])(
  "does not resurrect an export when the intrinsic changes %s after replacement",
  (position) => {
    const value = inspectOne(`(() => {
    const modules = {
      1(module,exports) {
        exports.api = require("electron");
        Object.defineProperty(exports,"api",{value:null});
        ${position === "local" ? "Object.defineProperty=()=>{};" : ""}
      },
      2(module,exports,load) {inspect(load(1).api);}
    };
    function load(id){const m={exports:{}};modules[id](m,m.exports,load);return m.exports;}
    load(2);
    ${position === "outer" ? "Object.defineProperty=()=>{};" : ""}
  })();`);
    expect(value.kind).not.toBe("external");
  },
);

it("does not preserve a sender through a possibly mutating intrinsic replacement", () => {
  const value = inspectOne(`(() => {
    const modules={
      1(module,exports){exports.api=require("electron");Object.defineProperty=(target,key)=>{target[key]=null;};Object.defineProperty(exports,"api",{value:require("electron")});},
      2(module,exports,load){inspect(load(1).api);}
    };
    function load(id){const m={exports:{}};modules[id](m,m.exports,load);return m.exports;}load(2);
  })();`);
  expect(value.kind).toBe("unknown");
});

it("keeps a possibly repeated factory's native descriptor value unknown", () => {
  const value = inspectOne(`(() => {
    const modules={
      1(module,exports){exports.api=null;Object.defineProperty(exports,"api",{value:require("electron")});Object.defineProperty=()=>{};},
      2(module,exports,load){inspect(load(1).api);}
    };
    function load(id){const m={exports:{}};modules[id](m,m.exports,load);return m.exports;}load(2);
  })();`);
  expect(value.kind).toBe("unknown");
});

it("bounds recursion when spreading a self-recursive call result and querying properties", () => {
  const { resolver, values } = inspectFixture(
    `function f(o) { const stay = f(o); return { ...stay, c: stay.sc.startsWith("k") }; }
     inspect(f({}));`,
    (bindings, node) => {
      const obj = bindings.evaluate(node.arguments[0]);
      const sc = bindings.property(obj, "sc");
      const c = bindings.property(obj, "c");
      const members = bindings.members(obj);
      const unknownMembers = bindings.unknownMembers(obj);
      expect(sc.kind).toBe("unknown");
      expect(c.kind).toBe("unknown");
      expect(members).toContain("c");
      expect(unknownMembers).toBeGreaterThan(0);
      return obj;
    },
  );
  expect(values).toHaveLength(1);
  expect(resolver.truncated).toBe(true);
});

it("evaluates finite recursion across returned closures and object arguments to literal results", () => {
  const closureResult = inspectOne(`
    function make(flag) { return function step() { return flag ? { next: make(false)() } : { value: "end" }; }; }
    inspect(make(true)().next.value);
  `);
  expect(closureResult).toMatchObject({ kind: "literal", value: "end" });

  const stepResult = inspectOne(`
    function f(step) { return step ? { next: f(step.next) } : { value: "end" }; }
    inspect(f({ next: { next: null } }).next.next.value);
  `);
  expect(stepResult).toMatchObject({ kind: "literal", value: "end" });
});

it("bounds recursion with fresh arguments while preserving own stable members", () => {
  const { resolver, values } = inspectFixture(
    `function grow(value) { return { ...grow({ value }), stable: 1 }; }
     inspect(grow(null));`,
    (bindings, node) => {
      const obj = bindings.evaluate(node.arguments[0]);
      const stable = bindings.property(obj, "stable");
      const members = bindings.members(obj);
      const unknownMembers = bindings.unknownMembers(obj);
      expect(stable).toMatchObject({ kind: "literal", value: 1 });
      expect(members).toContain("stable");
      expect(unknownMembers).toBeGreaterThan(0);
      // A bounded recursive read must restore depth for a later independent read.
      expect(bindings.property(obj, "stable")).toMatchObject({
        kind: "literal",
        value: 1,
      });
      return obj;
    },
  );
  expect(values).toHaveLength(1);
  expect(resolver.truncated).toBe(true);
});

it("keeps repeated cached queries within an independent depth budget", () => {
  const { resolver, values } = inspectFixture(
    'const shared = { value: "end" }; inspect(shared);',
    (bindings, node) => {
      for (let index = 0; index < 256; index += 1) {
        const value = bindings.property(
          bindings.evaluate(node.arguments[0]),
          "value",
        );
        expect(value).toMatchObject({ kind: "literal", value: "end" });
      }
      return bindings.evaluate(node.arguments[0]);
    },
  );
  expect(values).toHaveLength(1);
  expect(resolver.truncated).toBe(false);
});

it.each([
  ["a later const binding", 'const api = require("electron");', "external"],
  [
    "a reassigned binding",
    'let api = require("electron"); globalThis.reset = () => { api = null; };',
    "unknown",
  ],
])(
  "reads a Webpack export getter of %s through a re-export getter",
  (_name, binding, kind) => {
    const value = inspectOne(`(() => {
      var modules = {
        2: (module, exports, load) => { load.d(exports, { api: () => api }); ${binding} },
        3: (module, exports, load) => { load.d(exports, { api: () => source.api }); var source = load(2); },
        4: (module, exports, load) => { inspect(load(3).api); },
      };
      function load(id) { var module = { exports: {} }; modules[id](module, module.exports, load); return module.exports; }
      load.d = (exports, definition) => { for (var key in definition) load.o(definition, key) && !load.o(exports, key) && Object.defineProperty(exports, key, { enumerable: true, get: definition[key] }); };
      load.o = (object, key) => Object.prototype.hasOwnProperty.call(object, key);
      load(4);
    })();`);
    expect(value.kind).toBe(kind);
    if (kind === "external")
      expect(value).toEqual({
        kind: "external",
        loaderAuthority: "candidate",
        path: ["electron"],
      });
  },
);

it("retains each external selection guard once across deep member reads", () => {
  const { parsed, resolver } = resolverFor("if (guard) {};");
  const condition = { node: parsed.program.body[0]!, positive: true as const };
  let value: SymbolicValue = {
    kind: "external",
    path: ["electron"],
    loaderAuthority: "candidate",
    conditions: [condition],
  };
  for (let index = 0; index < 32; index++) {
    value = resolver.property(value, `member${index}`);
  }
  expect(value).toMatchObject({
    kind: "external",
    loaderAuthority: "candidate",
    conditions: [condition],
  });
  expect(resolver.truncated).toBe(false);
});

it.each([
  [
    "module property after replacement",
    'module.exports={api:null};module.exports.api=require("electron");',
    externalCandidate("electron"),
  ],
  [
    "module property overwritten after replacement",
    'module.exports={api:require("electron")};module.exports.api=null;',
    { kind: "literal", value: null },
  ],
  [
    "detached exports property",
    'module.exports={api:null};exports.api=require("electron");',
    { kind: "literal", value: null },
  ],
  [
    "rebound exports parameter",
    'module.exports={api:null};exports={api:require("electron")};',
    { kind: "literal", value: null },
  ],
  [
    "identity-preserving module write",
    'module.exports=module.exports;exports.api=require("electron");',
    externalCandidate("electron"),
  ],
  [
    "identity-preserving original exports write",
    'module.exports=exports;exports.api=require("electron");',
    externalCandidate("electron"),
  ],
  [
    "reconnected exports parameter",
    'module.exports={api:null};exports=module.exports;exports.api=require("electron");',
    externalCandidate("electron"),
  ],
  [
    "rebound module parameter",
    'module={exports:{}};module.exports.api=require("electron");',
    { kind: "unknown", reason: "ambiguous export writes" },
  ],
] as const)("retains namespace write order for %s", (_name, body, expected) => {
  const value = inspectOne(`(() => {
    const modules={
      1(module,exports){${body}},
      2(module,exports,load){inspect(load(1).api);}
    };
    function load(id){const m={exports:{}};modules[id](m,m.exports,load);return m.exports;}
    load(2);
  })();`);
  expect(value).toEqual(expected);
});

it("lists members added to the public module object after its replacement", () => {
  const { resolver, values } = inspectFixture(`(() => {
    const modules={
      1(module,exports){module.exports={first:1};module.exports.later=2;exports.detached=3;},
      2(module,exports,load){inspect(load(1));}
    };
    function load(id){const m={exports:{}};modules[id](m,m.exports,load);return m.exports;}
    load(2);
  })();`);
  expect(values).toHaveLength(1);
  expect(resolver.members(values[0]!)).toEqual(["first", "later"]);
});

it("derives bridge paths from the latest public module member writes", () => {
  const result = analyzeJavaScriptStaticSource(`(() => {
    const modules={
      1(module,exports){
        const e=require("electron");
        module.exports={action:()=>e.ipcRenderer.send("stale")};
        module.exports.action=()=>e.ipcRenderer.send("current");
        exports.detached=()=>e.ipcRenderer.send("detached");
      },
      2(module,exports,load){
        const api=load(1);
        require("electron").contextBridge.exposeInMainWorld("desktop",api);
      }
    };
    function load(id){const m={exports:{}};modules[id](m,m.exports,load);return m.exports;}
    load(2);
  })();`);
  expect(
    result.electron.call_paths?.map(({ entry, channel }) => ({
      entry,
      channel,
    })),
  ).toEqual([{ entry: "desktop.action", channel: "current" }]);
});
