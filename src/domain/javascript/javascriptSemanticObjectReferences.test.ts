import * as t from "@babel/types";
import { expect, it } from "vitest";

import { indexJavaScriptBindingsSteps } from "../../../tests/fixtures/javascriptSemanticIndex.js";
import {
  semanticClassPropertyReferences,
  semanticNativePrototypeChain,
  semanticObjectAccessorReferences,
  semanticObjectPropertyReferences,
} from "./javascriptSemanticObjectReferences.js";
import { completeSemanticSteps } from "./javascriptSemanticTraversal.js";
import { parseJavaScriptSource } from "./javascriptSourceParser.js";
import { getterExpansionSource } from "../../../tests/fixtures/javascriptGetterExpansion.js";

const classAndState = (source: string) => {
  const parsed = parseJavaScriptSource(source);
  if (parsed === null) throw new Error("Expected a parsed class fixture");
  const klass = parsed.program.body.find((node) => t.isClassDeclaration(node));
  if (!t.isClassDeclaration(klass)) throw new Error("Expected a class");
  return {
    klass,
    state: completeSemanticSteps(indexJavaScriptBindingsSteps(parsed.program)),
  };
};

it.each([
  { count: 170, limited: false },
  { count: 171, limited: true },
  { count: 510, limited: true },
])(
  "deduplicates $count convergent getters with limited=$limited",
  ({ count, limited }) => {
    const getters = Array.from(
      { length: count },
      (_, index) => `get g${index}() { return this.leaf; }`,
    ).join("\n");
    const { klass, state } = classAndState(`
    const shared = {};
    class C { ${getters} get leaf() { return shared; } }
  `);
    const references = semanticClassPropertyReferences(
      { owner: klass, kind: "instance" },
      [null],
      state,
    );
    expect(references).toHaveLength(1);
    expect(references[0]).toMatchObject({
      node: { type: "Identifier", name: "shared" },
      path: [],
    });
    expect(references[0]?.escapes === true).toBe(limited);
    expect(state.observations.getterResourceLimits.size).toBe(limited ? 1 : 0);
    expect([...state.observations.getterResourceLimits]).toEqual(
      limited ? ["getter-expansion"] : [],
    );
  },
);

it("keeps distinct remaining paths when getter expansions converge", () => {
  const { klass, state } = classAndState(`
    const shared = {};
    class C {
      get left() { return this.leaf.x; }
      get right() { return this.leaf.y; }
      get leaf() { return shared; }
    }
  `);
  const references = semanticClassPropertyReferences(
    { owner: klass, kind: "instance" },
    [null],
    state,
  );
  const paths = references.map(({ path }) => path);
  expect(paths).toHaveLength(3);
  expect(paths).toEqual(expect.arrayContaining([[], ["x"], ["y"]]));
  expect(state.observations.getterResourceLimits.size).toBe(0);
});

it("collapses dynamic getter permutations to distinct escaped references", () => {
  const { klass, state } = classAndState(getterExpansionSource(30));
  const references = semanticClassPropertyReferences(
    { owner: klass, kind: "instance" },
    ["field0"],
    state,
  );
  expect(references).toHaveLength(1);
  expect(references[0]).toMatchObject({
    node: { type: "Identifier", name: "shared" },
    path: [],
    escapes: true,
  });
  expect([...state.observations.getterResourceLimits]).toEqual([
    "getter-expansion",
  ]);
});

const objectAndState = (source: string) => {
  const parsed = parseJavaScriptSource(source, "object.js");
  if (parsed === null) throw new Error("Expected a parsed fixture");
  const declaration = parsed.program.body[0];
  if (!t.isVariableDeclaration(declaration))
    throw new Error("Expected a declaration");
  const init = declaration.declarations[0]?.init;
  if (!t.isObjectExpression(init)) throw new Error("Expected an object");
  return {
    object: init,
    source,
    state: completeSemanticSteps(indexJavaScriptBindingsSteps(parsed.program)),
  };
};

it("reuses unknown-key setter candidates with their original order and shadowing", () => {
  const { object, state } = objectAndState(`
    const o = {
      set shadowed(value) {},
      shadowed: 0,
      set keep(value) {},
      __proto__: inherited,
      get readOnly() { return 1; },
    };
  `);
  const setters = semanticObjectAccessorReferences(object, null, state, "set");
  expect(setters).toEqual([
    {
      node: expect.objectContaining({ type: "Identifier", name: "inherited" }),
      path: [null],
      inherited: true,
    },
    {
      node: expect.objectContaining({
        type: "ObjectMethod",
        key: expect.objectContaining({ name: "keep" }),
      }),
      path: [],
    },
  ]);
  expect(semanticObjectAccessorReferences(object, null, state, "set")).toBe(
    setters,
  );
  expect(
    semanticObjectAccessorReferences(object, null, state, "set", "own"),
  ).toEqual(setters.slice(1));
  expect(
    semanticObjectAccessorReferences(object, "shadowed", state, "set"),
  ).toEqual([]);
});

const spelled = (
  fixture: ReturnType<typeof objectAndState>,
  key: string | number | null,
) =>
  semanticObjectPropertyReferences(fixture.object, [key], fixture.state).map(
    ({ node, path }) => [
      fixture.source.slice(node.start ?? 0, node.end ?? 0),
      JSON.stringify(path),
    ],
  );

it.each([
  ["{}", "then", ["Object"]],
  ["{then:null}", "then", []],
  ["{then}", "then", []],
  ["{...{then:null}}", "then", []],
  ["{...unknown}", "then", ["Object"]],
  ["{__proto__:null}", "then", []],
  ["{__proto__:{}}", "then", []],
  ["{__proto__:0}", "then", ["Object"]],
  ["{__proto__:unknown}", "then", ["Object"]],
  ['{["__proto__"]:null}', "then", ["Object"]],
  ["[]", "then", ["Array", "Object"]],
  ["[]", "length", []],
  ["[value]", "0", []],
  ["[,value]", "0", ["Array", "Object"]],
  ["[value,...unknown]", "0", []],
  ["[...unknown,value]", "0", ["Array", "Object"]],
] as const)(
  "retains possible native prototype lookup for %s[%s]",
  (value, key, expected) => {
    const parsed = parseJavaScriptSource(`const o=${value};`, "prototype.mjs");
    const declaration = parsed?.program.body[0];
    if (!t.isVariableDeclaration(declaration))
      throw new Error("Expected declaration");
    const node = declaration.declarations[0]?.init;
    if (!t.isObjectExpression(node) && !t.isArrayExpression(node))
      throw new Error("Expected literal");
    expect(semanticNativePrototypeChain(node, key)).toEqual(expected);
  },
);

it("resolves exact keys with source-order overrides, spreads and accessors", () => {
  const fixture = objectAndState(
    `const o = { a: 1, ...base, b: 2, a: 3, [dynamic]: 4, __proto__: proto, ...{ b: 5 }, get c() { return 6; }, c: 7 };`,
  );
  expect(spelled(fixture, "a")).toEqual([
    ["{ b: 5 }", '["a"]'],
    ["4", "[]"],
    ["3", "[]"],
  ]);
  expect(spelled(fixture, "b")).toEqual([["{ b: 5 }", '["b"]']]);
  expect(spelled(fixture, "c")).toEqual([["7", "[]"]]);
  expect(spelled(fixture, "missing")).toEqual([
    ["{ b: 5 }", '["missing"]'],
    ["proto", '["missing"]'],
    ["4", "[]"],
    ["base", '["missing"]'],
  ]);
  expect(spelled(fixture, null)).toEqual([
    ["7", "[]"],
    ["{ b: 5 }", '[{"excludedKeys":["c"]}]'],
    ["proto", "[null]"],
    ["4", "[]"],
    ["3", "[]"],
    ["base", '[{"excludedKeys":["a","b","c"]}]'],
  ]);
  expect(
    spelled(objectAndState(`const o = { 1: "one", 2: "two" };`), 1),
  ).toEqual([['"one"', "[]"]]);
});

it.each([1, "1"])(
  "preserves inherited numeric property selection %j and own shadowing",
  (key) => {
    expect(
      spelled(objectAndState("const o = { __proto__: prototype };"), key),
    ).toEqual([["prototype", JSON.stringify([String(key)])]]);
    expect(
      spelled(
        objectAndState('const o = { __proto__: prototype, 1: "own" };'),
        key,
      ),
    ).toEqual([['"own"', "[]"]]);
  },
);

it.each([
  [
    "static",
    "static method(){return 1;} method(){return 2;}",
    "static method(){return 1;}",
  ],
  [
    "instance",
    "static method(){return 1;} method(){return 2;}",
    "method(){return 2;}",
  ],
  [
    "prototype",
    "static method(){return 1;} method(){return 2;}",
    "method(){return 2;}",
  ],
  ["static", "static method(){return 1;} static set method(value){}", null],
  ["static", "static method=child; static method(){return 1;}", "child"],
  [
    "static",
    "static get method(){return child;} static method(){return 1;}",
    "static method(){return 1;}",
  ],
  [
    "static",
    "static method(){return 1;} static get method(){return child;}",
    "child",
  ],
  [
    "static",
    "static get method(){return child;} static method(){return 1;} static set method(value){}",
    null,
  ],
] as const)(
  "selects method-valued %s descriptors with runtime precedence: %s",
  (kind, body, expected) => {
    const source = `class Box { ${body} }`;
    const parsed = parseJavaScriptSource(source, "methods.mjs");
    if (parsed === null) throw new Error("Expected a parsed class");
    const owner = parsed.program.body[0];
    if (!t.isClassDeclaration(owner)) throw new Error("Expected a class");
    const state = completeSemanticSteps(
      indexJavaScriptBindingsSteps(parsed.program),
    );
    expect(
      semanticClassPropertyReferences({ owner, kind }, ["method"], state).map(
        ({ node }) => source.slice(node.start ?? 0, node.end ?? 0),
      ),
    ).toEqual(expected === null ? [] : [expected]);
  },
);

it.each(["method(){return 1;}", "...{method: child}"])(
  "keeps an intervening object data definition between accessor pairs: %s",
  (definition) => {
    expect(
      spelled(
        objectAndState(
          `const o = { get method(){return child;} , ${definition}, set method(value){} };`,
        ),
        "method",
      ),
    ).toEqual([]);
  },
);

it.each(["static", "instance"] as const)(
  "retains inherited %s field ownership for enumerable copies",
  (kind) => {
    const source = `class Base { ${kind === "static" ? "static" : ""} method=child; } class Box extends Base {}`;
    const parsed = parseJavaScriptSource(source, "fields.mjs");
    if (parsed === null) throw new Error("Expected a parsed class");
    const owner = parsed.program.body[1];
    if (!t.isClassDeclaration(owner)) throw new Error("Expected derived class");
    const state = completeSemanticSteps(
      indexJavaScriptBindingsSteps(parsed.program),
    );
    const references = semanticClassPropertyReferences(
      { owner, kind, fieldsOnly: true },
      ["method"],
      state,
    );
    expect(
      references.map(({ node }) =>
        source.slice(node.start ?? 0, node.end ?? 0),
      ),
    ).toEqual(["child"]);
    expect(references[0]?.inherited).toBe(kind === "static" ? true : undefined);
  },
);

const argumentAndState = (source: string) => {
  const parsed = parseJavaScriptSource(source, "argument.js");
  if (parsed === null) throw new Error("Expected a parsed fixture");
  const statement = parsed.program.body.at(-1);
  const call = t.isExpressionStatement(statement)
    ? statement.expression
    : undefined;
  const object = t.isCallExpression(call) ? call.arguments[0] : undefined;
  if (!t.isObjectExpression(object)) throw new Error("Expected an object");
  return {
    object,
    source,
    state: completeSemanticSteps(indexJavaScriptBindingsSteps(parsed.program)),
  };
};

it("reads below the slots of a receiver literal no binding owns", () => {
  const fixture = argumentAndState(
    `const shared = {}; consume({ slot: shared, get state() { return this.slot.value; } });`,
  );
  expect(spelled(fixture, "state")).toEqual([["shared", '["value"]']]);
  expect([...fixture.state.observations.getterResourceLimits]).toEqual([]);
});

it("widens a getter that extends its own path on an unowned receiver", () => {
  const fixture = argumentAndState(
    `const shared = {}; consume({ slot: shared, get grow() { return this.grow.more; } });`,
  );
  const references = semanticObjectPropertyReferences(
    fixture.object,
    ["grow"],
    fixture.state,
  );

  expect(references).toHaveLength(1);
  expect(references[0]).toMatchObject({
    node: fixture.object,
    path: [],
    escapes: true,
    widenedGetterResult: true,
  });
  expect([...fixture.state.observations.getterResourceLimits]).toEqual([
    "getter-expansion",
  ]);
});

it("preserves references through a small static getter permutation", () => {
  const getters = Array.from(
    { length: 5 },
    (_, index) =>
      `static get field${index}() { return this[key].field${index}; }`,
  ).join("\n");
  const source = `const key = getKey(); const shared = {}; class Request {
    ${getters}
    static get state() { return shared; }
  }`;
  const parsed = parseJavaScriptSource(source, "getters.js");
  if (parsed === null) throw new Error("Expected a parsed fixture");
  const klass = parsed.program.body.find((node): node is t.ClassDeclaration =>
    t.isClassDeclaration(node),
  );
  if (klass === undefined) throw new Error("Expected a class declaration");
  const state = completeSemanticSteps(
    indexJavaScriptBindingsSteps(parsed.program),
  );
  const references = semanticClassPropertyReferences(
    { owner: klass, kind: "static" },
    ["field0"],
    state,
  );

  expect(
    references.some(
      ({ node }) => source.slice(node.start ?? 0, node.end ?? 0) === "shared",
    ),
  ).toBe(true);
  const distinctReferences = new Set(
    references.map(({ node, path, escapes }) =>
      JSON.stringify([node.start, node.end, path, escapes]),
    ),
  );
  expect(references).toHaveLength(distinctReferences.size);
});

it("retains large instance field reference lists without argument spreading", () => {
  const count = 600_000;
  const klass = t.classExpression(
    null,
    null,
    t.classBody(
      Array.from({ length: count }, (_, index) =>
        t.classProperty(t.identifier(`field${index}`), t.identifier("shared")),
      ),
    ),
  );
  const state = completeSemanticSteps(
    indexJavaScriptBindingsSteps(t.program([])),
  );
  const references = semanticClassPropertyReferences(
    { owner: klass, kind: "instance", fieldsOnly: true },
    [null, "value"],
    state,
  );
  expect(references).toHaveLength(count);
  expect(references[0]).toMatchObject({ path: ["value"] });
});

it("widens a large static getter permutation to one escaped reference", () => {
  const source = getterExpansionSource(30).replaceAll("get ", "static get ");
  const parsed = parseJavaScriptSource(source, "getters.js");
  if (parsed === null) throw new Error("Expected a parsed fixture");
  const klass = parsed.program.body.find((node): node is t.ClassDeclaration =>
    t.isClassDeclaration(node),
  );
  if (klass === undefined) throw new Error("Expected a class declaration");
  const state = completeSemanticSteps(
    indexJavaScriptBindingsSteps(parsed.program),
  );
  const references = semanticClassPropertyReferences(
    { owner: klass, kind: "static" },
    ["field0"],
    state,
  );

  expect(references).toHaveLength(1);
  expect(references[0]).toMatchObject({
    node: { type: "Identifier", name: "shared" },
    path: [],
    escapes: true,
  });
  expect([...state.observations.getterResourceLimits]).toEqual([
    "getter-expansion",
  ]);
});
