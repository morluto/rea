import { runInNewContext } from "node:vm";

import { transformSync } from "esbuild";
import { expect, it } from "vitest";

import { analyzeJavaScriptStaticSource } from "../../../tests/fixtures/javascriptStaticAnalysis.js";

it.each([false, true])(
  "retains generated esbuild exports with module use %s",
  (usesModule) => {
    const { code } = transformSync(
      `exports.parse = () => ${usesModule ? "module.id" : "42"};`,
      {
        format: "iife",
        globalName: "fixture",
      },
    );
    const runtime: { fixture?: Record<string, unknown> } = {};
    runInNewContext(code, runtime);
    const expected = Object.keys(runtime.fixture ?? {});
    expect(expected).toEqual(["parse"]);
    const analysis = analyzeJavaScriptStaticSource(code);
    expect(analysis.bundler_registrations).toMatchObject([
      {
        bundler: "esbuild",
        modules: [{ exports: expected, factory_require_name: null }],
      },
    ]);
  },
);

it.each(["module", "renamed"])(
  "uses the %s factory binding for every export receiver",
  (moduleName) => {
    const analysis =
      analyzeJavaScriptStaticSource(`globalThis.webpackChunkApp.push([[1], {
    17(${moduleName}, api, load) {
      ${moduleName}.exports.direct = 1;
      Object.defineProperty(${moduleName}.exports, "defined", {value: 2});
      load.d(${moduleName}.exports, {declared: () => 3});
      { const module = {exports: {}}; module.exports.ghost = 4; }
      { const load = {d() {}}; load.d(api, {fake: () => 5}); }
    }
  }]);`);
    expect(analysis.bundler_registrations[0]?.modules[0]?.exports).toEqual([
      "declared",
      "defined",
      "direct",
    ]);
  },
);

it.each([
  "const Object = {defineProperty() {}};",
  "globalThis.Object.defineProperty = () => {};",
])("requires the global property-definition intrinsic: %s", (prefix) => {
  const analysis =
    analyzeJavaScriptStaticSource(`globalThis.webpackChunkApp.push([[1], {
    17(mod, api) { ${prefix} Object.defineProperty(api, "ghost", {value: 1}); api.real = 2; }
  }]);`);
  expect(analysis.bundler_registrations[0]?.modules[0]?.exports).toEqual([
    "real",
  ]);
});

const webpackChunk = (factory: string): string =>
  `globalThis.webpackChunkApp.push([[1], {17${factory}}]);`;

const conventionExports = (factory: string): string[] => {
  let table: Record<string, (...values: unknown[]) => void> = {};
  runInNewContext(webpackChunk(factory), {
    globalThis: {
      webpackChunkApp: {
        push: ([, modules]: [unknown, typeof table]) => {
          table = modules;
        },
      },
    },
  });
  const module = { exports: {} };
  const loader = {
    d: (target: object, getters: Record<string, () => unknown>) => {
      for (const [name, get] of Object.entries(getters))
        Object.defineProperty(target, name, { enumerable: true, get });
    },
  };
  table["17"]?.call(module.exports, module, module.exports, loader);
  return Object.getOwnPropertyNames(module.exports).sort();
};

it.each([
  "(e, t) { e.exports = {parse: value => value}; }",
  "(e, t) { e.exports.member = 1; }",
  "(e, t) { e['exports']['computed'] = 1; }",
  "(e, t, n) { Object.defineProperty(e.exports, 'defined', {value: 1}); }",
  "(e, t, n) { n.d(e.exports, {declared: () => 1}); }",
  ": (e, t) => { e.exports = {arrow: 1}; }",
  ": function (e, t) { e.exports = {expression: 1}; }",
  "(e, t) { function inner(e) { e.exports = {ghost: 1}; } e.exports.outer = 1; }",
  "(e, t) { { let e = {}; e.exports = {ghost: 1}; } }",
  "(e, t) { e = {exports: {}}; e.exports.ghost = 1; }",
  "(m, module) { module.exports = {ghost: 1}; }",
  "() {}",
  "(e = {}, t) { e.exports = {defaulted: 1}; }",
  "(e = {exports: {}}, t) { e.exports.defaultedMember = 1; }",
  "(e = {}, t) { e = {exports: {}}; e.exports.ghost = 1; }",
  "(e, t = {}) { t.defaultedExports = 1; }",
  "({exports: x}, t) { x.destructured = 1; }",
  "({exports}, t) { exports.shorthand = 1; }",
  "({exports: x = {}}, t) { x.destructuredDefault = 1; }",
  "({'exports': x}, t) { x.stringKey = 1; }",
  "({id, exports: x}, t) { x.withOther = 1; }",
  "({id}, t) { t.otherKeyOnly = 1; }",
  "({exports: x}, t) { x = {}; x.ghost = 1; }",
  "({exports: x}, t) { function inner(x) { x.ghost = 1; } x.real = 1; }",
  "({exports: x}, t, n) { n.d(x, {declared: () => 1}); Object.defineProperty(x, 'defined', {value: 2}); }",
])("binds factory roles by position for 17%s", (factory) => {
  const analysis = analyzeJavaScriptStaticSource(webpackChunk(factory));
  expect({
    exports: analysis.bundler_registrations[0]?.modules[0]?.exports,
    status: analysis.parse_status,
  }).toEqual({ exports: conventionExports(factory), status: "complete" });
});

const webpack4Runtime = `var n={};n.d=function(e,t,r){n.o(e,t)||Object.defineProperty(e,t,{enumerable:!0,get:r})},n.r=function(e){"undefined"!=typeof Symbol&&Symbol.toStringTag&&Object.defineProperty(e,Symbol.toStringTag,{value:"Module"}),Object.defineProperty(e,"__esModule",{value:!0})},n.o=function(e,t){return Object.prototype.hasOwnProperty.call(e,t)};`;

it.each([
  [
    `function(e,t,n){"use strict";n.r(t),n.d(t,"a",(function(){return o})),n.d(t,"default",(function(){return i}));var o=1;function i(){}}`,
    ["a", "default"],
  ],
  [
    `function(module, __webpack_exports__, __webpack_require__) { "use strict"; __webpack_require__.r(__webpack_exports__); __webpack_require__.d(__webpack_exports__, "parse", function() { return parse; }); const parse = (value) => value; }`,
    ["parse"],
  ],
  [
    `function(e,t,n){"use strict";var r={};n.d(r,"ghost",function(){return 1}),n.d(t,"real",function(){return 2})}`,
    ["real"],
  ],
])("retains webpack 4 named export getters in %s", (factory, names) => {
  const chunk = `(window.webpackJsonp=window.webpackJsonp||[]).push([[0],{RQdL:${factory}}]);`;
  const exports: object = runInNewContext(
    `${chunk}${webpack4Runtime}var m={exports:{}};window.webpackJsonp[0][1].RQdL.call(m.exports,m,m.exports,n);m.exports`,
    { window: {} },
  );
  expect(Object.keys(exports).sort()).toEqual(names);
  const analysis = analyzeJavaScriptStaticSource(chunk);
  expect(analysis.bundler_registrations[0]?.modules[0]?.exports).toEqual(names);
});

const moduleHelpers = `n.r=e=>{Object.defineProperty(e,"__esModule",{value:!0})},n.o=(e,t)=>Object.prototype.hasOwnProperty.call(e,t)`;
const webpack5Runtime = `var n={};n.d=(e,t)=>{if(Array.isArray(t))for(var o=0;o<t.length;){var r=t[o++],i=t[o++],c=0===i?{enumerable:!0,value:t[o++]}:{enumerable:!0,get:i};n.o(e,r)||Object.defineProperty(e,r,c)}else for(var r in t)n.o(t,r)&&!n.o(e,r)&&Object.defineProperty(e,r,{enumerable:!0,get:t[r]})},${moduleHelpers};`;
const rspackRuntime = `var n={};n.d=(e,r,t)=>{var o=(r,t)=>{for(var o in r)n.o(r,o)&&!n.o(e,o)&&Object.defineProperty(e,o,{enumerable:!0,[t]:r[o]})};o(r,"get"),o(t,"value")},${moduleHelpers};`;

it.each([
  [
    "webpack values",
    webpack5Runtime,
    `(e,t,n)=>{n.r(t);const o=1,r=()=>2;n.d(t,["default",0,o,"with space",0,r])}`,
    ["default", "with space"],
  ],
  [
    "webpack getters followed by values",
    webpack5Runtime,
    `(e,t,n)=>{n.d(t,{live:()=>o});let o=1;n.d(t,["setLive",0,e=>{o=e},"title",0,"A page"])}`,
    ["live", "setLive", "title"],
  ],
  [
    "webpack getters inside a list",
    webpack5Runtime,
    `(e,t,n)=>{n.d(t,["a",()=>1,"b",0,"c","d",function(){return 2}])}`,
    ["a", "b", "d"],
  ],
  [
    "Rspack values without getters",
    rspackRuntime,
    `(e,t,n)=>{n.r(t),n.d(t,{},{default:function(e){return e},"with space":1})}`,
    ["default", "with space"],
  ],
  [
    "Rspack getters and values",
    rspackRuntime,
    `(e,t,n)=>{n.d(t,{live:()=>o},{setLive:e=>{o=e},title:"A page"});let o=1}`,
    ["live", "setLive", "title"],
  ],
])("retains exports declared by %s", (_form, runtime, factory, names) => {
  const chunk = `(self.webpackChunk=self.webpackChunk||[]).push([[1],{17:${factory}}]);`;
  const exports: object = runInNewContext(
    `${chunk}${runtime}var m={exports:{}};self.webpackChunk[0][1][17](m,m.exports,n);m.exports`,
    { self: {} },
  );
  expect(Object.keys(exports).sort()).toEqual(names);
  const analysis = analyzeJavaScriptStaticSource(chunk);
  expect(analysis.bundler_registrations[0]?.modules[0]?.exports).toEqual(names);
  expect(analysis.analysis_coverage.semantics.unknown_findings).toBe(0);
});

it.each([
  [`["real",0,1,name,0,2]`, ["real"]],
  [`["real",0,1,"ghost",maybeGetter,"other",0,2]`, ["real"]],
  [`["real",0,1,"ghost"]`, ["real"]],
  [`["real",0,1,"ghost",1,2]`, ["real"]],
  [`["real",0,1,,0,2]`, ["real"]],
  [`["ghost",0,...values,"other",0,2]`, []],
])("counts an unreadable webpack export list %s", (list, names) => {
  const analysis = analyzeJavaScriptStaticSource(
    webpackChunk(`(e, t, n) { n.d(t, ${list}); }`),
  );
  expect(analysis.bundler_registrations[0]?.modules[0]?.exports).toEqual(names);
  expect(analysis.analysis_coverage.semantics.unknown_findings).toBe(1);
});

it("does not read an export list defined on another object", () => {
  const analysis = analyzeJavaScriptStaticSource(
    webpackChunk(
      `(e, t, n) { const r = {}; n.d(r, ["ghost", 0, 1]); n.d(r, {}, {phantom: 1}); n.d(t, ["real", 0, r]); }`,
    ),
  );
  expect(analysis.bundler_registrations[0]?.modules[0]?.exports).toEqual([
    "real",
  ]);
});

it("does not read a property key array as a webpack export list", () => {
  const analysis = analyzeJavaScriptStaticSource(
    webpackChunk(
      `(e, t) { t.real = 1; Object.defineProperty(t, ["ghost", 0, 1], {value: 1}); }`,
    ),
  );
  expect(analysis.bundler_registrations[0]?.modules[0]?.exports).toEqual([
    "real",
  ]);
});

it("ignores unordered replacements of a non-export member write", () => {
  const analysis = analyzeJavaScriptStaticSource(
    webpackChunk("(e, t) { e.id = 1; for (const k of [1]) { e = {}; } }"),
  );
  expect(analysis.bundler_registrations[0]?.modules[0]?.exports).toEqual([]);
  expect(analysis.parse_status).toBe("complete");
});

it("binds a repeated sloppy parameter name to its last argument", () => {
  const factory =
    ": function (e, t, e) { e.exports = {ghost: 1}; t.second = 1; }";
  const analysis = analyzeJavaScriptStaticSource(webpackChunk(factory));
  expect(analysis.analysis_coverage.syntax.status).toBe("recovered");
  expect(analysis.bundler_registrations[0]?.modules[0]).toMatchObject({
    exports: conventionExports(factory),
    factory_require_name: "e",
  });
});

const receiverParameters = [
  ["(e, t)", "e.exports"],
  ["(e = {}, t)", "e.exports"],
  ["(e, t = {})", "t"],
  ["({exports: x}, t)", "x"],
] as const;
const controlFlowWrites = [
  "for (const key of ['x']) { R.forOf = 1; }",
  "for (let i = 0; i < 1; i++) { R.forLoop = 1; }",
  "for (const key in {a: 1}) { R.forIn = 1; }",
  "let i = 0; while (i++ < 1) { R.whileLoop = 1; }",
  "do { R.doWhile = 1; } while (false);",
  "try { R.tryBlock = 1; } finally {}",
  "{ { R.nestedBlock = 1; } }",
  "const later = () => { R.arrowClosure = 1; }; later();",
  "function later() { R.declaredClosure = 1; } later();",
  "if ([1].length > 0) R.conditional = 1;",
];

it.each(
  receiverParameters.flatMap(([parameters, receiver]) =>
    controlFlowWrites.map((body) => [
      parameters,
      body.replaceAll("R.", `${receiver}.`),
    ]),
  ),
)("keeps the entry receiver of 17%s through %s", (parameters, body) => {
  const factory = `${parameters} { ${body} }`;
  const analysis = analyzeJavaScriptStaticSource(webpackChunk(factory));
  expect({
    exports: analysis.bundler_registrations[0]?.modules[0]?.exports,
    status: analysis.parse_status,
  }).toEqual({ exports: conventionExports(factory), status: "complete" });
});

it.each([
  "(...a) { a[0].exports.rest = 1; }",
  "(e, ...r) { r[0].restExports = 1; }",
  "({...rest}, t) { rest.exports.objectRest = 1; }",
  "({exports: {inner}}, t) { t.nested = 1; }",
  "({[k]: x}, t) { t.computedKey = 1; }",
  "([m], t) { t.arrayPattern = 1; }",
  "(e, {a}) { e.exports.exportsPattern = 1; }",
  "(e, t, n = {}) { n.d(t, {defaultedLoader: () => 1}); }",
  "(e, t, {d}) { d(t, {destructuredLoader: () => 1}); }",
  "(e, t) { for (const k of [1]) { e.exports.beforeReplace = 1; e = {exports: {}}; } }",
  "(e = {}, t) { for (const k of [1]) { e.exports.beforeReplace = 1; e = {exports: {}}; } }",
  "(e, t) { for (const k of [1]) { t.beforeReplace = 1; t = {}; } }",
  "(e, t, n) { for (const k of [1]) { n.d(t, {beforeReplace: () => 1}); n = {d() {}}; } }",
  "(e, t) { if ([1].length > 0) e = {exports: {}}; e.exports.afterConditional = 1; }",
  "(e, t) { const later = () => { e.exports.closure = 1; }; e = {exports: {}}; later(); }",
])("reports unresolved factory role or receiver 17%s as unknown", (factory) => {
  const analysis = analyzeJavaScriptStaticSource(webpackChunk(factory));
  expect(analysis.bundler_registrations[0]?.modules).toHaveLength(1);
  expect(analysis.parse_status).toBe("partial");
  expect(analysis.analysis_coverage.semantics.unknown_findings).toBe(1);
});

const conventionRun = (factory: string) => {
  let table: Record<string, (...values: unknown[]) => void> = {};
  runInNewContext(webpackChunk(factory), {
    globalThis: {
      webpackChunkApp: {
        push: ([, modules]: [unknown, typeof table]) => {
          table = modules;
        },
      },
    },
  });
  const loads: string[] = [];
  const chunks: string[] = [];
  const loader = Object.assign(
    (id: unknown) => {
      loads.push(String(id));
      return {};
    },
    {
      d: (target: object, getters: Record<string, () => unknown>) => {
        for (const [name, get] of Object.entries(getters))
          Object.defineProperty(target, name, { enumerable: true, get });
      },
      e: (id: unknown) => {
        chunks.push(String(id));
      },
    },
  );
  const module = { exports: {} };
  table["17"]?.call(module.exports, module, module.exports, loader);
  return {
    exports: Object.getOwnPropertyNames(module.exports).sort(),
    references: [...loads, ...chunks.map((id) => `chunk:${id}`)].sort(),
    async_chunk_keys: chunks.sort(),
  };
};

it.each([
  [
    "(e = {}, t = (() => { for (const k of ['x']) { e.exports.ghost = 1; } })()) {}",
    "complete",
  ],
  ["(e = (t.ghost = 1), t) {}", "complete"],
  [
    "(e, t = Object.defineProperty(e.exports, 'ghost', {value: 1})) {}",
    "complete",
  ],
  ["(e = n.d(t, {ghost: () => 1}), t, n) {}", "complete"],
  ["(e = n(5), t, n) { t.real = 1; }", "complete"],
  ["(e = n.e(7), t, n) { t.real = 1; }", "complete"],
  ["(e, t = (n(8), {}), n) { t.real = 1; }", "complete"],
  [
    "({exports: x} = (n.d(t, {ghost: () => 1}), {exports: {}}), t, n) { x.real = 1; }",
    "complete",
  ],
  ["({exports: x = (n(6), {ghost: 1})}, t, n) { x.real = 1; }", "complete"],
  ["(e, t, n, r = n(5)) { t.real = n.e(6); }", "complete"],
  ["(e, t, n, r = (t.later = 1)) {}", "complete"],
  ["(e, t, n = (t.ghost = 1, n(9), () => {})) { t.real = 1; }", "partial"],
  ["(e, {a} = (e.exports.ghost = 1, {})) { e.exports.real = 1; }", "partial"],
])("yields no facts from never-run defaults in 17%s", (factory, status) => {
  const analysis = analyzeJavaScriptStaticSource(webpackChunk(factory));
  const registration = analysis.bundler_registrations[0];
  expect({
    exports: registration?.modules[0]?.exports,
    references: analysis.references
      .map(({ specifier, expression }) => specifier ?? expression)
      .sort(),
    async_chunk_keys: registration?.async_chunk_keys,
    status: analysis.parse_status,
  }).toEqual({ ...conventionRun(factory), status });
});
